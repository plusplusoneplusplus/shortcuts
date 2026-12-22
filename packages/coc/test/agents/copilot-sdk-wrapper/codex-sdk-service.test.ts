/**
 * Tests for CodexSDKService.
 *
 * Tests inject explicit availability state so unavailable-path coverage remains
 * deterministic even when the optional `@openai/codex-sdk` peer is installed.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { CodexSDKService, registerCodexSDKService } from '../../../src/agents';
import {
    sdkServiceRegistry,
    CODEX_PROVIDER,
    RewindUnsupportedError,
    isRewindUnsupportedError,
} from '../../../src/agents';
import { codexCatalogModels } from '@plusplusoneplusplus/coc-native';

/** One `codex debug models` entry as the service lists it (native mapping). */
function catalogModel(model: Record<string, unknown>): Record<string, unknown> | undefined {
    return codexCatalogModels(JSON.stringify({ models: [model] })).find(entry => entry.id === model.slug);
}

// ---------------------------------------------------------------------------
// Helper: build a minimal mock @openai/codex-sdk module
// ---------------------------------------------------------------------------

function makeCodexSdkMock(overrides?: {
    runResult?: { text: string };
    runError?: Error;
    abortOnRun?: boolean;
    streamedEvents?: Array<Record<string, unknown>>;
}) {
    const threads = new Map<string, { id: string; runCalls: string[] }>();
    let threadCounter = 0;

    function makeThread(id: string) {
        const record = { id, runCalls: [] as string[] };
        threads.set(id, record);
        return {
            id,
            run: vi.fn(async (prompt: string) => {
                record.runCalls.push(prompt);
                if (overrides?.runError) throw overrides.runError;
                const text = overrides?.runResult?.text ?? `response to: ${prompt}`;
                return { finalResponse: text };
            }),
            runStreamed: vi.fn(async (prompt: string) => {
                record.runCalls.push(prompt);
                if (overrides?.runError) throw overrides.runError;
                const text = overrides?.runResult?.text ?? `response to: ${prompt}`;
                async function* events() {
                    yield { type: 'thread.started' as const, thread_id: id };
                    if (overrides?.streamedEvents) {
                        for (const event of overrides.streamedEvents) {
                            yield event;
                        }
                    }
                    yield {
                        type: 'item.completed' as const,
                        item: { id: 'item-1', type: 'agent_message', text },
                    };
                    yield {
                        type: 'turn.completed' as const,
                        usage: {
                            input_tokens: 1,
                            cached_input_tokens: 0,
                            output_tokens: 1,
                            reasoning_output_tokens: 0,
                        },
                    };
                }
                return { events: events() };
            }),
        };
    }

    return {
        startThread: vi.fn(() => makeThread(`thread-${++threadCounter}`)),
        resumeThread: vi.fn((id: string) => {
            // Return existing or create new for resumed id
            if (!threads.has(id)) {
                return makeThread(id);
            }
            const existing = threads.get(id)!;
            return {
                id: existing.id,
                run: vi.fn(async (prompt: string) => {
                    existing.runCalls.push(prompt);
                    const text = `resumed: ${prompt}`;
                    return { finalResponse: text };
                }),
                runStreamed: vi.fn(async (prompt: string) => {
                    existing.runCalls.push(prompt);
                    const text = `resumed: ${prompt}`;
                    async function* events() {
                        yield { type: 'thread.started' as const, thread_id: existing.id };
                        yield {
                            type: 'item.completed' as const,
                            item: { id: 'item-1', type: 'agent_message', text },
                        };
                    }
                    return { events: events() };
                }),
            };
        }),
        _threads: threads,
    };
}

function forceCodexUnavailable(svc: CodexSDKService): void {
    // @ts-expect-error — accessing private field in test
    svc['sdk'] = null;
    // @ts-expect-error — bypass real optional dependency resolution in test
    svc['availabilityCache'] = {
        available: false,
        error:
            'Codex SDK not installed (~280 MB). To enable Codex, run:\n' +
            '  npm install @openai/codex-sdk --no-save  # run from the repo root\n' +
            'Then restart CoC.',
    };
}

// ---------------------------------------------------------------------------
// Unit tests — SDK not installed (default)
// ---------------------------------------------------------------------------

describe('CodexSDKService — SDK not available', () => {
    let svc: CodexSDKService;

    beforeEach(() => {
        svc = new CodexSDKService();
        forceCodexUnavailable(svc);
    });

    afterEach(() => {
        svc.dispose();
    });

    it('isAvailable returns false when @openai/codex-sdk is not installed', async () => {
        const result = await svc.isAvailable();
        expect(result.available).toBe(false);
        expect(result.error).toContain('Codex SDK not installed');
        expect(result.error).toContain('npm install');
        expect(result.error).toContain('Then restart CoC');
    });

    it('isAvailable caches the result on subsequent calls', async () => {
        const first = await svc.isAvailable();
        const second = await svc.isAvailable();
        expect(first).toBe(second);
    });

    it('clearAvailabilityCache resets the cache', async () => {
        await svc.isAvailable();
        svc.clearAvailabilityCache();
        // @ts-expect-error — private cache check for deterministic reset coverage
        expect(svc['availabilityCache']).toBeNull();
        // @ts-expect-error — private SDK cache check for deterministic reset coverage
        expect(svc['sdk']).toBeNull();
    });

    it('sendMessage returns failure when SDK is not available', async () => {
        const result = await svc.sendMessage({ prompt: 'hello' });
        expect(result.success).toBe(false);
        expect(result.error).toBeTruthy();
    });

    it('listModels throws when SDK is not available', async () => {
        await expect(svc.listModels()).rejects.toThrow('Codex SDK');
    });

    it('transform returns a failure result when SDK is not available', async () => {
        const result = await svc.transform('prompt');
        expect(result.success).toBe(false);
        expect(result.error).toContain('Codex SDK');
    });

    it('forkSession throws when SDK is not available', async () => {
        await expect(svc.forkSession('s1')).rejects.toThrow('Codex SDK');
    });

    it('rewindSession throws the typed RewindUnsupportedError (AC-02)', async () => {
        await expect(svc.rewindSession('s1', 'evt-1')).rejects.toBeInstanceOf(RewindUnsupportedError);
        const err = await svc.rewindSession('s1', 'evt-1').catch((e) => e);
        expect(isRewindUnsupportedError(err)).toBe(true);
        expect(err.code).toBe('REWIND_UNSUPPORTED');
        expect(err.provider).toBe(CODEX_PROVIDER);
    });

    it('abortSession returns false for unknown session', async () => {
        expect(await svc.abortSession('nonexistent')).toBe(false);
    });

    it('softAbortSession returns false for unknown session', async () => {
        expect(await svc.softAbortSession('nonexistent')).toBe(false);
    });

    it('steerSession always returns false', async () => {
        expect(await svc.steerSession('s1', 'steer')).toBe(false);
    });

    it('hasActiveSession returns false when no sessions are tracked', () => {
        expect(svc.hasActiveSession('s1')).toBe(false);
    });

    it('getActiveSessionCount returns 0 when idle', () => {
        expect(svc.getActiveSessionCount()).toBe(0);
    });

    it('cleanup resolves without error', async () => {
        await expect(svc.cleanup()).resolves.toBeUndefined();
    });

    it('dispose makes subsequent isAvailable return disposed error', async () => {
        svc.dispose();
        const result = await svc.isAvailable();
        expect(result.available).toBe(false);
        expect(result.error).toContain('disposed');
    });

    it('sendMessage after dispose returns disposed error', async () => {
        svc.dispose();
        const result = await svc.sendMessage({ prompt: 'test' });
        expect(result.success).toBe(false);
        expect(result.error).toContain('disposed');
    });
});

// ---------------------------------------------------------------------------
// Unit tests — SDK mocked as available
// ---------------------------------------------------------------------------

describe('CodexSDKService — SDK mocked', () => {
    let svc: CodexSDKService;

    beforeEach(async () => {
        svc = new CodexSDKService();
        // Inject the mock SDK directly to bypass the dynamic import
        const codexMock = makeCodexSdkMock();
        // @ts-expect-error — accessing private field in test
        svc['sdk'] = codexMock;
        // @ts-expect-error — bypass availability check
        svc['availabilityCache'] = { available: true };
    });

    afterEach(() => {
        svc.dispose();
    });

    it('listModels returns a non-empty list', async () => {
        const catalogModels = [
            {
                id: 'gpt-5.5',
                name: 'GPT-5.5',
                capabilities: {
                    supports: {
                        vision: false,
                        reasoningEffort: true,
                        reasoning_effort: ['low', 'medium', 'high', 'xhigh'],
                    },
                    limits: { max_context_window_tokens: 0 },
                },
                supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
                defaultReasoningEffort: 'medium',
            },
        ];
        // @ts-expect-error — private method override for deterministic test
        svc['loadModelCatalog'] = vi.fn().mockResolvedValue(catalogModels);

        const models = await svc.listModels();
        expect(models).toEqual(catalogModels);
    });

    it('maps only listable Codex catalog models', () => {
        const mapCatalogModel = catalogModel;

        expect(mapCatalogModel({
            slug: 'gpt-5.5',
            display_name: 'GPT-5.5',
            visibility: 'list',
            default_reasoning_level: 'medium',
            supported_reasoning_levels: [
                { effort: 'low' },
                { effort: 'medium' },
                { effort: 'high' },
                { effort: 'xhigh' },
            ],
        })).toMatchObject({
            id: 'gpt-5.5',
            name: 'GPT-5.5',
            supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
            defaultReasoningEffort: 'medium',
            capabilities: {
                supports: {
                    reasoningEffort: true,
                    reasoning_effort: ['low', 'medium', 'high', 'xhigh'],
                },
            },
        });
        expect(mapCatalogModel({ slug: 'codex-auto-review', visibility: 'hide' })).toBeUndefined();
    });

    // Regression: the reasoning-level allowlist is a hardcoded low→high ordering,
    // so a level the Codex SDK adds (`max`/`ultra`/`persistent`, new in 0.153.x)
    // silently disappears from the model's options unless the list is extended.
    it('keeps every reasoning level @openai/codex-sdk can report, in low→high order', () => {
        const mapCatalogModel = catalogModel;

        // Deliberately shuffled — the mapper must sort, not preserve input order.
        expect(mapCatalogModel({
            slug: 'gpt-5.6',
            display_name: 'GPT-5.6',
            visibility: 'list',
            default_reasoning_level: 'persistent',
            supported_reasoning_levels: [
                { effort: 'ultra' },
                { effort: 'low' },
                { effort: 'persistent' },
                { effort: 'xhigh' },
                { effort: 'minimal' },
                { effort: 'max' },
                { effort: 'high' },
                { effort: 'medium' },
            ],
        })).toMatchObject({
            id: 'gpt-5.6',
            supportedReasoningEfforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
            defaultReasoningEffort: 'persistent',
        });
    });

    it('drops reasoning levels it does not recognise', () => {
        const mapCatalogModel = catalogModel;

        expect(mapCatalogModel({
            slug: 'gpt-5.6',
            visibility: 'list',
            default_reasoning_level: 'brand-new-level',
            supported_reasoning_levels: [{ effort: 'high' }, { effort: 'brand-new-level' }, { effort: '' }],
        })).toMatchObject({
            supportedReasoningEfforts: ['high'],
        });
        // An unrecognised default is not advertised either.
        expect(mapCatalogModel({
            slug: 'gpt-5.6',
            visibility: 'list',
            default_reasoning_level: 'brand-new-level',
            supported_reasoning_levels: [{ effort: 'high' }],
        })).not.toHaveProperty('defaultReasoningEffort');
    });

    it('sendMessage creates a new thread and returns response', async () => {
        const result = await svc.sendMessage({ prompt: 'write a sort function' });
        expect(result.success).toBe(true);
        expect(result.response).toContain('write a sort function');
        expect(result.sessionId).toBeTruthy();
    });

    it('sendMessage returns thread.id as sessionId (not a synthetic id)', async () => {
        const result = await svc.sendMessage({ prompt: 'test' });
        // thread IDs from the mock are of the form "thread-N"
        expect(result.sessionId).toMatch(/^thread-\d+$/);
    });

    it('sendMessage with explicit sessionId resumes the thread and returns that threadId', async () => {
        // First call to get a thread ID
        const first = await svc.sendMessage({ prompt: 'first' });
        const threadId = first.sessionId!;
        // Follow-up: pass the thread ID back
        const result = await svc.sendMessage({ prompt: 'follow-up', sessionId: threadId });
        expect(result.success).toBe(true);
        // resumeThread is called → mock returns 'resumed: <prompt>'
        expect(result.response).toContain('resumed: follow-up');
        expect(result.sessionId).toBe(threadId);
    });

    it('sendMessage calls onSessionCreated with the thread ID', async () => {
        const createdIds: string[] = [];
        await svc.sendMessage({
            prompt: 'test session notification',
            onSessionCreated: (id) => { createdIds.push(id); },
        });
        expect(createdIds).toHaveLength(1);
        expect(createdIds[0]).toMatch(/^thread-\d+$/);
    });

    it('sendMessage calls onSessionCreated before streaming chunks arrive', async () => {
        const order: string[] = [];
        await svc.sendMessage({
            prompt: 'order test',
            onSessionCreated: () => { order.push('created'); },
            onStreamingChunk: (chunk) => { if (chunk) order.push(`chunk:${chunk}`); },
        });
        // onSessionCreated must fire before any chunk
        expect(order[0]).toBe('created');
    });

    it('sendMessage calls onStreamingChunk for each chunk', async () => {
        const chunks: string[] = [];
        await svc.sendMessage({
            prompt: 'stream test',
            onStreamingChunk: (chunk) => { chunks.push(chunk); },
        });
        // At least one non-empty chunk plus the final empty chunk
        expect(chunks.length).toBeGreaterThan(0);
    });

    it('sendMessage emits a final empty chunk to signal completion', async () => {
        const chunks: string[] = [];
        await svc.sendMessage({
            prompt: 'done flag test',
            onStreamingChunk: (chunk) => { chunks.push(chunk); },
        });
        // Last chunk should be empty string (end-of-stream sentinel)
        expect(chunks[chunks.length - 1]).toBe('');
    });

    it('sendMessage maps Codex command_execution items to tool events and captured toolCalls', async () => {
        const codexMock = makeCodexSdkMock({
            streamedEvents: [
                {
                    type: 'item.started',
                    item: {
                        id: 'cmd-1',
                        type: 'command_execution',
                        command: 'git status --short',
                        aggregated_output: '',
                        status: 'in_progress',
                    },
                },
                {
                    type: 'item.completed',
                    item: {
                        id: 'cmd-1',
                        type: 'command_execution',
                        command: 'git status --short',
                        aggregated_output: ' M file.ts\n',
                        status: 'completed',
                        exit_code: 0,
                    },
                },
            ],
        });
        // @ts-expect-error — private
        svc['sdk'] = codexMock;
        const toolEvents: any[] = [];

        const result = await svc.sendMessage({
            prompt: 'inspect',
            onToolEvent: event => toolEvents.push(event),
        }) as any;

        expect(toolEvents).toEqual([
            {
                type: 'tool-start',
                toolCallId: 'cmd-1',
                toolName: 'shell',
                parameters: { command: 'git status --short' },
            },
            {
                type: 'tool-complete',
                toolCallId: 'cmd-1',
                toolName: 'shell',
                parameters: { command: 'git status --short' },
                result: ' M file.ts\n',
            },
        ]);
        expect(result.toolCalls).toMatchObject([
            {
                id: 'cmd-1',
                name: 'shell',
                status: 'completed',
                args: { command: 'git status --short' },
                result: ' M file.ts\n',
            },
        ]);
    });

    it('sendMessage maps Codex MCP tool failures to failed tool events', async () => {
        const codexMock = makeCodexSdkMock({
            streamedEvents: [
                {
                    type: 'item.completed',
                    item: {
                        id: 'mcp-1',
                        type: 'mcp_tool_call',
                        server: 'github',
                        tool: 'fetch_pr',
                        arguments: { pr_number: 123 },
                        error: { message: 'not found' },
                        status: 'failed',
                    },
                },
            ],
        });
        // @ts-expect-error — private
        svc['sdk'] = codexMock;
        const toolEvents: any[] = [];

        const result = await svc.sendMessage({
            prompt: 'inspect',
            onToolEvent: event => toolEvents.push(event),
        }) as any;

        expect(toolEvents).toEqual([
            {
                type: 'tool-start',
                toolCallId: 'mcp-1',
                toolName: 'fetch_pr',
                parameters: { server: 'github', arguments: { pr_number: 123 } },
            },
            {
                type: 'tool-failed',
                toolCallId: 'mcp-1',
                toolName: 'fetch_pr',
                error: 'not found',
            },
        ]);
        expect(result.toolCalls[0]).toMatchObject({
            id: 'mcp-1',
            name: 'fetch_pr',
            status: 'failed',
            args: { server: 'github', arguments: { pr_number: 123 } },
            error: 'not found',
        });
    });

    it('sendMessage returns early when AbortSignal is already aborted', async () => {
        const ctrl = new AbortController();
        ctrl.abort();
        const result = await svc.sendMessage({ prompt: 'aborted', signal: ctrl.signal });
        expect(result.success).toBe(false);
        expect(result.error).toContain('aborted');
    });

    it('transform returns a structured success result with the response text', async () => {
        const result = await svc.transform('hello codex');
        expect(result.success).toBe(true);
        expect(typeof result.text).toBe('string');
        expect(result.text.length).toBeGreaterThan(0);
    });

    it('transform starts an unsaved, tool-less thread and turns off the configured MCP servers', async () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-home-'));
        fs.writeFileSync(path.join(home, 'config.toml'),
            '[mcp_servers.github]\ncommand = "gh"\n[mcp_servers.github.env]\nA = "1"\n[mcp_servers."my server"]\nurl = "http://x"\n');
        const client = { ...makeCodexSdkMock(), setThreadConfig: vi.fn(), close: vi.fn() };
        (svc as any).codexCtor = vi.fn();
        (svc as any).appServerClientFactory = () => client;
        try {
            const result = await svc.transform('title this', {
                model: 'gpt-6-luna', reasoningEffort: 'low', cwd: '/some/repo', environmentVariables: { CODEX_HOME: home },
            });
            expect(result.success).toBe(true);
        } finally {
            fs.rmSync(home, { recursive: true, force: true });
        }

        expect(client.startThread).toHaveBeenCalledWith(expect.objectContaining({
            model: 'gpt-6-luna', modelReasoningEffort: 'low', sandboxMode: 'read-only', approvalPolicy: 'never',
            ephemeral: true, baseInstructions: expect.any(String), workingDirectory: os.tmpdir(),
        }));
        expect(client.setThreadConfig).toHaveBeenCalledWith(expect.objectContaining({
            web_search: 'disabled',
            features: expect.objectContaining({ shell_tool: false, apps: false }),
            mcp_servers: { github: { enabled: false }, 'my server': { enabled: false } },
        }));
        expect(client.close).toHaveBeenCalled();
    });

    it('forkSession returns a resumable session ID', async () => {
        const newId = await svc.forkSession('thread-42');
        expect(typeof newId).toBe('string');
        expect(newId).toBe('thread-42');
    });

    it('forkSession resumes the requested persisted thread', async () => {
        const codexMock = svc['sdk'] as ReturnType<typeof makeCodexSdkMock>;
        await svc.forkSession('thread-from-persist');
        expect(codexMock.resumeThread).toHaveBeenCalledWith(
            'thread-from-persist',
            expect.objectContaining({ skipGitRepoCheck: true }),
        );
    });

    it('forkSession registers the forked thread in sessions map for abort', async () => {
        const newId = await svc.forkSession('thread-42');
        expect(svc.getActiveSessionCount()).toBeGreaterThan(0);
        expect(svc.hasActiveSession(newId)).toBe(true);
    });

    it('abortSession returns false for unknown session', async () => {
        expect(await svc.abortSession('unknown')).toBe(false);
    });

    it('cleanup clears all sessions', async () => {
        // Start a fork to populate sessions map
        await svc.forkSession('base');
        expect(svc.getActiveSessionCount()).toBeGreaterThan(0);
        await svc.cleanup();
        expect(svc.getActiveSessionCount()).toBe(0);
    });

    it('sendMessage propagates SDK errors as failure result', async () => {
        const errMock = makeCodexSdkMock({ runError: new Error('network failure') });
        // @ts-expect-error — private
        svc['sdk'] = errMock;
        const result = await svc.sendMessage({ prompt: 'will fail' });
        expect(result.success).toBe(false);
        expect(result.error).toContain('network failure');
    });

    it('sendMessage omits Copilot-only model IDs when starting Codex threads', async () => {
        const codexMock = svc['sdk'] as ReturnType<typeof makeCodexSdkMock>;
        await svc.sendMessage({ prompt: 'test', model: 'claude-sonnet-4.6' });
        expect(codexMock.startThread).toHaveBeenCalledWith(
            expect.not.objectContaining({ model: 'claude-sonnet-4.6' }),
        );
    });

    it('sendMessage omits the Codex provider-default sentinel when starting threads', async () => {
        const codexMock = svc['sdk'] as ReturnType<typeof makeCodexSdkMock>;
        await svc.sendMessage({ prompt: 'test', model: 'codex-default' });
        expect(codexMock.startThread).toHaveBeenCalledWith(
            expect.not.objectContaining({ model: 'codex-default' }),
        );
    });

    it('sendMessage starts interactive Codex threads with danger-full-access sandbox', async () => {
        const codexMock = svc['sdk'] as ReturnType<typeof makeCodexSdkMock>;

        await svc.sendMessage({ prompt: 'ask mode', mode: 'interactive' });

        expect(codexMock.startThread).toHaveBeenCalledOnce();
        expect(codexMock.startThread.mock.calls[0][0]).toEqual(expect.objectContaining({
            approvalPolicy: 'never',
            sandboxMode: 'danger-full-access',
            networkAccessEnabled: true,
        }));
    });

    it('sendMessage starts plan and autopilot Codex threads with danger-full-access sandbox', async () => {
        const codexMock = svc['sdk'] as ReturnType<typeof makeCodexSdkMock>;

        await svc.sendMessage({ prompt: 'plan mode', mode: 'plan' });
        await svc.sendMessage({ prompt: 'autopilot mode', mode: 'autopilot' });

        expect(codexMock.startThread).toHaveBeenCalledTimes(2);
        for (const call of codexMock.startThread.mock.calls) {
            expect(call[0]).toEqual(expect.objectContaining({
                approvalPolicy: 'never',
                sandboxMode: 'danger-full-access',
                networkAccessEnabled: true,
            }));
        }
    });

    it('sendMessage passes modelReasoningEffort to startThread when reasoningEffort is set', async () => {
        const codexMock = svc['sdk'] as ReturnType<typeof makeCodexSdkMock>;
        await svc.sendMessage({ prompt: 'deep reasoning', reasoningEffort: 'xhigh' });
        expect(codexMock.startThread).toHaveBeenCalledOnce();
        expect(codexMock.startThread.mock.calls[0][0]).toEqual(
            expect.objectContaining({ modelReasoningEffort: 'xhigh' }),
        );
    });

    it('sendMessage omits modelReasoningEffort when no reasoningEffort is given', async () => {
        const codexMock = svc['sdk'] as ReturnType<typeof makeCodexSdkMock>;
        await svc.sendMessage({ prompt: 'no effort' });
        expect(codexMock.startThread).toHaveBeenCalledOnce();
        const opts = codexMock.startThread.mock.calls[0][0] as Record<string, unknown>;
        expect(opts['modelReasoningEffort']).toBeUndefined();
    });

    it('sendMessage passes all valid effort levels as modelReasoningEffort', async () => {
        const codexMock = svc['sdk'] as ReturnType<typeof makeCodexSdkMock>;
        for (const effort of ['low', 'medium', 'high', 'xhigh'] as const) {
            (codexMock.startThread as ReturnType<typeof vi.fn>).mockClear();
            await svc.sendMessage({ prompt: 'effort test', reasoningEffort: effort });
            expect(codexMock.startThread.mock.calls[0][0]).toEqual(
                expect.objectContaining({ modelReasoningEffort: effort }),
            );
        }
    });
});

// ---------------------------------------------------------------------------
// registerCodexSDKService helper
// ---------------------------------------------------------------------------

describe('registerCodexSDKService', () => {
    afterEach(() => {
        sdkServiceRegistry.unregister(CODEX_PROVIDER);
    });

    it('registers a CodexSDKService under CODEX_PROVIDER', () => {
        const svc = registerCodexSDKService();
        expect(sdkServiceRegistry.has(CODEX_PROVIDER)).toBe(true);
        expect(sdkServiceRegistry.get(CODEX_PROVIDER)).toBe(svc);
        svc.dispose();
    });

    it('returns the registered instance', () => {
        const svc = registerCodexSDKService();
        expect(svc).toBeInstanceOf(CodexSDKService);
        svc.dispose();
    });

    it('re-registration replaces the previous instance', () => {
        const first = registerCodexSDKService();
        const second = registerCodexSDKService();
        expect(sdkServiceRegistry.get(CODEX_PROVIDER)).toBe(second);
        first.dispose();
        second.dispose();
    });

    it('injects auth checker when provided', () => {
        const checker = vi.fn(() => ({ authenticated: true }));
        const svc = registerCodexSDKService(checker);
        // @ts-expect-error — private
        expect(svc['authChecker']).toBe(checker);
        svc.dispose();
    });
});

// ---------------------------------------------------------------------------
// Auth checker (AC-08) tests
// ---------------------------------------------------------------------------

describe('CodexSDKService — auth checker (AC-08)', () => {
    let svc: CodexSDKService;

    beforeEach(() => {
        svc = new CodexSDKService();
        forceCodexUnavailable(svc);
    });

    afterEach(() => {
        svc.dispose();
    });

    it('sendMessage falls through to SDK availability when no auth checker is set', async () => {
        // No checker → unauthenticated path still falls through to SDK availability check
        const result = await svc.sendMessage({ prompt: 'test' });
        // The SDK is not installed, so this returns an SDK-unavailable error — not an auth error
        expect(result.success).toBe(false);
        expect(result.error).not.toContain('authentication required');
    });

    it('sendMessage returns auth error when checker returns not authenticated', async () => {
        svc.setAuthChecker(() => ({ authenticated: false, authUrl: 'http://localhost:4000/api/codex-auth/start' }));
        const result = await svc.sendMessage({ prompt: 'hello' });
        expect(result.success).toBe(false);
        expect(result.error).toContain('authentication required');
        expect(result.error).toContain('http://localhost:4000/api/codex-auth/start');
    });

    it('sendMessage returns auth error without URL when no authUrl provided', async () => {
        svc.setAuthChecker(() => ({ authenticated: false }));
        const result = await svc.sendMessage({ prompt: 'hello' });
        expect(result.success).toBe(false);
        expect(result.error).toContain('authentication required');
        // No authUrl → message describes the sign-in flow instead of linking to a URL
        expect(result.error).toContain('sign-in flow');
        expect(result.error).not.toContain('http');
    });

    it('sendMessage does not call auth checker when disposed', async () => {
        const checker = vi.fn(() => ({ authenticated: false }));
        svc.setAuthChecker(checker);
        svc.dispose();
        const result = await svc.sendMessage({ prompt: 'test' });
        expect(checker).not.toHaveBeenCalled();
        expect(result.success).toBe(false);
        expect(result.error).toContain('disposed');
    });

    it('sendMessage passes through to SDK when auth checker returns authenticated', async () => {
        // When authenticated, falls through to SDK unavailable (since SDK not installed)
        svc.setAuthChecker(() => ({ authenticated: true }));
        const result = await svc.sendMessage({ prompt: 'test' });
        // Should fail on SDK unavailability, NOT on auth
        expect(result.error).not.toContain('authentication required');
    });

    it('clearAuthChecker removes the auth check', async () => {
        svc.setAuthChecker(() => ({ authenticated: false }));
        svc.clearAuthChecker();
        const result = await svc.sendMessage({ prompt: 'test' });
        // Should now fail on SDK unavailability, not auth
        expect(result.error).not.toContain('authentication required');
    });

    it('preserves sessionId in auth error result', async () => {
        svc.setAuthChecker(() => ({ authenticated: false }));
        const result = await svc.sendMessage({ prompt: 'test', sessionId: 'sess-123' });
        expect(result.success).toBe(false);
        expect(result.sessionId).toBe('sess-123');
    });
});
