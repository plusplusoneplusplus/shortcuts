/**
 * AC-03 — repo-group member context injection at chat dispatch.
 *
 * Both dispatch paths — first turns (ChatBaseExecutor.execute) and follow-ups
 * (FollowUpExecutor.executeFollowUp) — pass the live member root paths via
 * `additionalDirectories` on EVERY turn. Non-group workspaces are untouched,
 * and stale members are silently skipped everywhere.
 *
 * The member listing appended to the prompt has a different cadence: it is
 * session state, so the first turn sends it and follow-ups re-send it only when
 * the session cannot already have it — no resumable session, never injected,
 * the membership listing drifted, or a compaction may have summarized it away.
 *
 * Turns that do carry the block record it verbatim (`repoGroupContext`) so the
 * chat UI can disclose it; turns that do not record nothing, so the disclosure
 * never over-claims. The persisted message text is always exactly what the user
 * typed.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import type { QueuedTask, AIProcess } from '@plusplusoneplusplus/forge';
import { toQueueProcessId } from '@plusplusoneplusplus/forge';
import { ChatExecutor } from '../../../src/server/executors/chat-executor';
import { FollowUpExecutor } from '../../../src/server/executors/follow-up-executor';
import type { ChatModeExecutorOptions } from '../../../src/server/executors/chat-base-executor';
import { createRepoGroup, updateRepoGroup } from '../../../src/server/workspaces/repo-group-workspace';
import { REPO_GROUP_CONTEXT_TAG } from '../../../src/server/workspaces/repo-group-chat-context';
import { projectFilesContextSection } from '../../../src/server/workspaces/project-files';
import { createMockProcessStore } from '../helpers/mock-process-store';
import { createMockSDKService } from '../../helpers/mock-sdk-service';
import { nestRuntime, type FlatExecutorOptions } from './runtime-options-helper';

// Same isolation mocks as chat-mode-executors.test.ts: keep async fs listing,
// image temp files, task roots, and output persistence off the real disk.
// Sync fs stays real — group.json reads/writes go through it.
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

vi.mock('../../../src/server/executors/image-store', () => ({
    saveImagesToTempFiles: vi.fn().mockReturnValue({ tempDir: undefined, attachments: [] }),
    cleanupTempDir: vi.fn(),
    rehydrateImagesIfNeeded: vi.fn().mockResolvedValue(undefined),
}));

const mockResolveTaskRoot = vi.fn().mockReturnValue({ absolutePath: '/tasks-root' });
vi.mock('@plusplusoneplusplus/coc-native', async (importOriginal) => ({
    ...await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>(),
    resolveTaskRoot: (...args: any[]) => mockResolveTaskRoot(...args),
}));

vi.mock('../../../src/server/processes/output-file-manager', () => ({
    OutputFileManager: {
        saveOutput: vi.fn().mockResolvedValue(undefined),
    },
}));

const sdkMocks = createMockSDKService();

describe('repo-group chat context injection (AC-03)', () => {
    let tmpDir: string;
    let store: ReturnType<typeof createMockProcessStore>;
    let repoA: string;
    let repoB: string;
    let groupId: string;

    function makeOptions(overrides?: FlatExecutorOptions): ChatModeExecutorOptions {
        return nestRuntime({
            aiService: sdkMocks.service as any,
            defaultTimeoutMs: 30_000,
            followUpSuggestions: { enabled: false, count: 3 },
            resolveSkillConfig: vi.fn().mockResolvedValue({ skillDirectories: undefined, disabledSkills: undefined }),
            resolveWorkspaceIdForPath: vi.fn().mockResolvedValue(undefined),
            resolveAiServiceForProvider: () => sdkMocks.service as any,
            ...overrides,
        }) as ChatModeExecutorOptions;
    }

    function makeChatTask(workspaceId: string, id = 'task-1'): QueuedTask {
        return {
            id,
            type: 'chat',
            priority: 'normal',
            status: 'running',
            createdAt: Date.now(),
            payload: {
                kind: 'chat',
                mode: 'ask',
                prompt: 'Hello',
                workspaceId,
            },
            config: {},
            displayName: 'Hello',
        };
    }

    function expectedBlock(): string {
        return (
            `<${REPO_GROUP_CONTEXT_TAG}>\n` +
            'Project "My Team" members:\n' +
            `- Repo A [read-write]: ${repoA} [workspace_id=ws-v2-aaa]\n` +
            `- Repo B [read-write]: ${repoB} [workspace_id=ws-v2-bbb]\n\n` +
            `${projectFilesContextSection(path.join(tmpDir, 'repos', groupId, 'files'), [])}\n` +
            `</${REPO_GROUP_CONTEXT_TAG}>`
        );
    }

    /**
     * The queue creates the process (with user turn 0 already persisted) before
     * the executor runs; `toQueueProcessId` maps the task id to the process id.
     */
    function seedFirstTurnProcess(workspaceId: string, taskId: string): AIProcess {
        const process: AIProcess = {
            id: toQueueProcessId(taskId),
            type: 'chat',
            status: 'running',
            startTime: new Date(),
            promptPreview: 'Hello',
            workingDirectory: path.join(tmpDir, 'repos', workspaceId),
            conversationTurns: [
                { role: 'user', content: 'Hello', timestamp: new Date(), turnIndex: 0, timeline: [] },
            ],
            metadata: { type: 'chat', workspaceId, provider: 'copilot', mode: 'ask' },
        };
        store.processes.set(process.id, process);
        return process;
    }

    beforeEach(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-group-inject-'));
        store = createMockProcessStore();
        repoA = path.join(tmpDir, 'checkouts', 'ws-v2-aaa');
        repoB = path.join(tmpDir, 'checkouts', 'ws-v2-bbb');
        fs.mkdirSync(repoA, { recursive: true });
        fs.mkdirSync(repoB, { recursive: true });
        repoA = fs.realpathSync.native(repoA);
        repoB = fs.realpathSync.native(repoB);
        await store.registerWorkspace({ id: 'ws-v2-aaa', name: 'Repo A', rootPath: repoA });
        await store.registerWorkspace({ id: 'ws-v2-bbb', name: 'Repo B', rootPath: repoB });
        const groupWs = await createRepoGroup(tmpDir, store, { name: 'My Team', members: ['ws-v2-aaa', 'ws-v2-bbb'] });
        groupId = groupWs.id;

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
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    describe('first turn (ChatBaseExecutor.execute)', () => {
        it('appends the member block to the prompt and passes member roots as additionalDirectories', async () => {
            const executor = new ChatExecutor(store, makeOptions(), tmpDir);

            await executor.execute(makeChatTask(groupId), 'Hello');

            const call = sdkMocks.mockSendMessage.mock.calls[0][0];
            expect(call.prompt.endsWith(`\n\n${expectedBlock()}`)).toBe(true);
            expect(call.additionalDirectories).toEqual([repoA, repoB]);
            expect(call.readOnlyDirectories).toBeUndefined();
        });

        it('passes protected member roots separately from writable members', async () => {
            await updateRepoGroup(tmpDir, store, groupId, {
                readOnly: { 'ws-v2-bbb': true },
            });
            const executor = new ChatExecutor(store, makeOptions(), tmpDir);

            await executor.execute(makeChatTask(groupId), 'Hello');

            const call = sdkMocks.mockSendMessage.mock.calls[0][0];
            expect(call.additionalDirectories).toEqual([repoA]);
            expect(call.readOnlyDirectories).toEqual([repoB]);
        });

        it('skips stale members from both the block and additionalDirectories', async () => {
            await store.removeWorkspace('ws-v2-bbb');
            const executor = new ChatExecutor(store, makeOptions(), tmpDir);

            await executor.execute(makeChatTask(groupId), 'Hello');

            const call = sdkMocks.mockSendMessage.mock.calls[0][0];
            expect(call.prompt).toContain(`- Repo A [read-write]: ${repoA}`);
            expect(call.prompt).not.toContain('Repo B');
            expect(call.additionalDirectories).toEqual([repoA]);
        });

        it('injects nothing for a non-group workspace', async () => {
            const executor = new ChatExecutor(store, makeOptions(), tmpDir);

            await executor.execute(makeChatTask('ws-v2-aaa'), 'Hello');

            const call = sdkMocks.mockSendMessage.mock.calls[0][0];
            expect(call.prompt).not.toContain(REPO_GROUP_CONTEXT_TAG);
            expect(call.additionalDirectories).toBeUndefined();
        });

        it('records the injected block on the user turn without touching its content', async () => {
            seedFirstTurnProcess(groupId, 'task-persist');
            const executor = new ChatExecutor(store, makeOptions(), tmpDir);

            await executor.execute(makeChatTask(groupId, 'task-persist'), 'Hello');

            const turns = store.processes.get(toQueueProcessId('task-persist'))!.conversationTurns!;
            expect(turns[0].repoGroupContext).toBe(expectedBlock());
            // The transcript still shows exactly what the user typed.
            expect(turns[0].content).toBe('Hello');
        });

        it('records only live members on the user turn', async () => {
            await store.removeWorkspace('ws-v2-bbb');
            seedFirstTurnProcess(groupId, 'task-persist-stale');
            const executor = new ChatExecutor(store, makeOptions(), tmpDir);

            await executor.execute(makeChatTask(groupId, 'task-persist-stale'), 'Hello');

            const turns = store.processes.get(toQueueProcessId('task-persist-stale'))!.conversationTurns!;
            expect(turns[0].repoGroupContext).toContain(`- Repo A [read-write]: ${repoA}`);
            expect(turns[0].repoGroupContext).not.toContain('Repo B');
        });

        it('records nothing on the user turn for a non-group workspace', async () => {
            seedFirstTurnProcess('ws-v2-aaa', 'task-persist-plain');
            const executor = new ChatExecutor(store, makeOptions(), tmpDir);

            await executor.execute(makeChatTask('ws-v2-aaa', 'task-persist-plain'), 'Hello');

            const turns = store.processes.get(toQueueProcessId('task-persist-plain'))!.conversationTurns!;
            expect(turns[0].repoGroupContext).toBeUndefined();
        });
    });

    describe('follow-up turn (FollowUpExecutor.executeFollowUp)', () => {
        /**
         * A conversation whose first turn has NOT been injected yet — the shape
         * of a legacy transcript, or a group chat whose first turn resolved no
         * live members.
         */
        function seedProcess(workspaceId: string, id = 'proc-1'): AIProcess {
            const process: AIProcess = {
                id,
                type: 'chat',
                status: 'completed',
                startTime: new Date(),
                promptPreview: 'initial prompt',
                sdkSessionId: 'sess-1',
                workingDirectory: path.join(tmpDir, 'repos', workspaceId),
                conversationTurns: [
                    { role: 'user', content: 'Hello', timestamp: new Date(2026, 0, 1, 0, 0), turnIndex: 0, timeline: [] },
                    { role: 'assistant', content: 'Hi', timestamp: new Date(2026, 0, 1, 0, 1), turnIndex: 1, timeline: [] },
                ],
                metadata: { type: 'chat', workspaceId, provider: 'copilot', mode: 'ask' },
            };
            store.processes.set(id, process);
            return process;
        }

        /** Same, but the first turn already carried the current member listing. */
        function seedInjectedProcess(workspaceId: string, id: string): AIProcess {
            const process = seedProcess(workspaceId, id);
            process.conversationTurns![0].repoGroupContext = expectedBlock();
            return process;
        }

        /** The user turn the POST /message route persists before dispatch. */
        function pushUserTurn(process: AIProcess, content = 'next question'): void {
            const turns = process.conversationTurns!;
            turns.push({
                role: 'user',
                content,
                timestamp: new Date(2026, 0, 1, 1, turns.length),
                turnIndex: turns.length,
                timeline: [],
            });
        }

        it('keeps the running turn intact and applies saved revocation on the next turn, not standalone chats', async () => {
            seedFirstTurnProcess(groupId, 'running-writer');
            let release!: () => void;
            let entered!: () => void;
            const started = new Promise<void>(resolve => { entered = resolve; });
            const finish = new Promise<void>(resolve => { release = resolve; });
            sdkMocks.mockSendMessage.mockImplementationOnce(async () => {
                entered();
                await finish;
                return { success: true, response: 'Finished', sessionId: 'sess-1', toolCalls: [] };
            });
            const first = new ChatExecutor(store, makeOptions(), tmpDir);
            const running = first.execute(makeChatTask(groupId, 'running-writer'), 'Hello');
            await started;
            const activeOptions = sdkMocks.mockSendMessage.mock.calls[0][0];
            expect(activeOptions.additionalDirectories).toEqual([repoA, repoB]);
            await updateRepoGroup(tmpDir, store, groupId, { readOnly: { 'ws-v2-aaa': true } }, { exclusiveWriter: true });
            expect(activeOptions.additionalDirectories).toEqual([repoA, repoB]);
            expect(activeOptions.readOnlyDirectories).toBeUndefined();
            expect(activeOptions.signal?.aborted ?? false).toBe(false);
            expect(store.processes.get(toQueueProcessId('running-writer'))?.status).toBe('running');
            release();
            await running;

            const process = seedInjectedProcess(groupId, 'next-saved-policy');
            pushUserTurn(process);
            const next = new FollowUpExecutor(store, makeOptions(), tmpDir);
            await next.executeFollowUp(process.id, 'next question', undefined, 'ask');
            const nextOptions = sdkMocks.mockSendMessage.mock.calls[1][0];
            expect(nextOptions.additionalDirectories).toEqual([repoB]);
            expect(nextOptions.readOnlyDirectories).toEqual([repoA]);
            expect(nextOptions.prompt).toContain('Repo A [read-only]');

            await first.execute(makeChatTask('ws-v2-aaa', 'standalone'), 'Hello');
            const standalone = sdkMocks.mockSendMessage.mock.calls[2][0];
            expect(standalone.readOnlyDirectories).toBeUndefined();
            expect(standalone.additionalDirectories).toBeUndefined();
        });

        it('appends the member block when no earlier turn carried it', async () => {
            seedProcess(groupId, 'proc-group');
            const executor = new FollowUpExecutor(store, makeOptions(), tmpDir);

            await executor.executeFollowUp('proc-group', 'next question', undefined, 'ask');

            const call = sdkMocks.mockSendMessage.mock.calls[0][0];
            expect(call.prompt.endsWith(`next question\n\n${expectedBlock()}`)).toBe(true);
            expect(call.additionalDirectories).toEqual([repoA, repoB]);
            expect(call.readOnlyDirectories).toBeUndefined();
        });

        it('does not re-append the block when the live session already carries it', async () => {
            seedInjectedProcess(groupId, 'proc-group-repeat');
            const executor = new FollowUpExecutor(store, makeOptions(), tmpDir);

            await executor.executeFollowUp('proc-group-repeat', 'next question', undefined, 'ask');

            const call = sdkMocks.mockSendMessage.mock.calls[0][0];
            expect(call.prompt.endsWith('next question')).toBe(true);
            // additionalDirectories is a permission option, not conversation
            // state — it must still ride every turn.
            expect(call.additionalDirectories).toEqual([repoA, repoB]);
            expect(call.readOnlyDirectories).toBeUndefined();
        });

        it('re-appends the block when there is no resumable SDK session (history rebuild)', async () => {
            const process = seedInjectedProcess(groupId, 'proc-group-rebuild');
            delete process.sdkSessionId;
            const executor = new FollowUpExecutor(store, makeOptions(), tmpDir);

            await executor.executeFollowUp('proc-group-rebuild', 'next question', undefined, 'ask');

            const call = sdkMocks.mockSendMessage.mock.calls[0][0];
            expect(call.prompt.endsWith(`next question\n\n${expectedBlock()}`)).toBe(true);
        });

        it('re-appends a refreshed block when membership drifted mid-conversation', async () => {
            seedInjectedProcess(groupId, 'proc-group-drift');
            await store.removeWorkspace('ws-v2-bbb');
            const executor = new FollowUpExecutor(store, makeOptions(), tmpDir);

            await executor.executeFollowUp('proc-group-drift', 'next question', undefined, 'ask');

            const call = sdkMocks.mockSendMessage.mock.calls[0][0];
            expect(call.prompt).toContain(`- Repo A [read-write]: ${repoA}`);
            expect(call.prompt).not.toContain('Repo B');
            expect(call.additionalDirectories).toEqual([repoA]);
        });

        it('re-appends a refreshed block when only a member read-only flag changed', async () => {
            seedInjectedProcess(groupId, 'proc-group-readonly');
            await updateRepoGroup(tmpDir, store, groupId, { readOnly: { 'ws-v2-aaa': true } });
            const executor = new FollowUpExecutor(store, makeOptions(), tmpDir);

            await executor.executeFollowUp('proc-group-readonly', 'next question', undefined, 'ask');

            const call = sdkMocks.mockSendMessage.mock.calls[0][0];
            expect(call.prompt).toContain(`- Repo A [read-only]: ${repoA}`);
            expect(call.prompt).toContain(`- Repo B [read-write]: ${repoB}`);
            expect(call.additionalDirectories).toEqual([repoB]);
            expect(call.readOnlyDirectories).toEqual([repoA]);
        });

        it('rebuilds current project membership and access policy for a target provider', async () => {
            const process = seedInjectedProcess(groupId, 'proc-group-provider-switch');
            pushUserTurn(process);

            const repoCPath = path.join(tmpDir, 'checkouts', 'ws-v2-ccc');
            fs.mkdirSync(repoCPath, { recursive: true });
            const repoC = fs.realpathSync.native(repoCPath);
            await store.registerWorkspace({ id: 'ws-v2-ccc', name: 'Repo C', rootPath: repoC });
            await updateRepoGroup(tmpDir, store, groupId, {
                members: ['ws-v2-bbb', 'ws-v2-ccc'],
                readOnly: { 'ws-v2-bbb': true },
            });

            const resolveAiServiceForProvider = vi.fn(() => sdkMocks.service as any);
            sdkMocks.mockSendMessage.mockImplementationOnce(async (options: any) => {
                options.onSessionCreated?.('claude-session-1');
                return { success: true, response: 'Switched answer', sessionId: 'claude-session-1', toolCalls: [] };
            });
            const executor = new FollowUpExecutor(store, makeOptions({ resolveAiServiceForProvider }), tmpDir);

            await executor.executeFollowUp(
                'proc-group-provider-switch', 'next question', undefined, 'ask', undefined, undefined,
                undefined, undefined, undefined, undefined, undefined,
                { requestedProvider: 'claude', historyCutoffTurnIndex: 2 },
            );

            expect(resolveAiServiceForProvider).toHaveBeenCalledWith('claude');
            const call = sdkMocks.mockSendMessage.mock.calls[0][0];
            expect(call.sessionId).toBeUndefined();
            expect(call.prompt).toContain(`- Repo B [read-only]: ${repoB}`);
            expect(call.prompt).toContain(`- Repo C [read-write]: ${repoC}`);
            expect(call.prompt).not.toContain('Repo A');
            expect(call.additionalDirectories).toEqual([repoC]);
            expect(call.readOnlyDirectories).toEqual([repoB]);
            expect(call.systemMessage.content).toContain('<conversation_handoff');
            expect(call.systemMessage.content).not.toContain(REPO_GROUP_CONTEXT_TAG);
            expect(store.processes.get('proc-group-provider-switch')?.activeProviderSession).toMatchObject({
                provider: 'claude',
                sessionId: 'claude-session-1',
            });
        });

        it('preserves the old binding when the target rejects mixed project access before session creation', async () => {
            const process = seedInjectedProcess(groupId, 'proc-group-unsupported-target');
            process.activeProviderSession = {
                provider: 'copilot',
                sessionId: 'sess-1',
                segmentId: 'seg-copilot-1',
                firstTurnIndex: 0,
            };
            pushUserTurn(process);
            await updateRepoGroup(tmpDir, store, groupId, { readOnly: { 'ws-v2-bbb': true } });

            sdkMocks.mockSendMessage.mockImplementationOnce(async (options: any) => {
                expect(options.sessionId).toBeUndefined();
                expect(options.additionalDirectories).toEqual([repoA]);
                expect(options.readOnlyDirectories).toEqual([repoB]);
                return {
                    success: false,
                    error: 'Codex cannot enforce mixed read-only and read-write Project members. Switch to Copilot or Claude.',
                };
            });
            const executor = new FollowUpExecutor(store, makeOptions(), tmpDir);

            await executor.executeFollowUp(
                'proc-group-unsupported-target', 'next question', undefined, 'ask', undefined, undefined,
                undefined, undefined, undefined, undefined, undefined,
                { requestedProvider: 'codex', historyCutoffTurnIndex: 2 },
            );

            expect(store.processes.get('proc-group-unsupported-target')?.activeProviderSession).toEqual({
                provider: 'copilot',
                sessionId: 'sess-1',
                segmentId: 'seg-copilot-1',
                firstTurnIndex: 0,
            });
            expect(store.processes.get('proc-group-unsupported-target')?.sdkSessionId).toBe('sess-1');
        });

        it('re-appends the block after a compaction result turn', async () => {
            const process = seedInjectedProcess(groupId, 'proc-group-compacted');
            process.conversationTurns!.push({
                role: 'assistant',
                content: 'Context compacted — removed 12 messages, freed ~4000 tokens',
                timestamp: new Date(2026, 0, 1, 0, 30),
                turnIndex: 2,
                timeline: [],
                displayOnly: true,
            });
            const executor = new FollowUpExecutor(store, makeOptions(), tmpDir);

            await executor.executeFollowUp('proc-group-compacted', 'next question', undefined, 'ask');

            const call = sdkMocks.mockSendMessage.mock.calls[0][0];
            expect(call.prompt.endsWith(`next question\n\n${expectedBlock()}`)).toBe(true);
        });

        it('re-appends the block after a compaction recorded only in process metadata', async () => {
            const process = seedInjectedProcess(groupId, 'proc-group-compact-meta');
            process.metadata = {
                ...process.metadata!,
                compaction: {
                    state: 'completed',
                    startedAt: new Date(2026, 0, 1, 0, 30).toISOString(),
                    completedAt: new Date(2026, 0, 1, 0, 31).toISOString(),
                },
            } as AIProcess['metadata'];
            const executor = new FollowUpExecutor(store, makeOptions(), tmpDir);

            await executor.executeFollowUp('proc-group-compact-meta', 'next question', undefined, 'ask');

            const call = sdkMocks.mockSendMessage.mock.calls[0][0];
            expect(call.prompt.endsWith(`next question\n\n${expectedBlock()}`)).toBe(true);
        });

        it('skips stale members on follow-ups too', async () => {
            await store.removeWorkspace('ws-v2-aaa');
            seedProcess(groupId, 'proc-group-stale');
            const executor = new FollowUpExecutor(store, makeOptions(), tmpDir);

            await executor.executeFollowUp('proc-group-stale', 'next question', undefined, 'ask');

            const call = sdkMocks.mockSendMessage.mock.calls[0][0];
            expect(call.prompt).not.toContain('Repo A');
            expect(call.additionalDirectories).toEqual([repoB]);
        });

        it('records the injected block on the newest user turn', async () => {
            const process = seedProcess(groupId, 'proc-persist');
            pushUserTurn(process);
            const executor = new FollowUpExecutor(store, makeOptions(), tmpDir);

            await executor.executeFollowUp('proc-persist', 'next question', undefined, 'ask');

            const turns = store.processes.get('proc-persist')!.conversationTurns!;
            expect(turns[2].repoGroupContext).toBe(expectedBlock());
            expect(turns[2].content).toBe('next question');
            // Earlier turns keep whatever they were injected with (nothing here).
            expect(turns[0].repoGroupContext).toBeUndefined();
        });

        it('records nothing on a turn that did not carry the block', async () => {
            const process = seedInjectedProcess(groupId, 'proc-persist-skipped');
            pushUserTurn(process);
            const executor = new FollowUpExecutor(store, makeOptions(), tmpDir);

            await executor.executeFollowUp('proc-persist-skipped', 'next question', undefined, 'ask');

            const turns = store.processes.get('proc-persist-skipped')!.conversationTurns!;
            // The UI must not claim the model was told something it wasn't.
            expect(turns[2].repoGroupContext).toBeUndefined();
            // The original injection is still disclosed on its own turn.
            expect(turns[0].repoGroupContext).toBe(expectedBlock());
        });

        it('records the refreshed listing on the turn that re-injected it', async () => {
            const process = seedInjectedProcess(groupId, 'proc-persist-drift');
            pushUserTurn(process);
            await store.removeWorkspace('ws-v2-bbb');
            const executor = new FollowUpExecutor(store, makeOptions(), tmpDir);

            await executor.executeFollowUp('proc-persist-drift', 'next question', undefined, 'ask');

            const turns = store.processes.get('proc-persist-drift')!.conversationTurns!;
            expect(turns[2].repoGroupContext).toContain(`- Repo A [read-write]: ${repoA}`);
            expect(turns[2].repoGroupContext).not.toContain('Repo B');
        });

        it('records only live members on the follow-up user turn', async () => {
            await store.removeWorkspace('ws-v2-aaa');
            const process = seedProcess(groupId, 'proc-persist-stale');
            pushUserTurn(process);
            const executor = new FollowUpExecutor(store, makeOptions(), tmpDir);

            await executor.executeFollowUp('proc-persist-stale', 'next question', undefined, 'ask');

            const turns = store.processes.get('proc-persist-stale')!.conversationTurns!;
            expect(turns[2].repoGroupContext).toContain(`- Repo B [read-write]: ${repoB}`);
            expect(turns[2].repoGroupContext).not.toContain('Repo A');
        });

        it('records nothing on the user turn for a non-group follow-up', async () => {
            const process = seedProcess('ws-v2-aaa', 'proc-persist-plain');
            pushUserTurn(process);
            const executor = new FollowUpExecutor(store, makeOptions(), tmpDir);

            await executor.executeFollowUp('proc-persist-plain', 'next question', undefined, 'ask');

            const turns = store.processes.get('proc-persist-plain')!.conversationTurns!;
            expect(turns[2].repoGroupContext).toBeUndefined();
        });

        it('injects nothing for a non-group follow-up', async () => {
            seedProcess('ws-v2-aaa', 'proc-plain');
            const executor = new FollowUpExecutor(store, makeOptions(), tmpDir);

            await executor.executeFollowUp('proc-plain', 'next question', undefined, 'ask');

            const call = sdkMocks.mockSendMessage.mock.calls[0][0];
            expect(call.prompt.endsWith('next question')).toBe(true);
            expect(call.additionalDirectories).toBeUndefined();
        });
    });
});
