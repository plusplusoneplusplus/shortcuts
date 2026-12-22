/**
 * Tests for buildChatTurnContext
 *
 * Covers:
 * - excludedTools only for PR outcome reviews
 * - dispose() closes the script MCP scope
 * - askUser handles forwarded from tool bundle
 * - Tools from tool bundle are passed through correctly
 * - excludeTools context exclusion respected
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { buildChatTurnContext, PROJECT_ARTIFACT_GUIDANCE, projectThreadsTurnDigest, THREAD_BLOCKED_GUIDANCE, THREAD_CLEANUP_GUIDANCE, THREAD_REPLY_GUIDANCE, THREAD_OWN_TASK_GUIDANCE, THREAD_SLICES_GUIDANCE, THREAD_TESTS_GUIDANCE, UI_SCREENSHOT_GUIDANCE } from '../../../src/server/executors/chat-turn-context-builder';
import { createMockProcessStore } from '../helpers/mock-process-store';
import { THREAD_RESOLVE_GUIDANCE } from '../../../src/server/processes/thread-auto-resolve';

// ============================================================================
// Mocks
// ============================================================================

const mockAskUserAddon = {
    tools: [{ name: 'ask_user' }],
    suffix: '\n\nask_user guidance',
    answerQuestion: vi.fn(),
    skipQuestion: vi.fn(),
    cancelAll: vi.fn(),
    hasPending: vi.fn(),
    answerQuestions: vi.fn(),
};

const mockBuildChatToolBundle = vi.fn();
vi.mock('../../../src/server/executors/chat-tool-builder', () => ({
    buildChatToolBundle: (...args: any[]) => mockBuildChatToolBundle(...args),
}));

const mockReadRepoGroup = vi.fn();
vi.mock('../../../src/server/workspaces/repo-group-workspace', async importOriginal => ({
    ...(await importOriginal<typeof import('../../../src/server/workspaces/repo-group-workspace')>()),
    readRepoGroup: (...args: any[]) => mockReadRepoGroup(...args),
}));

// A sandbox this server made for its own project; any other sandbox was asked for by another server.
vi.mock('../../../src/server/sandboxes/sandbox-service', async importOriginal => ({
    ...(await importOriginal<typeof import('../../../src/server/sandboxes/sandbox-service')>()),
    readSandboxRecordByWorkspace: (_store: unknown, workspaceId: string) => workspaceId === 'sandbox-own'
        ? { local: true, origin: { server: 'this-server', project: 'group-p' } }
        : workspaceId === 'sandbox-sb1' ? { id: 'sb1', local: false, origin: { server: 'home-server', project: 'group-p' } } : undefined,
}));

// ============================================================================
// Helpers
// ============================================================================

function makeStore() {
    return { searchConversations: vi.fn() } as any;
}

function makeBundleResult(overrides?: Record<string, any>) {
    return {
        tools: [{ name: 'search_conversations' }, { name: 'suggest_follow_ups' }],
        toolGuidance: 'search_conversations guidance',
        askUser: undefined,
        ...overrides,
    };
}

// ============================================================================
// Tests
// ============================================================================

describe('buildChatTurnContext', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockBuildChatToolBundle.mockReturnValue(makeBundleResult());
    });

    it('takes write tools away from a project orchestrator and adds project_threads', async () => {
        mockBuildChatToolBundle.mockReturnValueOnce(makeBundleResult({ tools: [{ name: 'ask_user' }] }));
        const store = { ...makeStore(), getProcess: vi.fn().mockResolvedValue({ id: 'orch', metadata: { orchestrator: true } }) };
        const list = vi.fn().mockResolvedValue([]);
        const ctx = await buildChatTurnContext({
            store, workspaceId: 'group-p', processId: 'orch', dataDir: '/tmp/coc-test-data', excludeTools: ['tavily_web_search'],
            sendToConversationRuntime: {
                projectThreads: { start: vi.fn(), list }, projectInstructions: { read: vi.fn(), write: vi.fn() },
                projectMembership: { addMember: vi.fn(), addFolder: vi.fn(), addRepo: vi.fn() },
            },
        });
        expect(ctx.excludedTools).toEqual(expect.arrayContaining(['bash', 'edit', 'Bash', 'Edit', 'Write', 'Task']));
        expect(ctx.excludedTools).not.toContain('send_to_conversation');
        const bundleInput = mockBuildChatToolBundle.mock.calls[0][0];
        expect(bundleInput.excludeTools).toEqual(expect.arrayContaining(['tavily_web_search', 'create_pull_request', 'browser', 'cron']));
        expect(bundleInput.excludeTools).not.toContain('send_to_conversation');
        expect(bundleInput.includeToolScripting).toBe(false);
        expect(ctx.tools.map(t => t.name)).toContain('project_threads');
        expect(ctx.tools.map(t => t.name)).toContain('update_project_instructions');
        expect(ctx.tools.map(t => t.name)).toContain('add_project_repo');
        expect(ctx.tools.map(t => t.name)).toEqual(expect.arrayContaining(['ask_user', 'request_decision', 'close_decision']));
        expect(ctx.toolGuidance).toContain('project\'s orchestrator');
        expect(ctx.toolGuidance).toContain('add_project_repo');
        expect(ctx.toolGuidance).toContain('Use `ask_user` for a clarification or explicit approval');
        expect(ctx.toolGuidance).not.toContain(THREAD_RESOLVE_GUIDANCE);
        expect(ctx.toolGuidance).not.toContain(THREAD_REPLY_GUIDANCE);
        expect(ctx.orchestrator).toBe(true);
    });

    it('starts an orchestrator turn with the project\'s threads so it can continue one', async () => {
        const store = {
            ...makeStore(),
            getProcess: vi.fn().mockResolvedValue({ id: 'orch', metadata: { orchestrator: true } }),
            getProcessSummaries: vi.fn().mockResolvedValue({ entries: [], total: 0 }),
        };
        const list = vi.fn().mockResolvedValue([{
            id: 'th1', title: 'Fix Safari export button', state: 'started', chatStatus: 'running',
            processId: 'p1', parentProcessId: 'orch', activityAt: new Date().toISOString(),
        }]);
        const runtime = {
            projectThreads: { start: vi.fn(), list }, projectInstructions: { read: vi.fn(), write: vi.fn() },
            projectMembership: { addMember: vi.fn(), addFolder: vi.fn(), addRepo: vi.fn() },
        };
        const ctx = await buildChatTurnContext({ store, workspaceId: 'group-p', processId: 'orch', sendToConversationRuntime: runtime });
        expect(ctx.browserPrompt).toContain('[Project threads right now');
        expect(ctx.browserPrompt).toContain('"Fix Safari export button" (thread: p1; running');

        const browserOnly = await buildChatTurnContext({ store, workspaceId: 'group-p', processId: 'orch', sendToConversationRuntime: runtime, browserOnly: true });
        expect(browserOnly.browserPrompt).not.toContain('Project threads');
    });

    describe('thread list across turns', () => {
        const now = Date.parse('2026-12-19T12:00:00.000Z');
        const row = (title: string, status = 'running') => ({
            title, processId: `p-${title}`, where: 'sandbox' as const, status, resolved: false,
            activityAt: new Date(now - 60_000).toISOString(),
        });
        const rows = Array.from({ length: 12 }, (_, i) => row(`Rust port piece ${i}`));
        const turn = (role: 'user' | 'assistant', turnIndex: number, extra: Record<string, unknown> = {}) =>
            ({ role, content: 'x', timestamp: new Date(now + turnIndex * 1000), turnIndex, timeline: [], ...extra }) as any;
        let store: ReturnType<typeof createMockProcessStore>;
        const addTurns = async (...turns: any[]) => {
            const proc = await store.getProcess('orch');
            await store.updateProcess('orch', { conversationTurns: [...(proc!.conversationTurns ?? []), ...turns] });
        };

        beforeEach(async () => {
            store = createMockProcessStore();
            await store.addProcess({
                id: 'orch', type: 'chat', status: 'running', startTime: new Date(now), promptPreview: 'p',
                conversationTurns: [turn('user', 0)], metadata: { type: 'chat', orchestrator: true },
            } as any);
        });

        it('sends the full list once, then only changes, and nothing when nothing changed', async () => {
            const first = await projectThreadsTurnDigest(store, 'orch', rows, true, now);
            expect(first.split('\n')).toHaveLength(13);
            expect(first).toContain('[Project threads right now');
            await addTurns(turn('assistant', 1), turn('user', 2));

            expect(await projectThreadsTurnDigest(store, 'orch', rows, true, now + 60_000)).toBe('');

            const changed = rows.map((r, i) => i === 4 ? { ...r, status: 'idle' } : r);
            const delta = await projectThreadsTurnDigest(store, 'orch', changed, true, now + 120_000);
            expect(delta.split('\n')).toEqual([
                expect.stringContaining('changed since the last list'),
                expect.stringContaining('"Rust port piece 4" (thread: p-Rust port piece 4; idle'),
            ]);
            expect(delta.length).toBeLessThan(first.length / 4);
            // The change was recorded: the same list again sends nothing.
            expect(await projectThreadsTurnDigest(store, 'orch', changed, true, now + 180_000)).toBe('');
        });

        it('sends the full list again after a compaction or when the session does not carry history', async () => {
            await projectThreadsTurnDigest(store, 'orch', rows, true, now);
            expect(await projectThreadsTurnDigest(store, 'orch', rows, false, now)).toContain('[Project threads right now');
            expect(await projectThreadsTurnDigest(store, 'orch', rows, true, now)).toBe('');

            await addTurns(turn('assistant', 1, { timeline: [{ type: 'compaction', timestamp: new Date(), compaction: { phase: 'completed' } }] }), turn('user', 2));
            expect(await projectThreadsTurnDigest(store, 'orch', rows, true, now)).toContain('[Project threads right now');
            expect(await projectThreadsTurnDigest(store, 'orch', rows, true, now)).toBe('');

            await store.updateProcess('orch', { metadata: { ...(await store.getProcess('orch'))!.metadata!,
                compaction: { state: 'completed', completedAt: new Date(now + 3_600_000).toISOString() } } as any });
            expect(await projectThreadsTurnDigest(store, 'orch', rows, true, now)).toContain('[Project threads right now');
        });

        it('falls back to the full list when the saved list cannot be used', async () => {
            const broken = { getProcess: vi.fn().mockRejectedValue(new Error('disk')) } as any;
            expect(await projectThreadsTurnDigest(broken, 'orch', rows, true, now)).toContain('[Project threads right now');
        });

        it('passes the session state through buildChatTurnContext', async () => {
            const runtime = {
                projectThreads: { start: vi.fn(), list: vi.fn().mockResolvedValue(rows.map((r, i) => ({
                    id: `th${i}`, title: r.title, state: 'started', chatStatus: 'running', processId: r.processId, parentProcessId: 'orch', activityAt: r.activityAt,
                }))) },
            };
            const ctxStore = Object.assign(store, { searchConversations: vi.fn(), getProcessSummaries: vi.fn().mockResolvedValue({ entries: [], total: 0 }) });
            const first = await buildChatTurnContext({ store: ctxStore, workspaceId: 'group-p', processId: 'orch', sendToConversationRuntime: runtime as any, sessionCarriesHistory: true });
            expect(first.browserPrompt).toContain('[Project threads right now');
            const second = await buildChatTurnContext({ store: ctxStore, workspaceId: 'group-p', processId: 'orch', sendToConversationRuntime: runtime as any, sessionCarriesHistory: true });
            expect(second.browserPrompt).toBe('');
            const rebuilt = await buildChatTurnContext({ store: ctxStore, workspaceId: 'group-p', processId: 'orch', sendToConversationRuntime: runtime as any });
            expect(rebuilt.browserPrompt).toContain('[Project threads right now');
        });
    });

    it('gives project threads the artifact tools and tells them to publish documents as artifacts', async () => {
        mockBuildChatToolBundle.mockReturnValue(makeBundleResult({ tools: [{ name: 'write_artifact' }], toolGuidance: '' }));
        const store = { ...makeStore(), getProcess: vi.fn().mockResolvedValue({ id: 't', metadata: {} }) };
        const ctx = await buildChatTurnContext({ store, workspaceId: 'sandbox-sb1', processId: 't' });
        expect(ctx.toolGuidance).toContain(PROJECT_ARTIFACT_GUIDANCE);
        // ...asks for a screenshot (or mock) of user-visible changes...
        expect(ctx.toolGuidance).toContain(UI_SCREENSHOT_GUIDANCE);
        // ...and lets them resolve themselves once their work is done.
        expect(ctx.tools.map(t => t.name)).toContain('set_thread_resolved');
        expect(ctx.toolGuidance).toContain(THREAD_RESOLVE_GUIDANCE);
    });

    it('tells project threads to keep their final reply (the thread result) short', async () => {
        mockBuildChatToolBundle.mockReturnValue(makeBundleResult({ tools: [], toolGuidance: '' }));
        const store = { ...makeStore(), getProcess: vi.fn().mockResolvedValue({ id: 't', metadata: {} }) };
        const sandbox = await buildChatTurnContext({ store, workspaceId: 'sandbox-sb1', processId: 't' });
        expect(sandbox.toolGuidance).toContain(THREAD_REPLY_GUIDANCE);
        const folder = await buildChatTurnContext({ store, workspaceId: 'group-p', processId: 't' });
        expect(folder.toolGuidance).toContain(THREAD_REPLY_GUIDANCE);
        expect(THREAD_REPLY_GUIDANCE).toContain('2-4 plain sentences');
        expect(THREAD_REPLY_GUIDANCE).toContain('PR link');
        expect(THREAD_REPLY_GUIDANCE).toMatch(/No headings or long bullet lists/);
        expect(THREAD_REPLY_GUIDANCE).toMatch(/asked for short updates/);
        expect(THREAD_REPLY_GUIDANCE).toContain('Say each thing once: never repeat what is done or what is left');
        // A blocker only in prose leaves the thread Idle; threads post it so the list shows Needs you.
        expect(sandbox.toolGuidance).toContain(THREAD_BLOCKED_GUIDANCE);
        expect(THREAD_BLOCKED_GUIDANCE).toContain('`ask_user`');
        expect(THREAD_BLOCKED_GUIDANCE).toContain('Needs you');
        // Chats outside projects keep their usual style.
        const plain = await buildChatTurnContext({ store: makeStore(), workspaceId: 'ws-repo', processId: 'c' });
        expect(plain.toolGuidance).not.toContain(THREAD_REPLY_GUIDANCE);
    });

    it('tells project threads their first message is their own task, and how to treat GUI-only tests', async () => {
        mockBuildChatToolBundle.mockReturnValue(makeBundleResult({ tools: [], toolGuidance: '' }));
        const store = { ...makeStore(), getProcess: vi.fn().mockResolvedValue({ id: 't', metadata: {} }) };
        for (const workspaceId of ['sandbox-sb1', 'group-p']) {
            const ctx = await buildChatTurnContext({ store, workspaceId, processId: 't' });
            expect(ctx.toolGuidance).toContain(THREAD_OWN_TASK_GUIDANCE);
            expect(ctx.toolGuidance).toContain(THREAD_TESTS_GUIDANCE);
        }
        // A task that says "start ..." or "run it on the MacBook" is still the thread's own work.
        expect(THREAD_OWN_TASK_GUIDANCE).toContain('do it yourself');
        expect(THREAD_OWN_TASK_GUIDANCE).toContain('Never send your own task back to the project chat');
        // A locked or headless host skips GUI-only suites instead of asking the user.
        expect(THREAD_TESTS_GUIDANCE).toContain('run the tests related to your change');
        expect(THREAD_TESTS_GUIDANCE).toContain('let CI cover them');
        expect(THREAD_TESTS_GUIDANCE).toContain('Never ask the user to unlock a screen or keep a display awake');
        expect(THREAD_TESTS_GUIDANCE).toContain('do not ask the user about them');
        expect(THREAD_TESTS_GUIDANCE).toContain('Open the PR anyway');
        expect(THREAD_TESTS_GUIDANCE).toContain('name each failing test');
        const plain = await buildChatTurnContext({ store: makeStore(), workspaceId: 'ws-repo', processId: 'c' });
        expect(plain.toolGuidance).not.toContain(THREAD_OWN_TASK_GUIDANCE);
        expect(plain.toolGuidance).not.toContain(THREAD_TESTS_GUIDANCE);
        expect(plain.toolGuidance).not.toContain(THREAD_CLEANUP_GUIDANCE);
    });

    it('tells project threads to clean up the simulators and other heavyweight things they created', async () => {
        mockBuildChatToolBundle.mockReturnValue(makeBundleResult({ tools: [], toolGuidance: '' }));
        const store = { ...makeStore(), getProcess: vi.fn().mockResolvedValue({ id: 't', metadata: {} }) };
        const sandbox = await buildChatTurnContext({ store, workspaceId: 'sandbox-sb1', processId: 't' });
        expect(sandbox.toolGuidance).toContain(THREAD_CLEANUP_GUIDANCE);
        expect(THREAD_CLEANUP_GUIDANCE).toContain('shut down and delete');
        expect(THREAD_CLEANUP_GUIDANCE).toContain('iOS simulators');
        expect(THREAD_CLEANUP_GUIDANCE).toContain('Never touch ones you did not create');
    });

    it('tells project threads to work through a large task in slices until the user\'s done criteria are met', async () => {
        mockBuildChatToolBundle.mockReturnValue(makeBundleResult({ tools: [], toolGuidance: '' }));
        const store = { ...makeStore(), getProcess: vi.fn().mockResolvedValue({ id: 't', metadata: {} }) };
        const sandbox = await buildChatTurnContext({ store, workspaceId: 'sandbox-sb1', processId: 't' });
        expect(sandbox.toolGuidance).toContain(THREAD_SLICES_GUIDANCE);
        const folder = await buildChatTurnContext({ store, workspaceId: 'group-p', processId: 't' });
        expect(folder.toolGuidance).toContain(THREAD_SLICES_GUIDANCE);
        expect(THREAD_SLICES_GUIDANCE).toContain('keep going until the user\'s own done criteria are met');
        expect(THREAD_SLICES_GUIDANCE).toContain('one slice is not the result');
        // Next slice: fresh branch in the same checkout, no new sandbox or worktree.
        expect(THREAD_SLICES_GUIDANCE).toContain('git switch -c <new branch> origin/<default branch>');
        expect(THREAD_SLICES_GUIDANCE).toContain('do not ask the user about it or for a new sandbox');
        expect(THREAD_SLICES_GUIDANCE).toContain('Do not add a git worktree per slice');
        expect(THREAD_SLICES_GUIDANCE).toContain('base every PR on the default branch, never on another open PR\'s branch');
        expect(THREAD_SLICES_GUIDANCE).toContain('open its PR only after the previous one merged');
        expect(THREAD_SLICES_GUIDANCE).not.toContain('stacked on the previous slice');
        expect(THREAD_SLICES_GUIDANCE).toContain('in a repo with a .gitmodules, run `git submodule update --init --recursive`');
        expect(THREAD_SLICES_GUIDANCE).toContain('A small machine, slow builds or a long session are not reasons to stop');
        expect(THREAD_SLICES_GUIDANCE).toContain('Never push a new slice onto a PR that is already open');
        expect(THREAD_SLICES_GUIDANCE).toContain('update its title and description');
        expect(THREAD_SLICES_GUIDANCE).toContain('A message that reaches you mid-turn comes before the next slice');
        expect(THREAD_SLICES_GUIDANCE).toContain('only when you are truly blocked or the user must decide something');
        const plain = await buildChatTurnContext({ store: makeStore(), workspaceId: 'ws-repo', processId: 'c' });
        expect(plain.toolGuidance).not.toContain(THREAD_SLICES_GUIDANCE);
    });

    it('marks a project-folder thread so it reaches its project chat instead of starting threads', async () => {
        mockReadRepoGroup.mockReturnValue({ name: 'P', members: [], orchestratorProcessId: 'queue_orch' });
        const store = { ...makeStore(), getProcess: vi.fn().mockResolvedValue({ id: 't', metadata: {} }) };
        await buildChatTurnContext({ store, workspaceId: 'group-p', processId: 't', dataDir: '/data' });
        const projectThread = mockBuildChatToolBundle.mock.calls[0][0].projectThread;
        expect(projectThread.projectChat()).toBe('queue_orch');
        expect(mockReadRepoGroup).toHaveBeenCalledWith('/data', 'group-p');
    });

    it('gives a sandbox thread hosted for another server no project chat here', async () => {
        const store = { ...makeStore(), getProcess: vi.fn().mockResolvedValue({ id: 't', metadata: {} }) };
        await buildChatTurnContext({ store, workspaceId: 'sandbox-sb1', processId: 't', dataDir: '/data' });
        expect(mockBuildChatToolBundle.mock.calls[0][0].projectThread.projectChat()).toBeUndefined();
        expect(mockBuildChatToolBundle.mock.calls[0][0].projectThread).not.toHaveProperty('projectId');
    });

    it('sends a hosted sandbox thread\'s messages to its project\'s server over the peer channel', async () => {
        const send = vi.fn(() => 'id');
        const store = { ...makeStore(), getProcess: vi.fn().mockResolvedValue({ id: 't', title: 'Port git', metadata: {} }) };
        await buildChatTurnContext({ store, workspaceId: 'sandbox-sb1', processId: 't', dataDir: '/data', sendToConversationRuntime: { peers: { send } } });
        await mockBuildChatToolBundle.mock.calls[0][0].projectThread.toOrigin('project', 'Need a hand');
        expect(send).toHaveBeenCalledExactlyOnceWith('home-server', 'thread.message', {
            project: 'group-p', sandboxId: 'sb1', target: 'project', content: 'Need a hand', from: { chatId: 't', title: 'Port git' },
        });
        // This server's own sandboxes and folders deliver here.
        await buildChatTurnContext({ store, workspaceId: 'sandbox-own', processId: 't', dataDir: '/data', sendToConversationRuntime: { peers: { send } } });
        expect(mockBuildChatToolBundle.mock.calls[1][0].projectThread).not.toHaveProperty('toOrigin');
    });

    it('names the project of a thread in this server\'s own sandbox or folders, so it reaches sibling threads anywhere', async () => {
        mockReadRepoGroup.mockReturnValue({ name: 'P', members: [], orchestratorProcessId: 'queue_orch' });
        const store = { ...makeStore(), getProcess: vi.fn().mockResolvedValue({ id: 't', metadata: {} }) };
        await buildChatTurnContext({ store, workspaceId: 'sandbox-own', processId: 't', dataDir: '/data' });
        await buildChatTurnContext({ store, workspaceId: 'group-p', processId: 't', dataDir: '/data' });
        for (const [args] of mockBuildChatToolBundle.mock.calls) {
            expect(args.projectThread).toMatchObject({ projectId: 'group-p' });
            expect(args.projectThread.projectChat()).toBe('queue_orch');
        }
    });

    it('does not mark the project chat itself or chats outside projects as threads', async () => {
        const orch = { ...makeStore(), getProcess: vi.fn().mockResolvedValue({ id: 'orch', metadata: { orchestrator: true } }) };
        await buildChatTurnContext({ store: orch, workspaceId: 'group-p', processId: 'orch' });
        await buildChatTurnContext({ store: makeStore(), workspaceId: 'ws-repo', processId: 'c' });
        expect(mockBuildChatToolBundle.mock.calls[0][0]).not.toHaveProperty('projectThread');
        expect(mockBuildChatToolBundle.mock.calls[1][0]).not.toHaveProperty('projectThread');
    });

    it('gives the project artifact guidance only to project chats', async () => {
        mockBuildChatToolBundle.mockReturnValue(makeBundleResult({ tools: [{ name: 'write_artifact' }], toolGuidance: '' }));
        const ctx = await buildChatTurnContext({ store: makeStore(), workspaceId: 'ws-repo', processId: 'c' });
        expect(ctx.toolGuidance).not.toContain(PROJECT_ARTIFACT_GUIDANCE);
        expect(ctx.toolGuidance).not.toContain(UI_SCREENSHOT_GUIDANCE);
    });

    it('leaves an ordinary Sentinel chat\'s tools alone', async () => {
        const store = { ...makeStore(), getProcess: vi.fn().mockResolvedValue({ id: 's', metadata: { mode: 'sentinel' } }) };
        const ctx = await buildChatTurnContext({
            store, workspaceId: 'group-p', processId: 's',
            sendToConversationRuntime: { projectInstructions: { read: vi.fn(), write: vi.fn() }, projectMembership: { addMember: vi.fn(), addFolder: vi.fn(), addRepo: vi.fn() } },
        });
        expect(ctx.excludedTools).toEqual([]);
        expect(ctx.orchestrator).toBe(false);
        expect(ctx.tools.map(t => t.name)).not.toContain('update_project_instructions');
        expect(ctx.tools.map(t => t.name)).not.toContain('add_project_repo');
        expect(ctx.tools.map(t => t.name)).not.toContain('project_threads');
    });

    it('forwards the server canvas extension capability unchanged to the tool bundle', async () => {
        const canvasExtensionRuntime = { config: vi.fn() } as any;
        await buildChatTurnContext({
            store: makeStore(), workspaceId: 'fixture-ws', canvasExtensionRuntime,
        });
        expect(mockBuildChatToolBundle.mock.calls[0][0].canvasExtensionRuntime).toBe(canvasExtensionRuntime);
    });

    it('releases turn resources if catalog discovery fails', async () => {
        const failure = new Error('Discovery unavailable');
        const close = vi.fn();
        mockBuildChatToolBundle.mockReturnValue(makeBundleResult({
            tools: [{ name: 'manage_canvas' }], mcpScope: { close },
        }));
        await expect(buildChatTurnContext({
            store: makeStore(), dataDir: '/mock/data', workspaceId: 'fixture-ws',
            canvasExtensionRuntime: { config: () => { throw failure; } } as any,
        })).rejects.toBe(failure);
        expect(close).toHaveBeenCalledOnce();
    });

    it('forwards the host Kusto runtime unchanged to the tool bundle', async () => {
        const kustoRuntime = {
            getEnabled: () => true,
            clientFactory: vi.fn(() => ({ execute: async () => ({ primaryResults: [] }) })),
        };
        await buildChatTurnContext({
            store: makeStore(), workspaceId: 'fixture-ws', kustoRuntime,
        });
        expect(mockBuildChatToolBundle.mock.calls[0][0].kustoRuntime).toBe(kustoRuntime);
    });

    it('returns empty excludedTools outside a PR outcome review', async () => {
        const ctx = await buildChatTurnContext({
            dataDir: '/data',
            store: makeStore(),
            workspaceId: 'ws-1',
        });

        expect(ctx.excludedTools).toEqual([]);
    });

    it('dispose() closes the script MCP scope and is safe to call twice', async () => {
        const close = vi.fn();
        mockBuildChatToolBundle.mockReturnValue(makeBundleResult({ mcpScope: { close } }));
        const ctx = await buildChatTurnContext({
            dataDir: '/data',
            store: makeStore(),
            workspaceId: 'ws-1',
        });

        ctx.dispose();
        expect(close).toHaveBeenCalled();
        expect(() => ctx.dispose()).not.toThrow();
    });

    // -------------------------------------------------------------------------
    // Tool bundle passthrough
    // -------------------------------------------------------------------------

    it('forwards tools from the tool bundle', async () => {
        mockBuildChatToolBundle.mockReturnValue(makeBundleResult({
            tools: [{ name: 'search_conversations' }, { name: 'tavily_web_search' }],
        }));

        const ctx = await buildChatTurnContext({
            store: makeStore(),
        });

        expect(ctx.tools.map(t => t.name)).toContain('search_conversations');
        expect(ctx.tools.map(t => t.name)).toContain('tavily_web_search');
    });

    it('forwards toolGuidance from the tool bundle', async () => {
        mockBuildChatToolBundle.mockReturnValue(makeBundleResult({
            toolGuidance: 'custom tool guidance prose',
        }));

        const ctx = await buildChatTurnContext({
            store: makeStore(),
        });

        expect(ctx.toolGuidance).toBe('custom tool guidance prose');
    });

    it('forwards askUser handles when present', async () => {
        mockBuildChatToolBundle.mockReturnValue(makeBundleResult({
            askUser: mockAskUserAddon,
        }));

        const ctx = await buildChatTurnContext({
            store: makeStore(),
            askUser: {
                enabled: true,
                deps: {
                    emitQuestions: vi.fn(),
                    computeTurnIndex: () => 0,
                },
            },
        });

        expect(ctx.askUser).toBe(mockAskUserAddon);
    });

    it('askUser is undefined when not configured', async () => {
        mockBuildChatToolBundle.mockReturnValue(makeBundleResult({ askUser: undefined }));

        const ctx = await buildChatTurnContext({
            store: makeStore(),
        });

        expect(ctx.askUser).toBeUndefined();
    });

    // -------------------------------------------------------------------------
    // buildChatToolBundle options passthrough
    // -------------------------------------------------------------------------

    it('passes all input options through to buildChatToolBundle', async () => {
        const store = makeStore();
        const scheduleWakeup = { executor: {} as any, processId: 'p', resolveWorkspaceId: vi.fn(), enqueueWakeup: vi.fn() };
        const cronTools = { store: {} as any, executor: {} as any, processId: 'p', resolveWorkspaceId: vi.fn() };

        await buildChatTurnContext({
            dataDir: '/d',
            store,
            workspaceId: 'ws-2',
            processId: 'proc-2',
            followUpSuggestions: { enabled: true, count: 3 },
            scheduleWakeup,
            cronTools,
            excludeTools: ['some_tool'],
        });

        expect(mockBuildChatToolBundle).toHaveBeenCalledWith(
            expect.objectContaining({
                dataDir: '/d',
                store,
                workspaceId: 'ws-2',
                processId: 'proc-2',
                followUpSuggestions: { enabled: true, count: 3 },
                scheduleWakeup,
                cronTools,
                excludeTools: ['some_tool'],
            }),
        );
    });

    // -------------------------------------------------------------------------
    // send_to_conversation enqueue capability passthrough (AC-02 Part 2)
    // -------------------------------------------------------------------------

    it('forwards the enqueueChat capability through to buildChatToolBundle', async () => {
        const enqueueChat = vi.fn();

        await buildChatTurnContext({
            store: makeStore(),
            workspaceId: 'ws-1',
            enqueueChat,
        });

        expect(mockBuildChatToolBundle).toHaveBeenCalledWith(
            expect.objectContaining({ enqueueChat }),
        );
    });

    it('passes enqueueChat: undefined when the capability is absent', async () => {
        await buildChatTurnContext({
            store: makeStore(),
            workspaceId: 'ws-1',
        });

        expect(mockBuildChatToolBundle).toHaveBeenCalledWith(
            expect.objectContaining({ enqueueChat: undefined }),
        );
    });
});
