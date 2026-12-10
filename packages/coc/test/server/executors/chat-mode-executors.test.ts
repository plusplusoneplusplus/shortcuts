/**
 * Tests for ChatExecutor, AutopilotExecutor, and ClassificationExecutor.
 *
 * Verified for each executor:
 * - Happy path: AI SDK called with correct agentMode, systemMessage, returns result
 * - System message: ask gets READ_ONLY_SYSTEM_MESSAGE, autopilot gets no read-only directive
 * - Agent mode: ask → interactive, autopilot → autopilot
 * - AI unavailability throws with helpful message
 * - AI sendMessage failure (success: false) propagates as thrown error
 * - Streaming chunks are forwarded via store.emitProcessOutput
 * - Session cleanup + output persistence happens in finally (no leaks)
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import type { ModelInfo } from '@plusplusoneplusplus/coc-agent-sdk';
import type { QueuedTask } from '@plusplusoneplusplus/forge';
import { modelMetadataStore, READ_ONLY_SYSTEM_MESSAGE, setHomeDirectoryOverride, clearMcpConfigCache } from '@plusplusoneplusplus/coc-agent-sdk';
import { toQueueProcessId } from '@plusplusoneplusplus/forge';
import { DEFAULT_AI_IDLE_TIMEOUT_MS } from '@plusplusoneplusplus/coc-workflow/config/defaults';
import { createFixedQueueRuntimeConfig } from '../../../src/server/queue/queue-runtime-config';
import { readDangerousCommandAudit } from '../../../src/server/executors/dangerous-command-audit';
import { ChatExecutor } from '../../../src/server/executors/chat-executor';
import { AutopilotExecutor } from '../../../src/server/executors/autopilot-executor';
import { ClassificationExecutor } from '../../../src/server/executors/classification-executor';
import { SOURCE_LOCATION_MARKDOWN_LINK_SYSTEM_MESSAGE } from '../../../src/server/executors/prompt-builder';
import { DEFAULT_AGENT_INSTRUCTIONS, GLOBAL_SYSTEM_PROMPT_TAG } from '../../../src/server/executors/system-message-builder';
import type { ChatModeAIOptions, ChatModeExecutorOptions } from '../../../src/server/executors/chat-base-executor';
import type { InFlightTurn } from '../../../src/server/executors/executor-runtime-contracts';
import { createMockProcessStore } from '../helpers/mock-process-store';
import { createMockSDKService } from '../../helpers/mock-sdk-service';
import { writeRepoPreferences } from '../../../src/server/preferences-handler';
import { RALPH_GRILL_MAX_ROUNDS } from '../../../src/server/ralph/grill-planning';
import { nestRuntime, type FlatExecutorOptions } from './runtime-options-helper';
import { backgroundTasksRegistry } from '../../../src/server/streaming/background-tasks-registry';
import { SENTINEL_DISPATCHER_DIRECTIVE } from '../../../src/server/executors/chat-mode-directive';
import { ADDITIONAL_INSTRUCTIONS_TAG } from '../../../src/server/processes/sentinel-additional-instructions';
import { SENTINEL_JOB_REVIEW_INSTRUCTIONS } from '../../../src/server/delegation/sentinel-job-review-instructions';
import { saveImagesToTempFiles } from '../../../src/server/core/image-utils';
import * as imageStore from '../../../src/server/executors/image-store';
import { prepareIncomingImages } from '../../../src/server/messaging/incoming-images';
import { createSubmitCodaFindingsTool } from '../../../src/server/llm-tools/submit-coda-findings-tool';
import { ProcessLifecycleRunner } from '../../../src/server/executors/process-lifecycle-runner';
import { StreamingSession, type ISessionEvent, type IStreamableSession } from '../../../../coc-agent-sdk/src/streaming-session';
import type { SendMessageOptions } from '@plusplusoneplusplus/coc-agent-sdk';

// ============================================================================
// Mocks
// ============================================================================

vi.mock('fs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('fs')>();
    return {
        ...actual,
        promises: {
            ...actual.promises,
            readdir: vi.fn().mockResolvedValue([]),
            mkdir: vi.fn().mockResolvedValue(undefined),
        },
    };
});

// Mock image-store to avoid temp-file side effects
vi.mock('../../../src/server/executors/image-store', async importOriginal => ({
    ...await importOriginal<typeof import('../../../src/server/executors/image-store')>(),
    saveImagesToTempFiles: vi.fn().mockReturnValue({ tempDir: undefined, attachments: [] }),
    rehydrateImagesIfNeeded: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@plusplusoneplusplus/forge', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/forge')>();
    return actual;
});

// Mock task-root-resolver to avoid real filesystem calls
const mockResolveTaskRoot = vi.fn().mockReturnValue({ absolutePath: '/tasks-root' });
vi.mock('../../../src/server/tasks/task-root-resolver', () => ({
    resolveTaskRoot: (...args: any[]) => mockResolveTaskRoot(...args),
}));

// Mock output-file-manager to avoid disk writes
vi.mock('../../../src/server/processes/output-file-manager', () => ({
    OutputFileManager: {
        saveOutput: vi.fn().mockResolvedValue(undefined),
    },
}));

// ============================================================================
// Helpers
// ============================================================================

const sdkMocks = createMockSDKService();

function makeOptions(
    store: ReturnType<typeof createMockProcessStore>,
    overrides?: FlatExecutorOptions,
): ChatModeExecutorOptions {
    return nestRuntime({
        aiService: sdkMocks.service as any,
        defaultTimeoutMs: 30_000,
        followUpSuggestions: { enabled: false, count: 3 },
        resolveSkillConfig: vi.fn().mockResolvedValue({ skillDirectories: undefined, disabledSkills: undefined }),
        resolveWorkspaceIdForPath: vi.fn().mockResolvedValue('ws-id'),
        ...overrides,
    }) as ChatModeExecutorOptions;
}

function makeChatTask(mode: 'ask' | 'autopilot', id = 'task-1'): QueuedTask {
    return {
        id,
        type: 'chat',
        priority: 'normal',
        status: 'running',
        createdAt: Date.now(),
        payload: {
            kind: 'chat',
            mode,
            prompt: 'Hello',
        },
        config: {},
        displayName: 'Hello',
    };
}

function makeClassificationTask(
    id = 'task-classify-1',
    payloadOverrides: Record<string, unknown> = {},
): QueuedTask {
    return {
        id,
        type: 'pr-classification',
        priority: 'normal',
        status: 'running',
        createdAt: Date.now(),
        payload: {
            kind: 'pr-classification',
            prompt: 'Classify PR #42',
            workspaceId: 'ws-1',
            repoId: 'repo-1',
            prId: '42',
            headSha: 'deadbeef',
            workingDirectory: '/fake/ws',
            skills: ['classify-diff'],
            ...payloadOverrides,
        },
        config: {},
        displayName: 'Classify PR #42',
    } as unknown as QueuedTask;
}

// ============================================================================
// Provider routing
// ============================================================================

describe('unattended scrubber chat approvals', () => {
    it('keeps only the findings tool and auto-denies guarded commands without an approval channel', async () => {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scrub-approval-'));
        const context = { workspaceId: 'ws', processId: 'parent', runId: 'run' };
        class ScrubChatExecutor extends ChatExecutor {
            protected override buildCodaFindingsTool() {
                return createSubmitCodaFindingsTool({ context,
                    service: { submit: () => ({ accepted: 0, ignoredItemIds: [] }) } });
            }
        }
        try {
            sdkMocks.resetAll();
            sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
            sdkMocks.mockSendMessage.mockResolvedValue({ success: true, response: 'Checked' });
            const store = createMockProcessStore();
            const executor = new ScrubChatExecutor(store, makeOptions(store, {
                queueConfig: createFixedQueueRuntimeConfig({ config: { dangerousCommandGuard: { enabled: true } } }),
            }), dataDir);
            const task = makeChatTask('ask', 'scrub-approval');
            task.payload = { kind: 'chat', mode: 'ask', prompt: 'Scrub', context: { sentinelScrub: context } };
            await executor.execute(task, 'Scrub');
            const call = sdkMocks.mockSendMessage.mock.calls[0][0];
            expect(call.mode).toBe('interactive');
            expect(call.tools.map((tool: { name: string }) => tool.name)).toEqual(['submit_scrub_findings']);
            expect(call.dangerousCommandGuard?.enabled).toBe(true);
            expect(call.dangerousCommandGuard?.requestApproval).toBeUndefined();
            expect(typeof call.dangerousCommandGuard?.reportDecision).toBe('function');
        } finally {
            fs.rmSync(dataDir, { recursive: true, force: true });
        }
    });
});

describe('admitted first-turn image lifetime', () => {
    let tempDir: string;
    const legacyTempDirs: string[] = [];
    class ImageLifetimeExecutor extends ChatExecutor {
        readonly disposeTurn = vi.fn();
        protected override async buildModeOptions(_task: QueuedTask, prompt: string): Promise<ChatModeAIOptions> {
            return { agentMode: 'interactive', systemMessage: undefined, tools: [],
                effectivePrompt: prompt, dispose: this.disposeTurn };
        }
    }

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-attach-'));
        sdkMocks.resetAll();
        sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
    });
    afterEach(() => {
        fs.rmSync(tempDir, { recursive: true, force: true });
        for (const dir of legacyTempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
    });

    it.each([
        ['prepared', 'success'], ['prepared', 'error'], ['prepared', 'cancel'],
        ['legacy', 'success'], ['legacy', 'error'], ['legacy', 'cancel'],
        ['incoming', 'success'], ['incoming', 'error'], ['incoming', 'cancel'],
    ] as const)('retains %s image bytes after %s and cleans other turn resources', async (source, outcome) => {
        const store = createMockProcessStore();
        store.registerFlushHandler = vi.fn();
        store.unregisterFlushHandler = vi.fn();
        const inFlightTurns = new Map<string, InFlightTurn>();
        const executor = new ImageLifetimeExecutor(store, makeOptions(store, { provider: 'claude', inFlightTurns }), tempDir);
        const task = makeChatTask('ask', 'image-lifetime');
        let imagePath = path.join(tempDir, 'image.png');
        const documentPath = path.join(tempDir, 'context.txt');
        const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
        const dataUrl = `data:image/png;base64,${bytes.toString('base64')}`;
        fs.writeFileSync(imagePath, bytes);
        fs.writeFileSync(documentPath, 'context');
        task.payload = {
            ...task.payload,
            imageTempDir: tempDir,
            attachments: [{ type: 'file', path: imagePath }, { type: 'file', path: documentPath }],
        };
        if (source === 'legacy') {
            const saved = saveImagesToTempFiles([dataUrl]);
            legacyTempDirs.push(saved.tempDir);
            imagePath = saved.attachments[0].path;
            fs.renameSync(documentPath, path.join(saved.tempDir, 'context.txt'));
            vi.mocked(imageStore.saveImagesToTempFiles).mockReturnValueOnce(saved);
            task.payload = { kind: 'chat', mode: 'ask', prompt: 'Describe this image', images: [dataUrl] };
        } else if (source === 'incoming') {
            const prepared = await prepareIncomingImages(tempDir, 'image-workspace', [{
                mimeType: 'image/png', download: async () => bytes,
            }]);
            imagePath = prepared.sdkAttachments[0].path;
            fs.renameSync(documentPath, path.join(prepared.imageTempDir, 'context.txt'));
            task.payload = { kind: 'chat', mode: 'ask', prompt: 'Describe this image',
                workspaceId: 'image-workspace', imageTempDir: prepared.imageTempDir,
                attachments: prepared.sdkAttachments, images: prepared.validatedImages };
        }
        sdkMocks.mockSendMessage.mockImplementation(async options => {
            expect(fs.readFileSync(imagePath)).toEqual(bytes);
            if (outcome === 'cancel') {
                inFlightTurns.get(toQueueProcessId(task.id))!.controller.abort();
                expect(options.signal?.aborted).toBe(true);
            }
            if (outcome !== 'success') throw new Error(outcome);
            return { success: true, response: 'done', sessionId: 'image-session', toolCalls: [] };
        });

        if (outcome === 'success') await executor.execute(task, 'Describe the image');
        else await expect(executor.execute(task, 'Describe the image')).rejects.toThrow(outcome);

        // A delegated child reads the same path only after its parent settles.
        expect(fs.readFileSync(imagePath)).toEqual(bytes);
        expect(fs.existsSync(path.join(path.dirname(imagePath), 'context.txt'))).toBe(false);
        expect(executor.disposeTurn).toHaveBeenCalledOnce();
        expect(inFlightTurns.size).toBe(0);
        expect(store.unregisterFlushHandler).toHaveBeenCalledWith(toQueueProcessId(task.id));
    });
});

describe('ChatBaseExecutor provider routing', () => {
    let store: ReturnType<typeof createMockProcessStore>;

    beforeEach(() => {
        store = createMockProcessStore();
        sdkMocks.resetAll();
        sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
        sdkMocks.mockSendMessage.mockResolvedValue({
            success: true,
            response: 'AI answer',
            sessionId: 'sess-1',
            toolCalls: [],
        });
    });

    it('announces the initial assistant provider binding before streaming tokens', async () => {
        const executor = new ChatExecutor(store, makeOptions(store, {
            provider: 'copilot',
            resolveAiServiceForProvider: () => sdkMocks.service as any,
        }));
        sdkMocks.mockSendMessage.mockImplementation(async (options: any) => {
            options.onSessionCreated('initial-session');
            expect(store.emitProcessEvent).toHaveBeenCalledWith('queue_live-provider', {
                type: 'provider-session', turnIndex: 1,
                activeProviderSession: expect.objectContaining({
                    provider: 'copilot', sessionId: 'initial-session', firstTurnIndex: 0,
                }),
            });
            options.onStreamingChunk('partial');
            return { success: true, response: 'partial', sessionId: 'initial-session', toolCalls: [] };
        });
        const result = await executor.execute(makeChatTask('ask', 'live-provider'), 'Hello');
        expect(result).toMatchObject({ response: 'partial', provider: 'copilot' });
    });

    it('records the live session on the in-flight turn so an early steer can reach it', async () => {
        const inFlightTurns = new Map<string, InFlightTurn>();
        const executor = new ChatExecutor(store, makeOptions(store, {
            provider: 'copilot', inFlightTurns,
            resolveAiServiceForProvider: () => sdkMocks.service as any,
        }));
        sdkMocks.mockSendMessage.mockImplementation(async (options: any) => {
            expect(inFlightTurns.get('queue_early-steer')?.sessionId).toBeUndefined();
            options.onSessionCreated('live-session');
            expect(inFlightTurns.get('queue_early-steer')?.sessionId).toBe('live-session');
            return { success: true, response: 'ok', sessionId: 'live-session', toolCalls: [] };
        });
        await executor.execute(makeChatTask('ask', 'early-steer'), 'Hello');
        expect(inFlightTurns.size).toBe(0);
    });

    it('rejects an image turn before OpenCode can execute the caption alone', async () => {
        const executor = new ChatExecutor(store, makeOptions(store, {
            provider: 'opencode',
            resolveAiServiceForProvider: () => sdkMocks.service as any,
        }));
        const task = makeChatTask('ask', 'image-opencode');
        task.payload = { ...task.payload, attachments: [{ type: 'file', path: '/attachments/incoming/image.png', displayName: 'image.png' }] } as any;

        await expect(executor.execute(task, 'describe this')).rejects.toThrow('cannot receive image attachments');
        expect(sdkMocks.mockSendMessage).not.toHaveBeenCalled();
    });

    it.each([false, true])('checks the active Copilot catalog before initial image execution (vision=%s)', async vision => {
        const model: ModelInfo = {
            id: 'gpt-4.1', name: 'Model',
            capabilities: { supports: { vision, reasoningEffort: false }, limits: { max_context_window_tokens: 0 } },
        };
        // Shared metadata can advertise the opposite capability; it must not authorize this image.
        vi.spyOn(modelMetadataStore, 'getModel').mockReturnValue({
            ...model, capabilities: { ...model.capabilities, supports: { ...model.capabilities.supports, vision: !vision } },
        });
        sdkMocks.mockListModels.mockResolvedValue([model]);
        const executor = new ChatExecutor(store, makeOptions(store));
        const task = makeChatTask('ask', 'image-copilot');
        task.config.model = 'gpt-4.1';
        const attachments = [{ type: 'file', path: '/attachments/incoming/image.png', displayName: 'image.png' }];
        task.payload = { ...task.payload, attachments } as any;
        try {
            if (vision) {
                await executor.execute(task, 'describe this');
                expect(sdkMocks.mockSendMessage).toHaveBeenCalledWith(expect.objectContaining({ model: 'gpt-4.1', attachments }));
            } else {
                await expect(executor.execute(task, 'describe this')).rejects.toThrow('This model cannot receive image attachments.');
                expect(sdkMocks.mockSendMessage).not.toHaveBeenCalled();
            }
        } finally {
            vi.mocked(modelMetadataStore.getModel).mockRestore();
        }
    });

    it.each(['default', 'unlisted-model', 'failed-catalog'])('rejects unconfirmed Copilot image support (%s)', async selection => {
        if (selection === 'failed-catalog') {
            sdkMocks.mockListModels.mockImplementation(async () => { throw new Error('private credential failure'); });
        } else {
            sdkMocks.mockListModels.mockResolvedValue([]);
        }
        const task = makeChatTask('ask', 'image-unknown');
        if (selection !== 'default') task.config.model = selection;
        task.payload = { ...task.payload, attachments: [{ type: 'file', path: '/incoming/image.png' }] } as any;
        const executor = new ChatExecutor(store, makeOptions(store));
        await expect(executor.execute(task, 'describe this')).rejects.toThrow('Image support could not be confirmed');
        expect(sdkMocks.mockSendMessage).not.toHaveBeenCalled();
    });

    it.each(['codex', 'claude'] as const)('preserves %s image execution despite non-authoritative vision metadata', async provider => {
        sdkMocks.mockListModels.mockResolvedValue([{ id: 'gpt-5', name: 'Model', capabilities: { supports: { vision: false } } } as any]);
        const executor = new ChatExecutor(store, makeOptions(store, {
            provider, resolveAiServiceForProvider: () => sdkMocks.service as any,
        }));
        const task = makeChatTask('ask', `image-${provider}`);
        const attachments = [{ type: 'file', path: '/incoming/image.png', displayName: 'image.png' }];
        task.payload = { ...task.payload, attachments } as any;
        await executor.execute(task, 'describe this');
        expect(sdkMocks.mockSendMessage).toHaveBeenCalledWith(expect.objectContaining({ attachments }));
    });

    it('checks the workspace mode default and lets an explicit vision model override it', async () => {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-model-preferences-'));
        const model = (id: string, vision: boolean) => ({
            id, name: id, capabilities: { supports: { vision, reasoningEffort: false }, limits: { max_context_window_tokens: 0 } },
        });
        sdkMocks.mockListModels.mockResolvedValue([model('gpt-4.1', true), model('gpt-5', false)]);
        try {
            writeRepoPreferences(dataDir, 'ws-image', { defaultModel: 'gpt-4.1', defaultModels: { ask: 'gpt-5' } });
            const executor = new ChatExecutor(store, makeOptions(store), dataDir);
            const task = makeChatTask('ask', 'image-workspace-default');
            task.payload = { ...task.payload, workspaceId: 'ws-image', attachments: [{ type: 'file', path: '/incoming/image.png' }] } as any;
            await expect(executor.execute(task, 'describe this')).rejects.toThrow('This model cannot receive image attachments.');
            expect(sdkMocks.mockSendMessage).not.toHaveBeenCalled();
            task.id = 'image-explicit-model';
            task.config.model = 'gpt-4.1';
            await executor.execute(task, 'describe this');
            expect(sdkMocks.mockSendMessage).toHaveBeenCalledWith(expect.objectContaining({ model: 'gpt-4.1' }));
        } finally {
            fs.rmSync(dataDir, { recursive: true, force: true });
        }
    });

    it('uses the server default provider when payload.provider is omitted', async () => {
        const resolveAiServiceForProvider = vi.fn().mockReturnValue(sdkMocks.service as any);
        const executor = new ChatExecutor(store, makeOptions(store, {
            provider: 'codex',
            resolveAiServiceForProvider,
        }));

        await executor.execute(makeChatTask('ask', 'task-default-provider'), 'Hello');

        expect(resolveAiServiceForProvider).toHaveBeenCalledWith('codex');
    });

    it('uses payload.provider over the server default provider when present', async () => {
        const resolveAiServiceForProvider = vi.fn().mockReturnValue(sdkMocks.service as any);
        const executor = new ChatExecutor(store, makeOptions(store, {
            provider: 'codex',
            resolveAiServiceForProvider,
        }));
        const task = makeChatTask('ask', 'task-provider-override');
        task.payload = { ...(task.payload as any), provider: 'claude' } as any;

        await executor.execute(task, 'Hello');

        expect(resolveAiServiceForProvider).toHaveBeenCalledWith('claude');
    });

    it('passes CoC-built system messages with repo instructions to Claude-selected chats', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-claude-system-'));
        try {
            const instructionDir = path.join(tmpRoot, '.github', 'coc');
            fs.mkdirSync(instructionDir, { recursive: true });
            fs.writeFileSync(path.join(instructionDir, 'instructions.md'), 'Base CoC repo instruction\n');
            fs.writeFileSync(path.join(instructionDir, 'instructions-ask.md'), 'Ask-only CoC repo instruction\n');

            const resolveAiServiceForProvider = vi.fn().mockReturnValue(sdkMocks.service as any);
            const executor = new ChatExecutor(store, makeOptions(store, {
                provider: 'copilot',
                resolveAiServiceForProvider,
            }));
            const task = makeChatTask('ask', 'task-claude-system');
            task.payload = {
                ...(task.payload as any),
                provider: 'claude',
                workingDirectory: tmpRoot,
                workspaceId: 'ws-claude',
            } as any;

            await executor.execute(task, 'Hello Claude');

            expect(resolveAiServiceForProvider).toHaveBeenCalledWith('claude');
            const call = sdkMocks.mockSendMessage.mock.calls[0][0];
            expect(call.prompt).toContain('Hello Claude');
            expect(call.workingDirectory).toBe(tmpRoot);
            expect(call.systemMessage?.mode).toBe('append');
            // Shared instructions stay in the (mode-invariant) system message;
            // the read-only block and the ask-only instructions ride the turn.
            expect(call.systemMessage?.content).toContain('Base CoC repo instruction');
            expect(call.systemMessage?.content).not.toContain('Ask-only CoC repo instruction');
            expect(call.systemMessage?.content).not.toContain('<coc-read-only-mode>');
            // The plan destination rides the user turn with the read-only rules.
            expect(call.systemMessage?.content).not.toContain('<chosen-folder>');
            expect(call.prompt).toContain('<chosen-folder>');
            expect(call.prompt).toContain('<coc-read-only-mode>');
            expect(call.prompt).toContain('Ask-only CoC repo instruction');
            expect(call.prompt).not.toContain('Base CoC repo instruction');
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it('drops cross-provider model before sending to Codex', async () => {
        const resolveAiServiceForProvider = vi.fn().mockReturnValue(sdkMocks.service as any);
        const executor = new ChatExecutor(store, makeOptions(store, {
            provider: 'copilot',
            resolveAiServiceForProvider,
        }));
        const task = makeChatTask('ask', 'task-codex-model');
        task.config = { model: 'claude-opus-4.8' } as any;
        task.payload = { ...(task.payload as any), provider: 'codex', workspaceId: 'ws-abc' } as any;

        await executor.execute(task, 'Hello');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(call).not.toHaveProperty('model');
    });

    it.each(['copilot', 'claude'] as const)('adds source-location Markdown-link instructions for %s chats', async (provider) => {
        const resolveAiServiceForProvider = vi.fn().mockReturnValue(sdkMocks.service as any);
        const executor = new ChatExecutor(store, makeOptions(store, {
            provider: 'codex',
            resolveAiServiceForProvider,
        }));
        const task = makeChatTask('ask', `task-source-link-${provider}`);
        task.payload = { ...(task.payload as any), provider } as any;

        await executor.execute(task, 'Hello');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(call.systemMessage?.content).toContain(SOURCE_LOCATION_MARKDOWN_LINK_SYSTEM_MESSAGE);
    });

    it('omits source-location Markdown-link instructions for Codex chats', async () => {
        const resolveAiServiceForProvider = vi.fn().mockReturnValue(sdkMocks.service as any);
        const executor = new ChatExecutor(store, makeOptions(store, {
            provider: 'copilot',
            resolveAiServiceForProvider,
        }));
        const task = makeChatTask('ask', 'task-source-link-codex');
        task.payload = { ...(task.payload as any), provider: 'codex' } as any;

        await executor.execute(task, 'Hello');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(call.systemMessage?.content ?? '').not.toContain(SOURCE_LOCATION_MARKDOWN_LINK_SYSTEM_MESSAGE);
    });
});

// ============================================================================
// Shared behaviour — parameterised per executor
// ============================================================================

interface ExecutorFactory {
    label: string;
    expectedAgentMode: string;
    expectsSystemMessage: boolean;
    makeExecutor: (store: ReturnType<typeof createMockProcessStore>, overrides?: Partial<ChatModeExecutorOptions>) => { execute: (task: QueuedTask, prompt: string) => Promise<unknown> };
    makeTask: (id?: string) => QueuedTask;
}

const executors: ExecutorFactory[] = [
    {
        label: 'ChatExecutor (ask)',
        expectedAgentMode: 'interactive',
        expectsSystemMessage: true,
        makeExecutor: (store, overrides) => new ChatExecutor(store, makeOptions(store, overrides)),
        makeTask: (id) => makeChatTask('ask', id),
    },
    {
        label: 'AutopilotExecutor (autopilot)',
        expectedAgentMode: 'autopilot',
        expectsSystemMessage: true,
        makeExecutor: (store, overrides) => new AutopilotExecutor(store, makeOptions(store, overrides)),
        makeTask: (id) => makeChatTask('autopilot', id),
    },
];

for (const { label, expectedAgentMode, expectsSystemMessage, makeExecutor, makeTask } of executors) {
    describe(label, () => {
        let store: ReturnType<typeof createMockProcessStore>;

        beforeEach(() => {
            store = createMockProcessStore();
            sdkMocks.resetAll();
            sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
            sdkMocks.mockSendMessage.mockResolvedValue({
                success: true,
                response: 'AI answer',
                sessionId: 'sess-1',
                toolCalls: [],
            });
        });

        it('calls aiService.sendMessage with the correct agentMode', async () => {
            const executor = makeExecutor(store);
            const task = makeTask();

            await executor.execute(task, 'Hello');

            expect(sdkMocks.mockSendMessage).toHaveBeenCalledOnce();
            const call = sdkMocks.mockSendMessage.mock.calls[0][0];
            expect(call.mode).toBe(expectedAgentMode);
        });

        it('passes infiniteSessions enabled to sendMessage', async () => {
            const executor = makeExecutor(store);
            const task = makeTask();

            await executor.execute(task, 'Hello');

            const call = sdkMocks.mockSendMessage.mock.calls[0][0];
            expect(call.infiniteSessions).toEqual({ enabled: true });
        });

        it('sends the configured idle timeout, and the 1-hour default when unset', async () => {
            // Regression: `idleTimeoutMs` was never set on the first-turn send
            // options, so the admin idle-timeout setting had no effect at all.
            const configured = makeExecutor(store, {
                queueConfig: createFixedQueueRuntimeConfig({
                    defaultTimeoutMs: 30_000,
                    defaultIdleTimeoutMs: 45_000,
                }),
            });
            await configured.execute(makeTask('task-idle-set'), 'Hello');
            expect(sdkMocks.mockSendMessage.mock.calls[0][0].idleTimeoutMs).toBe(45_000);

            sdkMocks.mockSendMessage.mockClear();

            const unset = makeExecutor(store);
            await unset.execute(makeTask('task-idle-unset'), 'Hello');
            expect(sdkMocks.mockSendMessage.mock.calls[0][0].idleTimeoutMs)
                .toBe(DEFAULT_AI_IDLE_TIMEOUT_MS);
        });

        it('sends no dangerous-command guard while the admin flag is off', async () => {
            // Ship-dark contract: with the flag off the turn carries no new key
            // at all, so it is byte-identical to what it sent before the guard.
            const executor = makeExecutor(store);
            await executor.execute(makeTask('task-guard-off'), 'Hello');

            const call = sdkMocks.mockSendMessage.mock.calls[0][0];
            expect(call.dangerousCommandGuard).toBeUndefined();
        });

        it(`${expectedAgentMode === 'interactive' ? 'gates' : 'does not gate'} shell calls once the flag is on`, async () => {
            const executor = makeExecutor(store, {
                queueConfig: createFixedQueueRuntimeConfig({
                    config: { dangerousCommandGuard: { enabled: true } },
                }),
            });
            await executor.execute(makeTask('task-guard-on'), 'Hello');

            const call = sdkMocks.mockSendMessage.mock.calls[0][0];
            if (expectedAgentMode === 'interactive') {
                // Ask mode: guard on, with a live approval channel — a dashboard
                // chat's first turn is opened by someone who is watching it.
                expect(call.dangerousCommandGuard?.enabled).toBe(true);
                expect(typeof call.dangerousCommandGuard?.requestApproval).toBe('function');
            } else {
                // Autopilot is explicitly user-authorized and never gated.
                expect(call.dangerousCommandGuard).toBeUndefined();
            }
        });

        it(`${expectedAgentMode === 'interactive' ? 'persists' : 'never records'} a guard decision on the process record`, async () => {
            // AC-08: the decision has to survive the turn, so the sink the SDK
            // calls writes it onto the process metadata.
            const executor = makeExecutor(store, {
                queueConfig: createFixedQueueRuntimeConfig({
                    config: { dangerousCommandGuard: { enabled: true } },
                }),
            });
            const task = makeTask('task-guard-audit');
            const processId = toQueueProcessId(task.id);
            await store.addProcess({
                id: processId,
                metadata: { type: 'chat' },
            } as never);
            await executor.execute(task, 'Hello');

            const call = sdkMocks.mockSendMessage.mock.calls[0][0];
            if (expectedAgentMode !== 'interactive') {
                expect(call.dangerousCommandGuard).toBeUndefined();
                return;
            }

            call.dangerousCommandGuard.reportDecision({
                ruleId: 'pipe-to-shell',
                decision: 'denied',
                timestamp: '2026-09-07T00:00:00.000Z',
            });

            // The write is fire-and-forget so the model's answer never waits on it.
            await vi.waitFor(() => {
                const trail = readDangerousCommandAudit(store.processes.get(processId)?.metadata);
                expect(trail).toEqual([
                    {
                        ruleId: 'pipe-to-shell',
                        decision: 'denied',
                        fromSessionApproval: false,
                        timestamp: '2026-09-07T00:00:00.000Z',
                    },
                ]);
            });
        });

        it('opts into warm-client keep-alive (keepWarm: true)', async () => {
            // Interactive chat-process turns (ask, autopilot) request keepWarm so
            // the SDK service retains the provider client for this process's next
            // turn.
            const executor = makeExecutor(store);
            const task = makeTask();

            await executor.execute(task, 'Hello');

            const call = sdkMocks.mockSendMessage.mock.calls[0][0];
            expect(call.keepWarm).toBe(true);
            expect(call.warmKey).toBe(`queue_${task.id}`);
        });

        it(`${expectsSystemMessage ? 'includes' : 'omits'} system message`, async () => {
            const executor = makeExecutor(store);
            const task = makeTask();

            await executor.execute(task, 'Hello');

            const call = sdkMocks.mockSendMessage.mock.calls[0][0];
            // The system message is mode-invariant now: whichever executor ran,
            // the read-only block is on the user turn, never in this channel.
            if (expectsSystemMessage) {
                expect(call.systemMessage).toBeDefined();
                expect(call.systemMessage.content).not.toContain('<coc-read-only-mode>');
                expect(call.systemMessage.content).toContain(SOURCE_LOCATION_MARKDOWN_LINK_SYSTEM_MESSAGE);
                if (expectedAgentMode === 'interactive') {
                    expect(call.prompt).toContain(READ_ONLY_SYSTEM_MESSAGE.trim());
                } else {
                    expect(call.prompt).not.toContain('<coc-read-only-mode>');
                }
            } else {
                expect(call.systemMessage).toBeUndefined();
            }
        });

        it('returns response, sessionId, toolCalls, timeline, pendingSuggestions', async () => {
            const executor = makeExecutor(store);
            const task = makeTask();

            const result = await executor.execute(task, 'Hello') as any;

            expect(result.response).toBe('AI answer');
            expect(result.sessionId).toBe('sess-1');
            expect(Array.isArray(result.timeline)).toBe(true);
            // pendingSuggestions is undefined when no suggestions tool fires
        });

        it('stores the recovered Copilot answer as assistant content after the follow-up tool', async () => {
            const answer = 'Verdict: APPROVE. All five edits are confirmed.';
            sdkMocks.mockSendMessage.mockImplementation(async (options: SendMessageOptions) => {
                let emit: ((event: ISessionEvent) => void) | undefined;
                const session: IStreamableSession = {
                    sessionId: 'recovered-session',
                    on: handler => {
                        emit = handler;
                        return () => { emit = undefined; };
                    },
                    send: async () => {
                        emit?.({ type: 'assistant.message', data: {
                            content: '', reasoningText: answer,
                            toolRequests: [{ toolCallId: 'follow-ups', name: 'suggest_follow_ups' }],
                        } });
                        emit?.({ type: 'tool.execution_start', data: { toolCallId: 'follow-ups', toolName: 'suggest_follow_ups' } });
                        emit?.({ type: 'tool.execution_complete', data: { toolCallId: 'follow-ups', success: true } });
                        emit?.({ type: 'assistant.message', data: { content: '' } });
                        emit?.({ type: 'assistant.turn_end' });
                        emit?.({ type: 'session.idle' });
                    },
                    disconnect: async () => {},
                };
                const result = await new StreamingSession().run(session, {
                    prompt: options.prompt, timeoutMs: 5000,
                    onStreamingChunk: options.onStreamingChunk, onToolEvent: options.onToolEvent,
                });
                return { ...result, success: true, sessionId: session.sessionId };
            });
            const executor = makeExecutor(store);
            const task = makeTask('recovered-answer');
            const runner = new ProcessLifecycleRunner(store, undefined, vi.fn());
            const result = await runner.run(task, {
                cancelledTasks: new Set<string>(),
                executeByTypeFn: (queued, prompt) => executor.execute(queued, prompt),
                executeFollowUpFn: vi.fn(),
                getWorkingDirectoryFn: () => process.cwd(),
            });

            expect(result.success).toBe(true);
            const assistant = store.processes.get(toQueueProcessId(task.id))?.conversationTurns?.find(turn => turn.role === 'assistant');
            expect(assistant?.content).toBe(answer);
            expect(assistant?.timeline?.map(item => item.type)).toEqual(['tool-start', 'content']);
            expect(assistant?.timeline?.[0].toolCall?.name).toBe('suggest_follow_ups');
            expect(assistant?.timeline?.[1].content).toBe(answer);
            expect(store.emitProcessOutput).toHaveBeenCalledWith(toQueueProcessId(task.id), answer);
        });

        it('stores only visible Copilot text when it follows suggest_follow_ups', async () => {
            const visibleAnswer = 'The latest commit is a469b5a89.';
            const leakedThinking = "I'm checking the commit hash...";
            sdkMocks.mockSendMessage.mockImplementation(async (options: SendMessageOptions) => {
                let emit: ((event: ISessionEvent) => void) | undefined;
                const session: IStreamableSession = {
                    sessionId: 'visible-answer-session',
                    on: handler => {
                        emit = handler;
                        return () => { emit = undefined; };
                    },
                    send: async () => {
                        emit?.({ type: 'assistant.message', data: {
                            content: '', reasoningText: leakedThinking,
                            toolRequests: [{ toolCallId: 'follow-ups', name: 'suggest_follow_ups' }],
                        } });
                        emit?.({ type: 'assistant.message_delta', data: { deltaContent: visibleAnswer } });
                        emit?.({ type: 'assistant.message', data: { content: visibleAnswer } });
                        emit?.({ type: 'session.idle' });
                    },
                    disconnect: async () => {},
                };
                const result = await new StreamingSession().run(session, {
                    prompt: options.prompt, timeoutMs: 5000,
                    onStreamingChunk: options.onStreamingChunk, onToolEvent: options.onToolEvent,
                });
                return { ...result, success: true, sessionId: session.sessionId };
            });
            const executor = makeExecutor(store);
            const task = makeTask('visible-after-follow-ups');
            const runner = new ProcessLifecycleRunner(store, undefined, vi.fn());
            const result = await runner.run(task, {
                cancelledTasks: new Set<string>(),
                executeByTypeFn: (queued, prompt) => executor.execute(queued, prompt),
                executeFollowUpFn: vi.fn(),
                getWorkingDirectoryFn: () => process.cwd(),
            });

            expect(result.success).toBe(true);
            const assistant = store.processes.get(toQueueProcessId(task.id))?.conversationTurns?.find(turn => turn.role === 'assistant');
            expect(assistant?.content).toBe(visibleAnswer);
            expect(assistant?.content).not.toContain(leakedThinking);
        });

        it('throws when AI SDK is unavailable', async () => {
            sdkMocks.mockIsAvailable.mockResolvedValue({ available: false, error: 'no token' });

            const executor = makeExecutor(store);
            const task = makeTask();

            await expect(executor.execute(task, 'Hello')).rejects.toThrow('Copilot SDK not available');
        });

        it('throws when sendMessage returns success: false', async () => {
            sdkMocks.mockSendMessage.mockResolvedValue({ success: false, error: 'rate limit' });

            const executor = makeExecutor(store);
            const task = makeTask();

            await expect(executor.execute(task, 'Hello')).rejects.toThrow('rate limit');
        });

        it('forwards streaming chunks via store.emitProcessOutput', async () => {
            sdkMocks.mockSendMessage.mockImplementation(async (opts: any) => {
                opts.onStreamingChunk('chunk-a');
                opts.onStreamingChunk('chunk-b');
                return { success: true, response: 'done', sessionId: 's1', toolCalls: [] };
            });

            const executor = makeExecutor(store);
            const task = makeTask();

            await executor.execute(task, 'Hello');

            expect(store.emitProcessOutput).toHaveBeenCalledWith(
                `queue_${task.id}`,
                'chunk-a',
            );
            expect(store.emitProcessOutput).toHaveBeenCalledWith(
                `queue_${task.id}`,
                'chunk-b',
            );
        });

        it('relays mid-turn usage as a token-usage event (AC-05, initial run)', async () => {
            sdkMocks.mockSendMessage.mockImplementation(async (opts: any) => {
                opts.onTokenUsage({ tokenLimit: 200_000, currentTokens: 12_000 });
                opts.onTokenUsage({ tokenLimit: 200_000, currentTokens: 34_000, systemTokens: 2_000 });
                return { success: true, response: 'done', sessionId: 's1', toolCalls: [] };
            });

            const executor = makeExecutor(store);
            const task = makeTask();

            await executor.execute(task, 'Hello');

            expect(store.emitProcessEvent).toHaveBeenCalledWith(`queue_${task.id}`, {
                type: 'token-usage',
                sessionTokenLimit: 200_000,
                sessionCurrentTokens: 12_000,
            });
            expect(store.emitProcessEvent).toHaveBeenCalledWith(`queue_${task.id}`, {
                type: 'token-usage',
                sessionTokenLimit: 200_000,
                sessionCurrentTokens: 34_000,
                sessionSystemTokens: 2_000,
            });
        });

        it('stores sdkSessionId via onSessionCreated', async () => {
            // Make the mock call onSessionCreated (as the real SDK does when creating a session)
            sdkMocks.mockSendMessage.mockImplementation(async (opts: any) => {
                opts.onSessionCreated?.('sess-1');
                return { success: true, response: 'AI answer', sessionId: 'sess-1', toolCalls: [] };
            });

            const executor = makeExecutor(store);
            const task = makeTask();

            await executor.execute(task, 'Hello');

            expect(store.updateProcess).toHaveBeenCalledWith(
                `queue_${task.id}`,
                expect.objectContaining({ sdkSessionId: 'sess-1' }),
            );
        });
    });
}

// ============================================================================
// Mode-specific system message content tests
// ============================================================================

describe('ChatExecutor system message content', () => {
    let store: ReturnType<typeof createMockProcessStore>;

    beforeEach(() => {
        store = createMockProcessStore();
        sdkMocks.resetAll();
        sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
        sdkMocks.mockSendMessage.mockResolvedValue({ success: true, response: 'ok', sessionId: 's1' });
    });

    it('injects the plan destination into the user turn when the task has a workingDirectory', async () => {
        const executor = new ChatExecutor(store, makeOptions(store));
        const task: QueuedTask = {
            id: 'task-wd',
            type: 'chat',
            priority: 'normal',
            status: 'running',
            createdAt: Date.now(),
            payload: { kind: 'chat', mode: 'ask', prompt: 'Hi', workingDirectory: '/fake/ws' },
            config: {},
            displayName: 'Hi',
        };

        await executor.execute(task, 'Hi');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(call.prompt).toContain('<chosen-folder>');
        expect(call.systemMessage?.content).not.toContain('<chosen-folder>');
    });

    it('does NOT inject auto-folder block when task has no workingDirectory', async () => {
        const executor = new ChatExecutor(store, makeOptions(store));
        const task = makeChatTask('ask', 'task-no-wd');

        await executor.execute(task, 'Hi');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(call.prompt).toContain(READ_ONLY_SYSTEM_MESSAGE.trim());
        expect(call.systemMessage?.content).toContain(SOURCE_LOCATION_MARKDOWN_LINK_SYSTEM_MESSAGE);
        expect(call.systemMessage?.content).not.toContain('<chosen-folder>');
    });

    it('injects note-file permission block when payload has noteChat.notePath', async () => {
        const executor = new ChatExecutor(store, makeOptions(store));
        const task: QueuedTask = {
            id: 'task-note',
            type: 'chat',
            priority: 'normal',
            status: 'running',
            createdAt: Date.now(),
            payload: {
                kind: 'chat',
                mode: 'ask',
                prompt: 'Hi',
                context: { noteChat: { notePath: 'notes/design.md' } },
            },
            config: {},
            displayName: 'Hi',
        };

        await executor.execute(task, 'Hi');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(call.systemMessage?.content).toContain('notes/design.md');
        expect(call.systemMessage?.content).toContain('You may also edit the attached note file');
    });

    it('gives a sentinel chat ask-mode enforcement plus the dispatcher rules, with no plan destination', async () => {
        const executor = new ChatExecutor(store, makeOptions(store));
        const task: QueuedTask = {
            id: 'task-sentinel',
            type: 'chat',
            priority: 'normal',
            status: 'running',
            createdAt: Date.now(),
            payload: { kind: 'chat', mode: 'sentinel', prompt: 'Hi', workingDirectory: '/fake/ws' },
            config: {},
            displayName: 'Hi',
        };

        await executor.execute(task, 'Hi');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(call.mode).toBe('interactive');
        expect(call.prompt).toContain(READ_ONLY_SYSTEM_MESSAGE.trim());
        expect(call.prompt).toContain(SENTINEL_DISPATCHER_DIRECTIVE);
        expect(call.prompt).not.toContain('<chosen-folder>');
        expect(call.systemMessage?.content ?? '').not.toContain(SENTINEL_DISPATCHER_DIRECTIVE);
        expect(call.systemMessage?.content).toContain(SENTINEL_JOB_REVIEW_INSTRUCTIONS);
        expect(call.prompt).not.toContain(SENTINEL_JOB_REVIEW_INSTRUCTIONS);
    });

    it('does not give an ask chat the dispatcher rules', async () => {
        const executor = new ChatExecutor(store, makeOptions(store));
        await executor.execute(makeChatTask('ask', 'task-ask-no-dispatcher'), 'Hi');

        expect(sdkMocks.mockSendMessage.mock.calls[0][0].prompt).not.toContain(SENTINEL_DISPATCHER_DIRECTIVE);
        expect(sdkMocks.mockSendMessage.mock.calls[0][0].systemMessage?.content ?? '').not.toContain(SENTINEL_JOB_REVIEW_INSTRUCTIONS);
    });

    it('does NOT inject note-file block when noteChat is absent', async () => {
        const executor = new ChatExecutor(store, makeOptions(store));
        const task = makeChatTask('ask', 'task-no-note');

        await executor.execute(task, 'Hi');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(call.systemMessage?.content ?? '').not.toContain('You may also edit the attached note file');
    });
});

/**
 * A first turn always injects the mode block — there is no session that could
 * already hold it — and records the marker on the user turn so the first
 * follow-up can tell the model already has it (`shouldInjectChatModeDirective`).
 */
describe('first-turn chat-mode directive is recorded', () => {
    let store: ReturnType<typeof createMockProcessStore>;

    beforeEach(() => {
        store = createMockProcessStore();
        sdkMocks.resetAll();
        sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
        sdkMocks.mockSendMessage.mockResolvedValue({ success: true, response: 'ok', sessionId: 's1' });
    });

    it('persists the ask directive verbatim on the first user turn', async () => {
        const task = makeChatTask('ask', 'task-mode-record');
        const processId = toQueueProcessId(task.id);
        await store.addProcess({
            id: processId,
            type: 'chat',
            status: 'running',
            startTime: new Date(),
            promptPreview: 'Hi',
            conversationTurns: [
                { role: 'user', content: 'Hi', timestamp: new Date(), turnIndex: 0, timeline: [] },
            ],
        });

        await new ChatExecutor(store, makeOptions(store)).execute(task, 'Hi');

        expect(store.updateTurnChatModeContext).toHaveBeenCalledWith(
            processId,
            0,
            expect.stringContaining(READ_ONLY_SYSTEM_MESSAGE.trim()),
        );
        const recorded = store.processes.get(processId)?.conversationTurns?.[0].chatModeContext ?? '';
        // Verbatim: the marker is the exact block the prompt carried.
        expect(sdkMocks.mockSendMessage.mock.calls[0][0].prompt).toContain(recorded);
    });
});

describe('first-turn Sentinel additional instructions', () => {
    let store: ReturnType<typeof createMockProcessStore>;
    const OPEN = `<${ADDITIONAL_INSTRUCTIONS_TAG}>`;

    beforeEach(() => {
        store = createMockProcessStore();
        sdkMocks.resetAll();
        sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
        sdkMocks.mockSendMessage.mockResolvedValue({ success: true, response: 'ok', sessionId: 's1' });
    });

    async function run(mode: 'sentinel' | 'ask', enabled: boolean, id: string) {
        const task: QueuedTask = { ...makeChatTask('ask', id), payload: { kind: 'chat', mode, prompt: 'Hi' } } as QueuedTask;
        const processId = toQueueProcessId(task.id);
        await store.addProcess({
            id: processId,
            type: 'chat',
            status: 'running',
            startTime: new Date(),
            promptPreview: 'Hi',
            metadata: { type: 'chat', mode, additionalInstructions: { text: 'Keep replies under three lines.' } } as any,
            conversationTurns: [{ role: 'user', content: 'Hi', timestamp: new Date(), turnIndex: 0, timeline: [] }],
        });
        const queueConfig = createFixedQueueRuntimeConfig({ config: { features: { sentinelAdditionalInstructions: enabled } } as any });
        await new ChatExecutor(store, makeOptions(store, { queueConfig })).execute(task, 'Hi');
        return { call: sdkMocks.mockSendMessage.mock.calls[0][0], processId };
    }

    it('appends the saved text once after the dispatcher rules, outside the system message and marker', async () => {
        const { call, processId } = await run('sentinel', true, 'task-ai-first');
        expect(call.prompt.split(OPEN)).toHaveLength(2);
        expect(call.prompt).toContain('Keep replies under three lines.');
        expect(call.prompt.indexOf(OPEN)).toBeGreaterThan(call.prompt.indexOf(SENTINEL_DISPATCHER_DIRECTIVE));
        expect(call.systemMessage?.content ?? '').not.toContain(OPEN);
        expect(call.systemMessage?.content).toContain(SENTINEL_JOB_REVIEW_INSTRUCTIONS);
        expect(store.processes.get(processId)?.conversationTurns?.[0].chatModeContext ?? '').not.toContain(OPEN);
    });

    it('omits the block when the flag is off', async () => {
        const { call } = await run('sentinel', false, 'task-ai-first-off');
        expect(call.prompt).toContain(SENTINEL_DISPATCHER_DIRECTIVE);
        expect(call.prompt).not.toContain(OPEN);
    });

    it('omits the block for non-Sentinel chats', async () => {
        const { call } = await run('ask', true, 'task-ai-first-ask');
        expect(call.prompt).not.toContain(OPEN);
    });
});

describe('ChatExecutor legacy plan-mode system message content', () => {
    let store: ReturnType<typeof createMockProcessStore>;

    beforeEach(() => {
        store = createMockProcessStore();
        sdkMocks.resetAll();
        sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
        sdkMocks.mockSendMessage.mockResolvedValue({ success: true, response: 'ok', sessionId: 's1' });
    });

    it('injects note-file permission block when a legacy plan payload has noteChat.notePath', async () => {
        const executor = new ChatExecutor(store, makeOptions(store));
        const task: QueuedTask = {
            id: 'task-plan-note',
            type: 'chat',
            priority: 'normal',
            status: 'running',
            createdAt: Date.now(),
            payload: {
                kind: 'chat',
                mode: 'plan',
                prompt: 'Plan it',
                context: { noteChat: { notePath: 'notes/spec.md' } },
            },
            config: {},
            displayName: 'Plan it',
        };

        await executor.execute(task, 'Plan it');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(call.systemMessage?.content).toContain('notes/spec.md');
        expect(call.systemMessage?.content).toContain('You may also edit the attached note file');
    });
});

// ============================================================================
// ChatExecutor injects ask_user tool when enabled
// ============================================================================

describe('ChatExecutor ask_user enabled', () => {
    let store: ReturnType<typeof createMockProcessStore>;

    beforeEach(() => {
        store = createMockProcessStore();
        sdkMocks.resetAll();
        sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
        sdkMocks.mockSendMessage.mockResolvedValue({ success: true, response: 'ok', sessionId: 's1' });
    });

    it('includes ask_user tool when askUser option is enabled', async () => {
        const executor = new ChatExecutor(store, makeOptions(store, {
            askUser: { enabled: true },
        } as any));
        const task = makeChatTask('ask', 'task-no-ask');

        await executor.execute(task, 'Hello');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        const toolNames = (call.tools ?? []).map((t: any) => t.name);
        expect(toolNames).toContain('ask_user');
    });

    it('does not staple ask_user tool guidance onto the user prompt', async () => {
        const executor = new ChatExecutor(store, makeOptions(store, {
            askUser: { enabled: true },
        } as any));
        const task = makeChatTask('ask', 'task-no-ask-suffix');

        await executor.execute(task, 'Hello');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        // Guidance lives in the ask_user tool description, not in injected
        // prose — so neither the user prompt nor the systemMessage carries it.
        expect(call.prompt).not.toContain('ask_user');
        const systemContent = call.systemMessage?.content ?? '';
        expect(systemContent).not.toContain('ask_user');
        // The tool itself is still registered and carries its own guidance.
        const askTool = (call.tools ?? []).find((t: any) => t.name === 'ask_user');
        expect(askTool).toBeDefined();
        expect(askTool.description).toContain('clarification');
    });
});

// ============================================================================
// AutopilotExecutor registers ask_user too (mode-invariant tool block)
// ============================================================================

describe('AutopilotExecutor ask_user enabled', () => {
    let store: ReturnType<typeof createMockProcessStore>;

    beforeEach(() => {
        store = createMockProcessStore();
        sdkMocks.resetAll();
        sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
        sdkMocks.mockSendMessage.mockResolvedValue({ success: true, response: 'ok', sessionId: 's1' });
    });

    it('includes ask_user tool when askUser option is enabled', async () => {
        const executor = new AutopilotExecutor(store, makeOptions(store, {
            askUser: { enabled: true },
        } as any));
        const task = makeChatTask('autopilot', 'task-auto-ask');

        await executor.execute(task, 'Hello');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect((call.tools ?? []).map((t: any) => t.name)).toContain('ask_user');
    });

    it('omits ask_user when the global askUser config is disabled', async () => {
        const executor = new AutopilotExecutor(store, makeOptions(store, {
            askUser: { enabled: false },
        } as any));
        const task = makeChatTask('autopilot', 'task-auto-noask');

        await executor.execute(task, 'Hello');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect((call.tools ?? []).map((t: any) => t.name)).not.toContain('ask_user');
    });

    it('registers ask-user handles so the answer route can resolve the question', async () => {
        const executor = new AutopilotExecutor(store, makeOptions(store, {
            askUser: { enabled: true },
        } as any));
        const task = makeChatTask('autopilot', 'task-auto-handles');
        let handlesDuringTurn: unknown;
        sdkMocks.mockSendMessage.mockImplementation(async () => {
            handlesDuringTurn = executor.getAskUserHandles(`queue_${task.id}`);
            return { success: true, response: 'ok', sessionId: 's1' };
        });

        await executor.execute(task, 'Hello');

        // Without setAskUserHandles the POST /ask-user-response route 404s and
        // the question hangs — the exact failure this registration prevents.
        expect(handlesDuringTurn).toBeDefined();
    });
});

// ============================================================================
// System prompt persistence (chat-base-executor)
// ============================================================================

describe('ChatExecutor system prompt persistence', () => {
    let store: ReturnType<typeof createMockProcessStore>;

    beforeEach(() => {
        store = createMockProcessStore();
        sdkMocks.resetAll();
        sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
        sdkMocks.mockSendMessage.mockResolvedValue({ success: true, response: 'ok', sessionId: 's1' });
    });

    it('persists system prompt to process metadata after execute', async () => {
        const executor = new ChatExecutor(store, makeOptions(store));
        const task = makeChatTask('ask', 'task-sysprompt');
        const processId = `queue_${task.id}`;

        // Pre-add the process so the fire-and-forget getProcess finds it
        await store.addProcess({
            id: processId, type: 'chat', status: 'running',
            startTime: new Date(), promptPreview: 'Hello',
        } as any);

        await executor.execute(task, 'Hello');

        // Wait for the fire-and-forget IIFE to settle
        await Promise.resolve();
        await Promise.resolve();

        const systemPromptCall = vi.mocked(store.updateProcess).mock.calls.find(
            ([id, updates]) => id === processId
                && 'metadata' in updates
                && (updates as any).metadata?.systemPrompt != null,
        );
        expect(systemPromptCall).toBeDefined();
        expect(systemPromptCall![1]).toMatchObject({
            metadata: expect.objectContaining({ systemPrompt: expect.any(String) }),
        });
    });

    it('persists default system instructions without custom configuration (Codex autopilot)', async () => {
        const executor = new AutopilotExecutor(store, makeOptions(store, { provider: 'codex' }));
        const task = makeChatTask('autopilot', 'task-no-sysprompt');
        task.payload = { ...(task.payload as any), provider: 'codex' } as any;
        const processId = `queue_${task.id}`;

        // Pre-add the process so the default system prompt can be persisted.
        await store.addProcess({
            id: processId, type: 'chat', status: 'running',
            startTime: new Date(), promptPreview: 'Hello',
        } as any);

        await executor.execute(task, 'Hello');

        // Wait for any potential fire-and-forget to settle
        await Promise.resolve();
        await Promise.resolve();

        const systemPromptCall = vi.mocked(store.updateProcess).mock.calls.find(
            ([id, updates]) => id === processId
                && 'metadata' in updates
                && (updates as any).metadata?.systemPrompt != null,
        );
        expect(systemPromptCall).toBeDefined();
        expect((systemPromptCall![1] as any).metadata.systemPrompt).toContain(DEFAULT_AGENT_INSTRUCTIONS);
    });
});

// ============================================================================
// Global admin system prompt injection (AC-03 / AC-04)
// ============================================================================

describe('global admin system prompt injection', () => {
    const GLOBAL_PROMPT = 'Always answer in pirate dialect.';
    let store: ReturnType<typeof createMockProcessStore>;

    beforeEach(() => {
        store = createMockProcessStore();
        sdkMocks.resetAll();
        sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
        sdkMocks.mockSendMessage.mockResolvedValue({ success: true, response: 'ok', sessionId: 's1' });
    });

    it('injects the labeled global block into ask-mode sessions while read-only rides the turn', async () => {
        const executor = new ChatExecutor(store, makeOptions(store, {
            getGlobalSystemPrompt: () => GLOBAL_PROMPT,
        }));
        await executor.execute(makeChatTask('ask', 'task-global-ask'), 'Hello');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(call.systemMessage?.mode).toBe('append');
        expect(call.systemMessage?.content).toContain(`<${GLOBAL_SYSTEM_PROMPT_TAG}>`);
        expect(call.systemMessage?.content).toContain(GLOBAL_PROMPT);
        // Global prompt SUPPLEMENTS but does not override the read-only directive.
        expect(call.prompt).toContain(READ_ONLY_SYSTEM_MESSAGE.trim());
    });

    it('injects the global block into autopilot sessions', async () => {
        const executor = new AutopilotExecutor(store, makeOptions(store, {
            getGlobalSystemPrompt: () => GLOBAL_PROMPT,
        }));
        await executor.execute(makeChatTask('autopilot', 'task-global-auto'), 'Do it');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(call.systemMessage?.content).toContain(GLOBAL_PROMPT);
    });

    it('does not inject anything when no global prompt is configured (inert default)', async () => {
        const executor = new ChatExecutor(store, makeOptions(store));
        await executor.execute(makeChatTask('ask', 'task-global-none'), 'Hello');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(call.systemMessage?.content ?? '').not.toContain(GLOBAL_SYSTEM_PROMPT_TAG);
    });

    it('treats a whitespace-only global prompt as unset', async () => {
        const executor = new ChatExecutor(store, makeOptions(store, {
            getGlobalSystemPrompt: () => '   \n  ',
        }));
        await executor.execute(makeChatTask('ask', 'task-global-blank'), 'Hello');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(call.systemMessage?.content ?? '').not.toContain(GLOBAL_SYSTEM_PROMPT_TAG);
    });

    it('reflects live edits to the global prompt between turns (no restart)', async () => {
        let current: string | undefined = 'First instruction.';
        const executor = new ChatExecutor(store, makeOptions(store, {
            getGlobalSystemPrompt: () => current,
        }));

        await executor.execute(makeChatTask('ask', 'task-global-live-1'), 'Hello');
        expect(sdkMocks.mockSendMessage.mock.calls[0][0].systemMessage?.content).toContain('First instruction.');

        current = 'Second instruction.';
        await executor.execute(makeChatTask('ask', 'task-global-live-2'), 'Hello again');
        const secondCall = sdkMocks.mockSendMessage.mock.calls[1][0];
        expect(secondCall.systemMessage?.content).toContain('Second instruction.');
        expect(secondCall.systemMessage?.content).not.toContain('First instruction.');
    });

    it('persists the global block in process metadata systemPrompt', async () => {
        const executor = new ChatExecutor(store, makeOptions(store, {
            getGlobalSystemPrompt: () => GLOBAL_PROMPT,
        }));
        const task = makeChatTask('ask', 'task-global-persist');
        const processId = `queue_${task.id}`;
        await store.addProcess({
            id: processId, type: 'chat', status: 'running',
            startTime: new Date(), promptPreview: 'Hello',
        } as any);

        await executor.execute(task, 'Hello');
        await Promise.resolve();
        await Promise.resolve();

        const persistCall = vi.mocked(store.updateProcess).mock.calls.find(
            ([id, updates]) => id === processId && (updates as any).metadata?.systemPrompt != null,
        );
        expect(persistCall).toBeDefined();
        expect((persistCall![1] as any).metadata.systemPrompt).toContain(GLOBAL_PROMPT);
    });

    it.each(['copilot', 'codex', 'claude'] as const)(
        'reaches provider-level systemMessage for %s-routed sessions (provider parity)',
        async (provider) => {
            const resolveAiServiceForProvider = vi.fn().mockReturnValue(sdkMocks.service as any);
            const executor = new ChatExecutor(store, makeOptions(store, {
                provider: 'copilot',
                getGlobalSystemPrompt: () => GLOBAL_PROMPT,
                resolveAiServiceForProvider,
            }));
            const task = makeChatTask('ask', `task-global-${provider}`);
            task.payload = { ...(task.payload as any), provider } as any;

            await executor.execute(task, 'Hello');

            expect(resolveAiServiceForProvider).toHaveBeenCalledWith(provider);
            const call = sdkMocks.mockSendMessage.mock.calls[0][0];
            expect(call.systemMessage?.content).toContain(GLOBAL_PROMPT);
        },
    );
});

describe('AutopilotExecutor system message', () => {
    let store: ReturnType<typeof createMockProcessStore>;

    beforeEach(() => {
        store = createMockProcessStore();
        sdkMocks.resetAll();
        sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
        sdkMocks.mockSendMessage.mockResolvedValue({ success: true, response: 'ok', sessionId: 's1' });
    });

    it('passes source-location instructions without read-only mode for Copilot', async () => {
        const executor = new AutopilotExecutor(store, makeOptions(store));
        const task: QueuedTask = {
            id: 'task-auto-wd',
            type: 'chat',
            priority: 'normal',
            status: 'running',
            createdAt: Date.now(),
            payload: { kind: 'chat', mode: 'autopilot', prompt: 'Do it', workingDirectory: '/fake/ws' },
            config: {},
            displayName: 'Do it',
        };

        await executor.execute(task, 'Do it');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(call.systemMessage?.content).toContain(SOURCE_LOCATION_MARKDOWN_LINK_SYSTEM_MESSAGE);
        expect(call.systemMessage?.content).not.toContain('<coc-read-only-mode>');
        expect(call.prompt).not.toContain('<coc-read-only-mode>');
    });
});

describe('ClassificationExecutor ask-mode behavior', () => {
    let store: ReturnType<typeof createMockProcessStore>;

    beforeEach(() => {
        store = createMockProcessStore();
        sdkMocks.resetAll();
        sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
        sdkMocks.mockSendMessage.mockResolvedValue({ success: true, response: 'ok', sessionId: 's1', toolCalls: [] });
    });

    it('runs classification in interactive ask mode with the read-only directive on the turn', async () => {
        const executor = new ClassificationExecutor(store, makeOptions(store));
        const task = makeClassificationTask('task-classify-ask-mode');

        await executor.execute(task, 'Classify PR #42');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(call.mode).toBe('interactive');
        expect(call.systemMessage?.mode).toBe('append');
        expect(call.systemMessage?.content).not.toContain('<coc-read-only-mode>');
        expect(call.prompt).toContain(READ_ONLY_SYSTEM_MESSAGE.trim());
    });

    it('stays cold (no keepWarm) — a one-shot background job must not retain the client', async () => {
        const executor = new ClassificationExecutor(store, makeOptions(store));
        const task = makeClassificationTask('task-classify-cold');

        await executor.execute(task, 'Classify PR #42');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(call.keepWarm).toBeUndefined();
        expect(call.warmKey).toBeUndefined();
    });

    it('splits repo instructions: shared half in the system prompt, ask half on the turn', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-classify-ask-instructions-'));
        try {
            const instructionDir = path.join(tmpRoot, '.github', 'coc');
            fs.mkdirSync(instructionDir, { recursive: true });
            fs.writeFileSync(path.join(instructionDir, 'instructions.md'), 'Base classification instruction\n');
            fs.writeFileSync(path.join(instructionDir, 'instructions-ask.md'), 'Ask classification instruction\n');
            fs.writeFileSync(path.join(instructionDir, 'instructions-autopilot.md'), 'Autopilot classification instruction\n');

            const executor = new ClassificationExecutor(store, makeOptions(store));
            const task = makeClassificationTask('task-classify-ask-instructions', {
                workingDirectory: tmpRoot,
            });

            await executor.execute(task, 'Classify PR #42');

            const call = sdkMocks.mockSendMessage.mock.calls[0][0];
            const content = call.systemMessage?.content ?? '';
            // Base half in the system prompt, ask half on the user turn.
            expect(content).toContain('Base classification instruction');
            expect(content).not.toContain('Ask classification instruction');
            expect(content).not.toContain('Autopilot classification instruction');
            expect(call.prompt).toContain('Ask classification instruction');
            expect(call.prompt).not.toContain('Autopilot classification instruction');
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it('keeps saveClassification available when running in ask mode', async () => {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-classify-save-tool-'));
        try {
            const executor = new ClassificationExecutor(store, makeOptions(store), dataDir);
            const task = makeClassificationTask('task-classify-save-tool');

            await executor.execute(task, 'Classify PR #42');

            const call = sdkMocks.mockSendMessage.mock.calls[0][0];
            const toolNames = (call.tools ?? []).map((t: any) => t.name);
            expect(call.mode).toBe('interactive');
            expect(toolNames).toContain('saveClassification');
            expect(call.systemMessage?.content).toContain('saveClassification');
        } finally {
            fs.rmSync(dataDir, { recursive: true, force: true });
        }
    });
});

// ============================================================================
// Ralph grilling phase — ask_user clarification protocol
// ============================================================================

describe('ChatExecutor ralph grilling phase', () => {
    let store: ReturnType<typeof createMockProcessStore>;

    beforeEach(() => {
        store = createMockProcessStore();
        sdkMocks.resetAll();
        sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
        sdkMocks.mockSendMessage.mockResolvedValue({ success: true, response: 'ok', sessionId: 's1' });
    });

    function makeGrillingTask(id = 'task-grill'): QueuedTask {
        return {
            id,
            type: 'chat',
            priority: 'normal',
            status: 'running',
            createdAt: Date.now(),
            payload: {
                kind: 'chat',
                mode: 'ask',
                prompt: 'Grill me on this idea',
                context: { ralph: { phase: 'grilling' } },
            } as any,
            config: {},
            displayName: 'Grill me',
        };
    }

    it('prepends the grilling skill pointer to the user prompt (not system message)', async () => {
        const executor = new ChatExecutor(store, makeOptions(store, {
            askUser: { enabled: true },
        } as any));
        const task = makeGrillingTask();

        await executor.execute(task, 'Grill me on this idea');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        const systemContent = call.systemMessage?.content ?? '';
        const userPrompt = call.prompt ?? '';
        // System message must NOT contain Ralph/grilling content (AC-03)
        expect(systemContent).not.toContain('ultra-ralph');
        expect(systemContent).not.toContain('`grill` section');
        expect(systemContent).not.toContain('## Goal');
        // User prompt MUST contain the grill skill pointer and machine contract (AC-03)
        expect(userPrompt).toContain('ultra-ralph');
        expect(userPrompt).toContain('`grill` section');
        expect(userPrompt).toContain('## Goal');
    });

    it('exposes the ask_user tool to grilling tasks when askUser is enabled', async () => {
        const executor = new ChatExecutor(store, makeOptions(store, {
            askUser: { enabled: true },
        } as any));
        const task = makeGrillingTask('task-grill-tools');

        await executor.execute(task, 'Grill me');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        const toolNames = (call.tools ?? []).map((t: any) => t.name);
        expect(toolNames).toContain('ask_user');
    });

    it('precomputes a multi-agent question plan before the consolidated grilling turn', async () => {
        sdkMocks.mockSendMessage.mockImplementation(async (options: any) => {
            if (options.systemMessage?.content?.includes('one specialized Ralph grill agent')) {
                const role = /Agent role: (.+)/.exec(options.prompt)?.[1] ?? 'Unknown Agent';
                return {
                    success: true,
                    response: JSON.stringify({
                        questions: [{
                            question: `Question from ${role}`,
                            type: 'text',
                        }],
                    }),
                    sessionId: `agent-${role}`,
                };
            }
            return { success: true, response: 'ok', sessionId: 'main-session' };
        });
        const executor = new ChatExecutor(store, makeOptions(store, {
            askUser: { enabled: true },
            ralphMultiAgentGrillEnabled: true,
        } as any));
        const task = makeGrillingTask('task-grill-agent-plan');
        task.payload = {
            ...(task.payload as any),
            provider: 'copilot',
            context: {
                ralph: {
                    phase: 'grilling',
                    grill: {
                        enabled: true,
                        depth: 'light',
                        agents: [
                            { role: 'product', provider: 'copilot', model: 'gpt-5.5' },
                            { role: 'ux', provider: 'copilot', model: 'gpt-5.5' },
                            { role: 'architecture-system', provider: 'copilot', model: 'gpt-5.5' },
                        ],
                    },
                },
            },
        } as any;

        await executor.execute(task, 'Grill me on this idea');

        expect(sdkMocks.mockSendMessage).toHaveBeenCalledTimes(4);
        const planningEvents = vi.mocked(store.emitProcessEvent).mock.calls
            .filter(([, event]) => (event as any).type === 'ralph-grill-planning');
        expect(planningEvents).toHaveLength(2);
        expect((planningEvents[0][1] as any).ralphGrillPlanning).toMatchObject({
            status: 'running',
            depth: 'light',
            round: 1,
            maxRounds: RALPH_GRILL_MAX_ROUNDS,
            agentCount: 3,
            agents: [
                expect.objectContaining({ role: 'product', status: 'running', provenanceLabel: 'Product Agent · copilot/gpt-5.5' }),
                expect.objectContaining({ role: 'ux', status: 'running', provenanceLabel: 'UX Agent · copilot/gpt-5.5' }),
                expect.objectContaining({ role: 'architecture-system', status: 'running', provenanceLabel: 'Architecture/System Agent · copilot/gpt-5.5' }),
            ],
        });
        expect((planningEvents[1][1] as any).ralphGrillPlanning).toMatchObject({
            status: 'completed',
            depth: 'light',
            round: 1,
            maxRounds: RALPH_GRILL_MAX_ROUNDS,
            agents: [
                expect.objectContaining({ role: 'product', status: 'completed', candidateCount: 1 }),
                expect.objectContaining({ role: 'ux', status: 'completed', candidateCount: 1 }),
                expect.objectContaining({ role: 'architecture-system', status: 'completed', candidateCount: 1 }),
            ],
        });
        expect(vi.mocked(store.emitProcessEvent).mock.invocationCallOrder[0])
            .toBeLessThan(sdkMocks.mockSendMessage.mock.invocationCallOrder[0]);
        const agentCalls = sdkMocks.mockSendMessage.mock.calls.slice(0, 3).map(call => call[0]);
        expect(agentCalls.map(call => call.prompt)).toEqual([
            expect.stringContaining('Agent role: Product Agent'),
            expect.stringContaining('Agent role: UX Agent'),
            expect.stringContaining('Agent role: Architecture/System Agent'),
        ]);
        expect(agentCalls.every(call => call.loadDefaultMcpConfig === false)).toBe(true);

        const mainCall = sdkMocks.mockSendMessage.mock.calls[3][0];
        expect(mainCall.prompt).toContain('Multi-agent grilling is enabled');
        expect(mainCall.prompt).toContain('Actual grill-agent planning result');
        expect(mainCall.prompt).toContain('CoC already invoked the separate grill agents');
        expect(mainCall.prompt).toContain('[Product Agent · copilot/gpt-5.5] (text) Question from Product Agent');
        expect(mainCall.prompt).toContain('[UX Agent · copilot/gpt-5.5] (text) Question from UX Agent');
        expect(mainCall.prompt).toContain('Final goal coverage summary requirement');
        expect(mainCall.prompt).toContain('`## Agent Coverage Summary`');
        expect(mainCall.prompt).toContain('[decision] Depth: light');
        expect(mainCall.prompt).toContain(`[decision] Rounds run: 1 of up to ${RALPH_GRILL_MAX_ROUNDS}`);
        expect(mainCall.prompt).toContain('[decision] Provider/tier or provider/model used per agent:');
        expect(mainCall.prompt).toContain('[decision] Dedupe/conflict outcomes: raw 3 -> selected 3');
        expect(mainCall.prompt).toContain('[decision] Warnings / reduced coverage: none');
        expect((mainCall.tools ?? []).map((tool: any) => tool.name)).toContain('ask_user');
    });

    it('enriches the consolidated ask_user batch with Ralph grill provenance metadata', async () => {
        const task = makeGrillingTask('task-grill-agent-ask');
        const processId = `queue_${task.id}`;
        store.processes.set(processId, {
            id: processId,
            type: 'chat',
            status: 'running',
            startTime: new Date(),
            promptPreview: 'Grill me',
            fullPrompt: 'Grill me',
        });
        task.payload = {
            ...(task.payload as any),
            provider: 'copilot',
            context: {
                ralph: {
                    phase: 'grilling',
                    grill: {
                        enabled: true,
                        depth: 'light',
                        agents: [
                            { role: 'product', provider: 'copilot', model: 'gpt-5.5' },
                            { role: 'ux', provider: 'copilot', model: 'gpt-5.5' },
                            { role: 'architecture-system', provider: 'copilot', model: 'gpt-5.5' },
                        ],
                    },
                },
            },
        } as any;

        sdkMocks.mockSendMessage.mockImplementation(async (options: any) => {
            if (options.systemMessage?.content?.includes('one specialized Ralph grill agent')) {
                const role = /Agent role: (.+)/.exec(options.prompt)?.[1] ?? 'Unknown Agent';
                return {
                    success: true,
                    response: JSON.stringify({
                        questions: [{
                            question: `Question from ${role}`,
                            type: 'text',
                        }],
                    }),
                    sessionId: `agent-${role}`,
                };
            }

            const askTool = options.tools?.find((tool: any) => tool.name === 'ask_user');
            expect(askTool).toBeDefined();
            const responsePromise = askTool.handler({
                questions: [{
                    question: 'Question from Product Agent',
                    type: 'text',
                }],
            });
            await vi.waitFor(() => {
                const pendingQuestion = store.processes.get(processId)?.pendingAskUser?.[0];
                expect(pendingQuestion).toMatchObject({
                    question: 'Question from Product Agent',
                    ralphGrill: {
                        planning: {
                            depth: 'light',
                            consolidation: {
                                rawCandidateCount: 3,
                                selectedQuestionCount: 3,
                            },
                        },
                        sources: [expect.objectContaining({
                            role: 'product',
                            provenanceLabel: 'Product Agent · copilot/gpt-5.5',
                        })],
                    },
                });
            });
            const questionId = store.processes.get(processId)!.pendingAskUser![0].questionId;
            expect(executor.getAskUserHandles(processId)?.answerQuestion(questionId, 'answer')).toBe(true);
            await expect(responsePromise).resolves.toMatchObject([{
                questionId,
                answer: 'answer',
                skipped: false,
            }]);
            return { success: true, response: 'ok', sessionId: 'main-session' };
        });

        const executor = new ChatExecutor(store, makeOptions(store, {
            askUser: { enabled: true },
            ralphMultiAgentGrillEnabled: true,
        } as any));

        await executor.execute(task, 'Grill me on this idea');
    });

    it('does NOT add the grilling directive to a non-grilling ask task', async () => {
        const executor = new ChatExecutor(store, makeOptions(store, {
            askUser: { enabled: true },
        } as any));
        const task = makeChatTask('ask', 'task-not-grill');

        await executor.execute(task, 'Hello');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        const systemContent = call.systemMessage?.content ?? '';
        const userPrompt = call.prompt ?? '';
        expect(systemContent).not.toContain('ultra-ralph');
        expect(systemContent).not.toContain('## Goal');
        expect(userPrompt).not.toContain('ultra-ralph');
        expect(userPrompt).not.toContain('## Goal');
    });

    it('injects the goal-file save location (notes/Plans, *.goal.md) into the user prompt — not the system message', async () => {
        const executor = new ChatExecutor(store, makeOptions(store, {
            askUser: { enabled: true },
        } as any));
        const task = makeGrillingTask('task-grill-goalfile');
        // A working directory is required for the auto-folder context to resolve.
        task.payload = {
            ...(task.payload as any),
            workspaceId: 'ws-id',
            workingDirectory: '/repo/work',
        } as any;

        await executor.execute(task, 'Grill me on this idea');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        const systemContent = call.systemMessage?.content ?? '';
        const userPrompt = call.prompt ?? '';

        // The goal-file directive must live in the user message, pointing at the
        // repo's notes/Plans root with a *.goal.md filename so the Notes/scratchpad
        // UI can open and edit it — and must NOT write into the repo working tree.
        expect(userPrompt).toContain('repos/ws-id/notes/Plans');
        expect(userPrompt).toContain('.goal.md');
        expect(userPrompt).toContain('repository working tree');
        // The goal-file directive must never leak into the system message.
        // (READ_ONLY_SYSTEM_MESSAGE legitimately mentions .goal.md, so assert on
        // phrasing unique to the injected directive instead.)
        expect(systemContent).not.toContain('repository working tree');
        // The generic auto-folder block (which advertises .plan.md) must be
        // suppressed during grilling so the model gets no contradictory target.
        expect(systemContent).not.toContain('.plan.md');
        expect(systemContent).not.toContain('Save location');
    });
});

// ============================================================================
// Auto-folder suppression for artifact-bound chats
// ============================================================================

describe('ChatExecutor plan save-location block', () => {
    let store: ReturnType<typeof createMockProcessStore>;

    beforeEach(() => {
        store = createMockProcessStore();
        sdkMocks.resetAll();
        sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
        sdkMocks.mockSendMessage.mockResolvedValue({
            success: true,
            response: 'AI answer',
            sessionId: 'sess-autofolder',
        });
    });

    function makeAskTask(id: string, context?: Record<string, unknown>): QueuedTask {
        return {
            id,
            type: 'chat',
            priority: 'normal',
            status: 'running',
            createdAt: Date.now(),
            payload: {
                kind: 'chat',
                mode: 'ask',
                prompt: 'Explain this',
                workspaceId: 'ws-id',
                workingDirectory: '/repo/work',
                ...(context ? { context } : {}),
            } as any,
            config: {},
            displayName: 'Explain this',
        };
    }

    it('is omitted for a PR chat', async () => {
        const executor = new ChatExecutor(store, makeOptions(store));
        const task = makeAskTask('task-pr-chat', {
            pullRequestChat: { prId: '42', prNumber: 42, prTitle: 'Fix the thing', repoId: 'ws-id' },
        });

        await executor.execute(task, 'Explain this');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(call.prompt).not.toContain('Save location');
        expect(call.prompt).not.toContain('.plan.md');
        // …but the read-only rules themselves still apply.
        expect(call.prompt).toContain('<coc-read-only-mode>');
        expect(call.systemMessage?.content ?? '').not.toContain('Save location');
    });

    it('is omitted for a Ralph grilling chat, which owns its own goal-file target', async () => {
        const executor = new ChatExecutor(store, makeOptions(store));
        const task = makeAskTask('task-grilling', { ralph: { phase: 'grilling' } });

        await executor.execute(task, 'Explain this');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(call.prompt).not.toContain('.plan.md');
        expect(call.prompt).toContain('.goal.md');
        expect(call.prompt).toContain('<coc-read-only-mode>');
    });

    it('nests the destination inside the read-only section of the user turn', async () => {
        const executor = new ChatExecutor(store, makeOptions(store));
        const task = makeAskTask('task-plain-ask');

        await executor.execute(task, 'Explain this');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        const prompt: string = call.prompt;
        expect(prompt).toContain('Save location');
        expect(prompt).toContain('.plan.md');
        expect(prompt).toContain('If the user asks you to save a plan:');

        // Order: <coc-chat-mode> … <coc-read-only-mode> … guidance … both closes.
        const modeOpen = prompt.indexOf('<coc-chat-mode>');
        const readOnlyOpen = prompt.indexOf('<coc-read-only-mode>');
        const guidance = prompt.indexOf('If the user asks you to save a plan:');
        const readOnlyClose = prompt.indexOf('</coc-read-only-mode>');
        const modeClose = prompt.indexOf('</coc-chat-mode>');
        expect(modeOpen).toBeGreaterThanOrEqual(0);
        expect(readOnlyOpen).toBeGreaterThan(modeOpen);
        expect(guidance).toBeGreaterThan(readOnlyOpen);
        expect(readOnlyClose).toBeGreaterThan(guidance);
        expect(modeClose).toBeGreaterThan(readOnlyClose);

        // And never in the (cached, mode-invariant) system prefix.
        expect(sdkMocks.mockSendMessage.mock.calls[0][0].systemMessage?.content ?? '')
            .not.toContain('Save location');
    });
});

// ============================================================================
// Skill injection tests (context.skills)
// ============================================================================

describe('ChatBaseExecutor selected skills', () => {
    let store: ReturnType<typeof createMockProcessStore>;

    beforeEach(() => {
        store = createMockProcessStore();
        sdkMocks.resetAll();
        sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
        sdkMocks.mockSendMessage.mockResolvedValue({
            success: true,
            response: 'AI answer',
            sessionId: 'sess-1',
            toolCalls: [],
        });
    });

    it('prepends a selected-skills directive without inlining skill bodies', async () => {
        const executor = new ChatExecutor(store, makeOptions(store));
        const task: QueuedTask = {
            id: 'task-skill',
            type: 'chat',
            priority: 'normal',
            status: 'running',
            createdAt: Date.now(),
            payload: {
                kind: 'chat',
                mode: 'ask',
                prompt: '<commit>abc123</commit>',
                workingDirectory: '/fake/ws',
                context: { skills: ['go-deep'] },
            },
            config: {},
            displayName: 'skill test',
        };

        await executor.execute(task, '<commit>abc123</commit>');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(call.prompt).toContain('<selected_skills>');
        expect(call.prompt).toContain('The user explicitly selected these skills: go-deep.');
        expect(call.prompt).toContain('<commit>abc123</commit>');
        expect(call.prompt.indexOf('<selected_skills>')).toBeLessThan(call.prompt.indexOf('<commit>'));
        expect(call.prompt).not.toContain('<skill name=');
    });

    it('adds resolved SKILL.md paths for selected skills when directories are available', async () => {
        const skillsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-selected-skills-'));
        try {
            fs.mkdirSync(path.join(skillsDir, 'impl'), { recursive: true });
            fs.writeFileSync(path.join(skillsDir, 'impl', 'SKILL.md'), '# Impl skill');
            const executor = new ChatExecutor(store, makeOptions(store, {
                resolveSkillConfig: vi.fn().mockResolvedValue({ skillDirectories: [skillsDir], disabledSkills: undefined }),
            }));
            const task: QueuedTask = {
                id: 'task-skill-path',
                type: 'chat',
                priority: 'normal',
                status: 'running',
                createdAt: Date.now(),
                payload: {
                    kind: 'chat',
                    mode: 'ask',
                    prompt: 'Do work',
                    workingDirectory: '/fake/ws',
                    context: { skills: ['impl'] },
                },
                config: {},
                displayName: 'skill path test',
            };

            await executor.execute(task, 'Do work');

            const call = sdkMocks.mockSendMessage.mock.calls[0][0];
            expect(call.prompt).toContain(`- impl: ${path.join(skillsDir, 'impl', 'SKILL.md')}`);
        } finally {
            fs.rmSync(skillsDir, { recursive: true, force: true });
        }
    });

    it('preserves explicit user intent even when a selected skill might not exist locally', async () => {
        const executor = new ChatExecutor(store, makeOptions(store));
        const task: QueuedTask = {
            id: 'task-unknown-skill',
            type: 'chat',
            priority: 'normal',
            status: 'running',
            createdAt: Date.now(),
            payload: {
                kind: 'chat',
                mode: 'ask',
                prompt: 'Hello',
                workingDirectory: '/fake/ws',
                context: { skills: ['unknown-skill'] },
            },
            config: {},
            displayName: 'unknown skill test',
        };

        await executor.execute(task, 'Hello');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(call.prompt).toContain('unknown-skill');
        expect(call.prompt).toContain('<selected_skills>');
        expect(call.prompt).not.toContain('<skill name=');
    });

    it('does not alter prompt when context.skills is undefined', async () => {
        const executor = new ChatExecutor(store, makeOptions(store));
        const task = makeChatTask('ask', 'task-no-skills');

        await executor.execute(task, 'Hello');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(call.prompt).not.toContain('<selected_skills>');
    });

    it('deduplicates multiple selected skills while preserving the directive', async () => {
        const executor = new ChatExecutor(store, makeOptions(store));
        const task: QueuedTask = {
            id: 'task-multi-skill',
            type: 'chat',
            priority: 'normal',
            status: 'running',
            createdAt: Date.now(),
            payload: {
                kind: 'chat',
                mode: 'ask',
                prompt: 'test prompt',
                workingDirectory: '/fake/ws',
                context: { skills: ['skill-a', 'skill-a', 'skill-b'] },
            },
            config: {},
            displayName: 'multi skill test',
        };

        await executor.execute(task, 'test prompt');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(call.prompt).toContain('The user explicitly selected these skills: skill-a, skill-b.');
        expect(call.prompt).not.toContain('<skill name=');
    });

    it('reads top-level skills from pr-classification payloads', async () => {
        const executor = new ClassificationExecutor(store, makeOptions(store));
        const task: QueuedTask = {
            id: 'task-classify-skill',
            type: 'pr-classification',
            priority: 'normal',
            status: 'running',
            createdAt: Date.now(),
            payload: {
                kind: 'pr-classification',
                prompt: 'Classify PR #42',
                workspaceId: 'ws-1',
                repoId: 'repo-1',
                prId: '42',
                headSha: 'deadbeef',
                workingDirectory: '/fake/ws',
                skills: ['classify-diff'],
            },
            config: {},
            displayName: 'classification skill test',
        } as unknown as QueuedTask;

        await executor.execute(task, 'Classify PR #42');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(call.prompt).toContain('<selected_skills>');
        expect(call.prompt).toContain('The user explicitly selected these skills: classify-diff.');
        expect(call.prompt).toContain('Classify PR #42');
        expect(call.prompt.indexOf('<selected_skills>')).toBeLessThan(call.prompt.indexOf('Classify PR #42'));
        expect(call.mode).toBe('interactive');
    });

    it('adds resolved SKILL.md paths for top-level classification skills', async () => {
        const skillsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-classify-skill-'));
        try {
            fs.mkdirSync(path.join(skillsDir, 'classify-diff'), { recursive: true });
            fs.writeFileSync(path.join(skillsDir, 'classify-diff', 'SKILL.md'), '# Classify diff');
            const executor = new ClassificationExecutor(store, makeOptions(store, {
                resolveSkillConfig: vi.fn().mockResolvedValue({ skillDirectories: [skillsDir], disabledSkills: undefined }),
            }));
            const task: QueuedTask = {
                id: 'task-classify-skill-path',
                type: 'pr-classification',
                priority: 'normal',
                status: 'running',
                createdAt: Date.now(),
                payload: {
                    kind: 'pr-classification',
                    prompt: 'Classify commit abc123',
                    workspaceId: 'ws-1',
                    repoId: 'repo-1',
                    prId: '42',
                    headSha: 'deadbeef',
                    workingDirectory: '/fake/ws',
                    skills: ['classify-diff'],
                },
                config: {},
                displayName: 'classification skill path test',
            } as unknown as QueuedTask;

            await executor.execute(task, 'Classify commit abc123');

            const call = sdkMocks.mockSendMessage.mock.calls[0][0];
            expect(call.prompt).toContain(`- classify-diff: ${path.join(skillsDir, 'classify-diff', 'SKILL.md')}`);
        } finally {
            fs.rmSync(skillsDir, { recursive: true, force: true });
        }
    });
});

// ============================================================================
// Work-item LLM tools are removed — regression guard against re-wiring
// ============================================================================

describe('work-item tool wiring (removed)', () => {
    let store: ReturnType<typeof createMockProcessStore>;
    let dataDir: string;


    beforeEach(() => {
        store = createMockProcessStore();
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-tool-wiring-'));
        fs.mkdirSync(path.join(dataDir, 'repos', 'ws-123'), { recursive: true });

        sdkMocks.resetAll();
        sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
        sdkMocks.mockSendMessage.mockResolvedValue({
            success: true,
            response: 'AI answer',
            sessionId: 'sess-1',
            toolCalls: [],
        });
    });

    afterEach(() => {
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    function makeTaskWithWorkspace(mode: 'ask' | 'plan' | 'autopilot', id: string): QueuedTask {
        return {
            id,
            type: 'chat',
            priority: 'normal',
            status: 'running',
            createdAt: Date.now(),
            payload: {
                kind: 'chat',
                mode,
                prompt: 'Hello',
                workspaceId: 'ws-123',
            },
            config: {},
            displayName: 'Hello',
        };
    }

    it('no live initial executor wires the removed work-item tools', async () => {
        for (const { mode, Ctor, id } of [
            { mode: 'ask' as const, Ctor: ChatExecutor, id: 'wi-ask' },
            { mode: 'autopilot' as const, Ctor: AutopilotExecutor, id: 'wi-auto' },
        ]) {
            sdkMocks.resetAll();
            sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
            sdkMocks.mockSendMessage.mockResolvedValue({ success: true, response: 'ok', sessionId: 's1', toolCalls: [] });

            const executor = new Ctor(store, makeOptions(store), dataDir);
            const task = makeTaskWithWorkspace(mode, id);

            await executor.execute(task, 'Hello');

            const call = sdkMocks.mockSendMessage.mock.calls[0][0];
            const toolNames = (call.tools ?? []).map((t: any) => t.name);
            expect(toolNames).not.toContain('get_work_item');
            expect(toolNames).not.toContain('create_update_work_item');
            expect(toolNames).not.toContain('create_work_item');
            expect(toolNames).not.toContain('update_work_item');
            expect(toolNames).not.toContain('create_bug');
        }
    });

    it('all live initial executors include tavily_web_search when explicitly enabled', async () => {
        writeRepoPreferences(dataDir, 'ws-123', { disabledLlmTools: [] });

        for (const { mode, Ctor, id } of [
            { mode: 'ask' as const, Ctor: ChatExecutor, id: 'tavily-ask' },
            { mode: 'autopilot' as const, Ctor: AutopilotExecutor, id: 'tavily-auto' },
        ]) {
            sdkMocks.resetAll();
            sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
            sdkMocks.mockSendMessage.mockResolvedValue({ success: true, response: 'ok', sessionId: 's1', toolCalls: [] });

            const executor = new Ctor(store, makeOptions(store), dataDir);
            const task = makeTaskWithWorkspace(mode, id);

            await executor.execute(task, 'Hello');

            const call = sdkMocks.mockSendMessage.mock.calls[0][0];
            const toolNames = (call.tools ?? []).map((t: any) => t.name);
            expect(toolNames).toContain('tavily_web_search');
            const systemContent = call.systemMessage?.content ?? '';
            expect(systemContent).toContain('tavily_web_search');
        }
    });
});

// ============================================================================
// Legacy plan auto-folder: notes/Plans/ path
// ============================================================================

describe('ChatExecutor legacy plan auto-folder path (notes/Plans)', () => {
    let store: ReturnType<typeof createMockProcessStore>;
    const DATA_DIR = '/tmp/test-coc';

    beforeEach(() => {
        store = createMockProcessStore();
        sdkMocks.resetAll();
        sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
        sdkMocks.mockSendMessage.mockResolvedValue({
            success: true,
            response: 'ok',
            sessionId: 's1',
            toolCalls: [],
        });
        vi.mocked(fs.promises.mkdir).mockClear().mockResolvedValue(undefined);
        vi.mocked(fs.promises.readdir).mockClear().mockResolvedValue([]);
    });

    function makePlanTaskWithWorkdir(id: string): QueuedTask {
        return {
            id,
            type: 'chat',
            priority: 'normal',
            status: 'running',
            createdAt: Date.now(),
            payload: {
                kind: 'chat',
                mode: 'plan',
                prompt: 'Plan something',
                workingDirectory: '/fake/repo',
                workspaceId: 'ws-plan-test',
            },
            config: {},
            displayName: 'Plan something',
        };
    }

    it('system message contains notes/Plans path for legacy plan mode', async () => {
        const executor = new ChatExecutor(store, makeOptions(store), DATA_DIR);
        const task = makePlanTaskWithWorkdir('plan-path-test');

        await executor.execute(task, 'Plan something');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        const prompt: string = call.prompt;
        expect(prompt).toContain('notes');
        expect(prompt).toContain('Plans');
        expect(prompt).not.toContain('/tasks/');
    });

    it('creates notes/Plans directory via mkdir during legacy plan mode', async () => {
        const executor = new ChatExecutor(store, makeOptions(store), DATA_DIR);
        const task = makePlanTaskWithWorkdir('plan-mkdir-test');

        await executor.execute(task, 'Plan something');

        const expectedPath = path.join(DATA_DIR, 'repos', 'ws-plan-test', 'notes', 'Plans');
        expect(vi.mocked(fs.promises.mkdir)).toHaveBeenCalledWith(
            expectedPath,
            { recursive: true },
        );
    });

    it('ChatExecutor also uses notes/Plans for ask mode', async () => {
        const executor = new ChatExecutor(store, makeOptions(store), DATA_DIR);
        const task: QueuedTask = {
            id: 'chat-tasks-root',
            type: 'chat',
            priority: 'normal',
            status: 'running',
            createdAt: Date.now(),
            payload: {
                kind: 'chat',
                mode: 'ask',
                prompt: 'Hello',
                workingDirectory: '/fake/repo',
                workspaceId: 'ws-chat-test',
            },
            config: {},
            displayName: 'Hello',
        };

        await executor.execute(task, 'Hello');

        // mkdir SHOULD be called — ask mode targets notes/Plans
        const expectedPath = path.join(DATA_DIR, 'repos', 'ws-chat-test', 'notes', 'Plans');
        expect(vi.mocked(fs.promises.mkdir)).toHaveBeenCalledWith(
            expectedPath,
            { recursive: true },
        );
        // notes/Plans path should appear in the ask-mode user directive
        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        const prompt: string = call.prompt;
        expect(prompt).toContain('notes');
        expect(prompt).toContain('Plans');
    });
});

// ============================================================================
// Copilot long-context tier
// ============================================================================

describe('ChatBaseExecutor contextTier', () => {
    let store: ReturnType<typeof createMockProcessStore>;

    function makeCatalogModel(id: string, billing?: unknown): ModelInfo {
        return {
            id,
            name: id,
            capabilities: {
                supports: { vision: false, reasoningEffort: false },
                limits: { max_context_window_tokens: 128_000 },
            },
            ...(billing !== undefined ? { billing: billing as ModelInfo['billing'] } : {}),
        };
    }

    const longContextModel = makeCatalogModel('gpt-5-long-ctx', { tokenPrices: { longContext: { contextMax: 1_000_000 } } });
    const standardModel = makeCatalogModel('gpt-5-standard', { multiplier: 1 });

    beforeEach(async () => {
        store = createMockProcessStore();
        sdkMocks.resetAll();
        sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
        sdkMocks.mockSendMessage.mockResolvedValue({
            success: true,
            response: 'AI answer',
            sessionId: 'sess-1',
            toolCalls: [],
        });
        await modelMetadataStore.initialize({ listModels: async () => [longContextModel, standardModel] });
    });

    afterEach(async () => {
        // Clear the singleton cache so other suites are unaffected.
        await modelMetadataStore.initialize({ listModels: async () => [] });
    });

    function makeExecutorForProvider(provider: 'copilot' | 'codex' | 'claude') {
        return new ChatExecutor(store, makeOptions(store, {
            provider,
            resolveAiServiceForProvider: vi.fn().mockReturnValue(sdkMocks.service as any),
        }));
    }

    it('passes contextTier "long_context" for a Copilot model with long-context metadata', async () => {
        const executor = makeExecutorForProvider('copilot');
        const task = makeChatTask('ask', 'task-ctx-long');
        task.config = { model: 'gpt-5-long-ctx' } as any;

        await executor.execute(task, 'Hello');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(call.contextTier).toBe('long_context');
    });

    it('omits contextTier for a Copilot model without long-context metadata', async () => {
        const executor = makeExecutorForProvider('copilot');
        const task = makeChatTask('ask', 'task-ctx-standard');
        task.config = { model: 'gpt-5-standard' } as any;

        await executor.execute(task, 'Hello');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(call).not.toHaveProperty('contextTier');
    });

    it('omits contextTier for Codex even when the catalog model has long-context metadata', async () => {
        sdkMocks.mockListModels.mockResolvedValue([longContextModel]);
        const executor = makeExecutorForProvider('codex');
        const task = makeChatTask('ask', 'task-ctx-codex');
        task.config = { model: 'gpt-5-long-ctx' } as any;
        task.payload = { ...(task.payload as any), provider: 'codex' } as any;

        await executor.execute(task, 'Hello');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(call).not.toHaveProperty('contextTier');
    });

    it('omits contextTier for Claude even when the catalog model has long-context metadata', async () => {
        const claudeLongContext = makeCatalogModel('claude-sonnet-4.6', { tokenPrices: { longContext: { contextMax: 1_000_000 } } });
        sdkMocks.mockListModels.mockResolvedValue([claudeLongContext]);
        const executor = makeExecutorForProvider('claude');
        const task = makeChatTask('ask', 'task-ctx-claude');
        task.config = { model: 'claude-sonnet-4.6' } as any;
        task.payload = { ...(task.payload as any), provider: 'claude' } as any;

        await executor.execute(task, 'Hello');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(call).not.toHaveProperty('contextTier');
    });
});

// ============================================================================
// AC-04 — MCP per-tool allow-list enforcement on the new-chat execute() path
// ============================================================================

describe('ChatExecutor MCP allow-list enforcement', () => {
    let store: ReturnType<typeof createMockProcessStore>;
    let tmpHome: string;
    let tmpWorkspace: string;
    let tmpData: string;

    beforeEach(() => {
        store = createMockProcessStore();
        sdkMocks.resetAll();
        sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
        sdkMocks.mockSendMessage.mockResolvedValue({ success: true, response: 'AI answer', sessionId: 'sess-1', toolCalls: [] });

        tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-chat-mcp-home-'));
        tmpWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-chat-mcp-ws-'));
        tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-chat-mcp-data-'));
        setHomeDirectoryOverride(tmpHome);
        clearMcpConfigCache();
        fs.mkdirSync(path.join(tmpHome, '.copilot'), { recursive: true });
        fs.writeFileSync(
            path.join(tmpHome, '.copilot', 'mcp-config.json'),
            JSON.stringify({ mcpServers: { srv: { command: 'srv-bin' } } }),
        );
    });

    afterEach(() => {
        setHomeDirectoryOverride(null);
        clearMcpConfigCache();
        fs.rmSync(tmpHome, { recursive: true, force: true });
        fs.rmSync(tmpWorkspace, { recursive: true, force: true });
        fs.rmSync(tmpData, { recursive: true, force: true });
    });

    it('sends mcpServers with the disabled tool absent and loadDefaultMcpConfig=false', async () => {
        await store.registerWorkspace({ id: 'ws-mcp', name: 'ws', rootPath: tmpWorkspace, enabledMcpServers: null } as any);
        writeRepoPreferences(tmpData, 'ws-mcp', { enabledMcpTools: { srv: ['kept_tool'] } });

        const executor = new ChatExecutor(store, makeOptions(store), tmpData);
        const task = makeChatTask('ask', 'task-mcp-allow');
        task.payload = { ...(task.payload as any), workspaceId: 'ws-mcp', workingDirectory: tmpWorkspace } as any;

        await executor.execute(task, 'Hello');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0] as any;
        expect(call.loadDefaultMcpConfig).toBe(false);
        expect(call.mcpServers.srv.tools).toEqual(['kept_tool']);
        expect(call.mcpServers.srv.tools).not.toContain('dropped_tool');
    });

    it('does not set mcpServers when the chat has no workspace context', async () => {
        const executor = new ChatExecutor(store, makeOptions(store), tmpData);
        // makeChatTask payload has no workspaceId/workingDirectory → no rootPath.
        await executor.execute(makeChatTask('ask', 'task-mcp-no-ws'), 'Hello');

        const call = sdkMocks.mockSendMessage.mock.calls[0][0] as any;
        expect(call).not.toHaveProperty('mcpServers');
        expect(call).not.toHaveProperty('loadDefaultMcpConfig');
    });
});


// ============================================================================
// Turn performance recording — first turns (AC-01/AC-02)
// ============================================================================

describe('turn performance recording (first turn)', () => {
    let store: ReturnType<typeof createMockProcessStore>;

    beforeEach(() => {
        store = createMockProcessStore();
        sdkMocks.resetAll();
        sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
    });

    function makeRecorder() {
        return { record: vi.fn(() => true) };
    }

    it('records one completed event with turnIndex 0 and TTFT stamped from the first chunk', async () => {
        sdkMocks.mockSendMessage.mockImplementation(async (opts: any) => {
            opts.onStreamingChunk('first');
            opts.onStreamingChunk('second');
            return {
                success: true,
                response: 'answer',
                sessionId: 's1',
                toolCalls: [],
                effectiveModel: 'gpt-5.6',
                tokenUsage: {
                    inputTokens: 100, outputTokens: 40, cacheReadTokens: 0,
                    cacheWriteTokens: 0, totalTokens: 140, turnCount: 1,
                },
            };
        });

        const recorder = makeRecorder();
        const executor = new ChatExecutor(store, makeOptions(store, {
            getTurnPerformanceStore: () => recorder,
        }));
        const task = makeChatTask('ask', 'task-perf-1');
        (task.payload as any).workspaceId = 'ws-perf';
        // Simulate the process the lifecycle runner registers before execute:
        // only the user turn exists, so this response is ordinal 0.
        await store.addProcess({
            id: 'queue_task-perf-1',
            type: 'chat',
            status: 'running',
            startTime: new Date(),
            promptPreview: 'Hello',
            conversationTurns: [
                { role: 'user', content: 'Hello', timestamp: new Date(), turnIndex: 0, timeline: [] },
            ],
        } as any);

        await executor.execute(task, 'Hello');

        expect(recorder.record).toHaveBeenCalledTimes(1);
        const event = recorder.record.mock.calls[0][0];
        expect(event).toMatchObject({
            id: 'queue_task-perf-1:0',
            processId: 'queue_task-perf-1',
            turnIndex: 0,
            workspaceId: 'ws-perf',
            provider: 'copilot',
            model: 'gpt-5.6',
            mode: 'ask',
            kind: 'chat',
            status: 'completed',
            inputTokens: 100,
            outputTokens: 40,
            totalTokens: 140,
        });
        expect(event.firstOutputAt).not.toBeNull();
        expect(event.ttftMs).toBeGreaterThanOrEqual(0);
        // task.createdAt is the enqueue timestamp, so queue wait is recorded.
        expect(event.enqueuedAt).not.toBeNull();
        expect(event.queueWaitMs).toBeGreaterThanOrEqual(0);
    });

    it('counts historical assistant turns so a cold resume is not ordinal 0', async () => {
        sdkMocks.mockSendMessage.mockResolvedValue({ success: true, response: 'ok', sessionId: 's1' });
        const recorder = makeRecorder();
        const executor = new ChatExecutor(store, makeOptions(store, {
            getTurnPerformanceStore: () => recorder,
        }));
        const task = makeChatTask('ask', 'task-perf-resume');
        await store.addProcess({
            id: 'queue_task-perf-resume',
            type: 'chat',
            status: 'running',
            startTime: new Date(),
            promptPreview: 'Hello',
            conversationTurns: [
                { role: 'user', content: 'old q', timestamp: new Date(), turnIndex: 0, timeline: [], historical: true },
                { role: 'assistant', content: 'old a', timestamp: new Date(), turnIndex: 1, timeline: [], historical: true },
                { role: 'user', content: 'Hello', timestamp: new Date(), turnIndex: 2, timeline: [] },
            ],
        } as any);

        await executor.execute(task, 'Hello');

        expect(recorder.record).toHaveBeenCalledTimes(1);
        expect(recorder.record.mock.calls[0][0]).toMatchObject({
            id: 'queue_task-perf-resume:1',
            turnIndex: 1,
        });
    });

    it('records an errored event with null TTFT when sendMessage throws before streaming', async () => {
        sdkMocks.mockSendMessage.mockRejectedValue(new Error('Network error'));
        const recorder = makeRecorder();
        const executor = new ChatExecutor(store, makeOptions(store, {
            getTurnPerformanceStore: () => recorder,
        }));

        await expect(executor.execute(makeChatTask('ask', 'task-perf-err'), 'Hello')).rejects.toThrow('Network error');

        expect(recorder.record).toHaveBeenCalledTimes(1);
        const event = recorder.record.mock.calls[0][0];
        expect(event).toMatchObject({
            processId: 'queue_task-perf-err',
            turnIndex: 0,
            status: 'errored',
        });
        expect(event.firstOutputAt).toBeNull();
        expect(event.ttftMs).toBeNull();
        expect(event.outputTokens).toBeNull();
    });

    it('never fails the turn when the recorder throws', async () => {
        sdkMocks.mockSendMessage.mockResolvedValue({ success: true, response: 'ok', sessionId: 's1' });
        const recorder = { record: vi.fn(() => { throw new Error('disk full'); }) };
        const executor = new ChatExecutor(store, makeOptions(store, {
            getTurnPerformanceStore: () => recorder as any,
        }));

        const result = await executor.execute(makeChatTask('ask', 'task-perf-boom'), 'Hello');

        expect(recorder.record).toHaveBeenCalledTimes(1);
        expect(result.response).toBe('ok');
    });
});

// ============================================================================
// Background-task replay snapshot lifecycle
//
// Regression: the snapshot fed to the SSE replay must not outlive the turn.
// A turn killed by the drain cap aborts without a settle emission, so the
// `finally` teardown is the only guarantee that the indicator ever goes away.
// ============================================================================

describe('background-task snapshot teardown', () => {
    let store: ReturnType<typeof createMockProcessStore>;

    const activeTasks = {
        backgroundAgents: [],
        backgroundShells: [{ id: 's1', type: 'shell', description: 'npm run test' }],
        backgroundTotalActive: 1,
        backgroundWaitingForDrain: true,
    };

    beforeEach(() => {
        store = createMockProcessStore();
        sdkMocks.resetAll();
        sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
        backgroundTasksRegistry.dispose();
    });

    it('records while the turn runs and clears it when the turn completes', async () => {
        let seenDuringTurn: unknown;
        sdkMocks.mockSendMessage.mockImplementation(async (opts: any) => {
            opts.onBackgroundTasksChanged?.(activeTasks);
            seenDuringTurn = backgroundTasksRegistry.get(toQueueProcessId('task-bg-ok'));
            return { success: true, response: 'AI answer', sessionId: 'sess-1', toolCalls: [] };
        });

        const executor = new ChatExecutor(store, makeOptions(store));
        await executor.execute(makeChatTask('ask', 'task-bg-ok'), 'Hello');

        expect(seenDuringTurn).toEqual(activeTasks);
        expect(backgroundTasksRegistry.get(toQueueProcessId('task-bg-ok'))).toBeUndefined();
    });

    it('clears the snapshot when the turn throws', async () => {
        sdkMocks.mockSendMessage.mockImplementation(async (opts: any) => {
            opts.onBackgroundTasksChanged?.(activeTasks);
            throw new Error('turn exploded');
        });

        const executor = new ChatExecutor(store, makeOptions(store));
        await expect(executor.execute(makeChatTask('ask', 'task-bg-throw'), 'Hello')).rejects.toThrow();

        expect(backgroundTasksRegistry.get(toQueueProcessId('task-bg-throw'))).toBeUndefined();
    });
});
