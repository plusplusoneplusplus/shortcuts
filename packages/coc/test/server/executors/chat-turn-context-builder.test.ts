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
import { buildChatTurnContext, PROJECT_ARTIFACT_GUIDANCE, UI_SCREENSHOT_GUIDANCE } from '../../../src/server/executors/chat-turn-context-builder';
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
    isToolScriptingMcpEnabled: () => false,
}));

const mockReadRepoGroup = vi.fn();
vi.mock('../../../src/server/workspaces/repo-group-workspace', async importOriginal => ({
    ...(await importOriginal<typeof import('../../../src/server/workspaces/repo-group-workspace')>()),
    readRepoGroup: (...args: any[]) => mockReadRepoGroup(...args),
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

    it('treats native PR outcome review as a per-turn hard tool restriction', async () => {
        const ctx = await buildChatTurnContext({
            store: makeStore(), workspaceId: 'owner', processId: 'sentinel',
            sentinelPrOutcomeReview: true,
        });
        expect(mockBuildChatToolBundle.mock.calls[0][0].sentinelPrOutcomeReview).toBe(true);
        expect(ctx.excludedTools).toEqual(expect.arrayContaining(['bash', 'powershell', 'create', 'edit', 'apply_patch', 'task']));
    });

    it('takes write tools away from a project orchestrator and adds project_threads', async () => {
        mockBuildChatToolBundle.mockReturnValueOnce(makeBundleResult({ tools: [{ name: 'ask_user' }] }));
        const store = { ...makeStore(), getProcess: vi.fn().mockResolvedValue({ id: 'orch', metadata: { orchestrator: true } }) };
        const list = vi.fn().mockResolvedValue([]);
        const ctx = await buildChatTurnContext({
            store, workspaceId: 'group-p', processId: 'orch', excludeTools: ['tavily_web_search'],
            sendToConversationRuntime: {
                projectThreads: { start: vi.fn(), list }, projectInstructions: { read: vi.fn(), write: vi.fn() },
                projectMembership: { addMember: vi.fn() },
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
            projectMembership: { addMember: vi.fn() },
        };
        const ctx = await buildChatTurnContext({ store, workspaceId: 'group-p', processId: 'orch', sendToConversationRuntime: runtime });
        expect(ctx.browserPrompt).toContain('[Project threads right now');
        expect(ctx.browserPrompt).toContain('"Fix Safari export button" (thread: p1; running');

        const browserOnly = await buildChatTurnContext({ store, workspaceId: 'group-p', processId: 'orch', sendToConversationRuntime: runtime, browserOnly: true });
        expect(browserOnly.browserPrompt).not.toContain('Project threads');
    });

    it('gives project threads the artifact tools and tells them to publish documents as artifacts', async () => {
        mockBuildChatToolBundle.mockReturnValue(makeBundleResult({ tools: [{ name: 'write_artifact' }], toolGuidance: '' }));
        const store = { ...makeStore(), getProcess: vi.fn().mockResolvedValue({ id: 't', metadata: {} }) };
        const ctx = await buildChatTurnContext({ store, workspaceId: 'sandbox-sb1', processId: 't' });
        expect(mockBuildChatToolBundle.mock.calls[0][0].canvasToolsEnabled).toBe(true);
        expect(ctx.toolGuidance).toContain(PROJECT_ARTIFACT_GUIDANCE);
        // ...asks for a screenshot (or mock) of user-visible changes...
        expect(ctx.toolGuidance).toContain(UI_SCREENSHOT_GUIDANCE);
        // ...and lets them resolve themselves once their work is done.
        expect(ctx.tools.map(t => t.name)).toContain('set_thread_resolved');
        expect(ctx.toolGuidance).toContain(THREAD_RESOLVE_GUIDANCE);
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
    });

    it('does not mark the project chat itself or chats outside projects as threads', async () => {
        const orch = { ...makeStore(), getProcess: vi.fn().mockResolvedValue({ id: 'orch', metadata: { orchestrator: true } }) };
        await buildChatTurnContext({ store: orch, workspaceId: 'group-p', processId: 'orch' });
        await buildChatTurnContext({ store: makeStore(), workspaceId: 'ws-repo', processId: 'c' });
        expect(mockBuildChatToolBundle.mock.calls[0][0]).not.toHaveProperty('projectThread');
        expect(mockBuildChatToolBundle.mock.calls[1][0]).not.toHaveProperty('projectThread');
    });

    it('leaves the Artifacts setting in charge outside projects', async () => {
        mockBuildChatToolBundle.mockReturnValue(makeBundleResult({ tools: [{ name: 'write_artifact' }], toolGuidance: '' }));
        const ctx = await buildChatTurnContext({ store: makeStore(), workspaceId: 'ws-repo', processId: 'c' });
        expect(mockBuildChatToolBundle.mock.calls[0][0]).not.toHaveProperty('canvasToolsEnabled');
        expect(ctx.toolGuidance).not.toContain(PROJECT_ARTIFACT_GUIDANCE);
        expect(ctx.toolGuidance).not.toContain(UI_SCREENSHOT_GUIDANCE);
    });

    it('leaves an ordinary Sentinel chat\'s tools alone', async () => {
        const store = { ...makeStore(), getProcess: vi.fn().mockResolvedValue({ id: 's', metadata: { mode: 'sentinel' } }) };
        const ctx = await buildChatTurnContext({
            store, workspaceId: 'group-p', processId: 's',
            sendToConversationRuntime: { projectInstructions: { read: vi.fn(), write: vi.fn() }, projectMembership: { addMember: vi.fn() } },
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
