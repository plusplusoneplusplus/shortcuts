/**
 * Unit tests for App.tsx — bootstrap, review-dialog lifecycle,
 * WebSocket event dispatch, and connection-lost toast.
 *
 * WS notification-dispatch deduplication tests live in
 * AppNotificationWiring.test.tsx.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, act, waitFor, screen } from '@testing-library/react';

// ── Captured hook callbacks ──────────────────────────────────────

let capturedOnMessage: ((msg: any, baseUrl?: string) => void) | null = null;
let capturedOnConnect: (() => void) | null = null;
let mockWsStatus: 'open' | 'closed' | 'connecting' = 'open';
const mockWsConnect = vi.fn();

vi.mock('../src/react/hooks/useWebSocket', () => ({
    useWebSocket: ({ onMessage, onConnect }: any) => {
        capturedOnMessage = onMessage;
        capturedOnConnect = onConnect;
        return { status: mockWsStatus, connect: mockWsConnect, disconnect: vi.fn() };
    },
}));

// ── Bootstrap: user preferences (SettingService, USER scope) ─────────

const mockGetUserPreferences = vi.fn();
vi.mock('../src/react/api/settings', () => ({
    getUserPreferences: (...args: any[]) => mockGetUserPreferences(...args),
}));

// Other mounted hooks also read user preferences, so tests set a persistent
// `mockResolvedValue` rather than queueing one-shot answers.
// The What's New modal issues its own GET /api/whats-new on mount. Left real, it
// would consume one-shot mock answers,
// so it is stubbed with a marker that the mount test below asserts on instead.
vi.mock('../src/react/whats-new/WhatsNewModal', () => ({
    WhatsNewModal: () => <div data-testid="whats-new-modal-stub" />,
}));

const mockQueueList = vi.fn();
const mockModelsList = vi.fn();
const mockAgentProviderModelsList = vi.fn();
const mockReportActiveWorkspace = vi.fn();
const mockRemoteReportActiveWorkspace = vi.fn();
vi.mock('../src/react/api/cocClient', () => ({
    getSpaCocClientErrorMessage: (_error: unknown, fallback: string) => fallback,
    getCocClientFor: (baseUrl?: string) => ({
        options: { baseUrl: baseUrl ?? '' },
        workspaces: {
            reportActiveWorkspace: (body: unknown) => mockRemoteReportActiveWorkspace(baseUrl, body),
        },
    }),
    getSpaCocClient: () => ({
        agentProviders: {
            listModels: mockAgentProviderModelsList,
        },
        models: {
            list: mockModelsList,
        },
        queue: {
            list: mockQueueList,
        },
        workspaces: {
            reportActiveWorkspace: mockReportActiveWorkspace,
        },
    }),
}));

// ── Contexts ─────────────────────────────────────────────────────

const mockAppDispatch = vi.fn();
let mockAppState: Record<string, any> = {};

vi.mock('../src/react/contexts/AppContext', () => ({
    AppProvider: ({ children }: any) => children,
    useApp: () => ({ state: mockAppState, dispatch: mockAppDispatch }),
}));

const mockQueueDispatch = vi.fn();
vi.mock('../src/react/contexts/QueueContext', () => ({
    QueueProvider: ({ children }: any) => children,
    useQueue: () => ({
        state: { queued: [], running: [], history: [], showScriptDialog: false },
        dispatch: mockQueueDispatch,
    }),
}));

const mockAddNotification = vi.fn();
vi.mock('../src/react/contexts/NotificationContext', () => ({
    NotificationProvider: ({ children }: any) => children,
    useNotifications: () => ({
        notifications: [],
        unreadCount: 0,
        addNotification: mockAddNotification,
        markAllRead: vi.fn(),
        clearAll: vi.fn(),
    }),
}));

vi.mock('../src/react/contexts/ReposContext', () => ({
    ReposProvider: ({ children }: any) => children,
    useRepos: () => ({ repos: [], unseenCounts: {}, fetchRepos: vi.fn(), loading: false }),
    useReposOptional: () => null,
}));

// Remote-server workspaces reach App's markdown-review handler (which renders
// ABOVE ReposProvider) through the aggregation snapshot, not the repos context.
const mockRemoteWorkspaces: { current: any[] } = { current: [] };
vi.mock('../src/react/repos/remoteWorkspaceAggregation', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return { ...actual, getRemoteWorkspacesSnapshot: () => mockRemoteWorkspaces.current };
});

vi.mock('../src/react/contexts/ToastContext', () => ({
    ToastProvider: ({ children }: any) => children,
}));

vi.mock('../src/react/contexts/MinimizedDialogsContext', () => ({
    MinimizedDialogsProvider: ({ children }: any) => children,
    useMinimizedDialog: vi.fn(),
    MinimizedDialogsTray: () => null,
}));

vi.mock('../src/react/contexts/PopOutContext', () => ({
    PopOutProvider: ({ children }: any) => children,
}));

vi.mock('../src/react/contexts/FloatingChatsContext', () => ({
    FloatingChatsProvider: ({ children }: any) => children,
}));

vi.mock('../src/react/layout/ThemeProvider', () => ({
    ThemeProvider: ({ children }: any) => children,
}));

vi.mock('../src/react/layout/TopBar', () => ({
    TopBar: () => null,
}));

vi.mock('../src/react/layout/GlobalStatusDock', () => ({
    GlobalStatusDock: () => null,
}));

vi.mock('../src/react/layout/BottomNav', () => ({
    BottomNav: () => null,
}));

vi.mock('../src/react/layout/Router', () => ({
    Router: () => null,
}));

vi.mock('../src/react/layout/FloatingChatManager', () => ({
    FloatingChatManager: () => null,
}));

// Capture MarkdownReviewDialog props to assert on review-dialog state.
let capturedReviewProps: Record<string, any> | null = null;
vi.mock('../src/react/processes/MarkdownReviewDialog', () => ({
    MarkdownReviewDialog: (props: any) => {
        capturedReviewProps = props;
        return null;
    },
}));

vi.mock('../src/react/queue/EnqueueDialog', () => ({
    EnqueueDialog: () => null,
}));

const mockAddToast = vi.fn();
vi.mock('../src/react/ui', () => ({
    ToastContainer: () => null,
    useToast: () => ({ toasts: [], addToast: mockAddToast, removeToast: vi.fn() }),
}));

let mockProjectsShellEnabled = false;
vi.mock('../src/react/hooks/feature-flags/useProjectsShellEnabled', () => ({
    useProjectsShellEnabled: () => mockProjectsShellEnabled,
}));
vi.mock('../src/react/features/projects-shell/ProjectsShell', () => ({
    ProjectsShell: () => <div data-testid="projects-shell-stub" />,
}));

// ── Import App after all mocks ───────────────────────────────────

import { App } from '../src/react/App';
import { registerCloneBaseUrls, resetCloneRegistryForTests } from '../src/react/repos/cloneRegistry';
import { buildRemoteCloneKey } from '../src/react/repos/cloneIdentity';

// ── Shared helpers ───────────────────────────────────────────────

function makeAppState(overrides: Record<string, any> = {}): Record<string, any> {
    return {
        activeTab: 'repos',
        workspaces: [],
        wsStatus: 'open',
        reposSidebarCollapsed: false,
        hasSeenWelcome: false,
        preferencesLoaded: false,
        preferencesLoadFailed: false,
        ...overrides,
    };
}

// ── Bootstrap tests ──────────────────────────────────────────────

describe('App bootstrap', () => {
    beforeEach(() => {
        capturedOnMessage = null;
        capturedOnConnect = null;
        capturedReviewProps = null;
        mockWsStatus = 'open';
        mockAppState = makeAppState();
        mockAppDispatch.mockClear();
        mockQueueDispatch.mockClear();
        mockAddNotification.mockClear();
        mockAddToast.mockClear();
        mockGetUserPreferences.mockReset();
        mockGetUserPreferences.mockResolvedValue({});
        mockWsConnect.mockClear();
        mockQueueList.mockReset();
        mockQueueList.mockResolvedValue({ queued: [], running: [] });
        mockModelsList.mockReset();
        mockModelsList.mockResolvedValue([]);
        mockAgentProviderModelsList.mockReset();
        mockAgentProviderModelsList.mockResolvedValue({ models: [] });
        mockReportActiveWorkspace.mockReset();
        mockReportActiveWorkspace.mockResolvedValue({ activeWorkspaceIds: [], clients: [] });
    });

    it('mounts the What\u2019s New modal at the app root', async () => {
        render(<App />);

        await waitFor(() => expect(screen.getByTestId('whats-new-modal-stub')).toBeTruthy());
    });

    it('fetches /preferences on mount and dispatches SET_WELCOME_PREFERENCES', async () => {
        mockGetUserPreferences.mockResolvedValue({
            hasSeenWelcome: true,
            onboardingProgress: { step1: true },
            dismissedTips: ['tip1'],
        });

        render(<App />);

        await waitFor(() => expect(mockGetUserPreferences).toHaveBeenCalled());

        expect(mockAppDispatch).toHaveBeenCalledWith({
            type: 'SET_WELCOME_PREFERENCES',
            payload: {
                hasSeenWelcome: true,
                onboardingProgress: { step1: true },
                dismissedTips: ['tip1'],
            },
        });
    });

    it('dispatches SET_REPOS_SIDEBAR_COLLAPSED and writes localStorage when reposSidebarCollapsed is boolean', async () => {
        const spy = vi.spyOn(Storage.prototype, 'setItem');
        mockGetUserPreferences.mockResolvedValue({ reposSidebarCollapsed: true });

        render(<App />);

        await waitFor(() =>
            expect(mockAppDispatch).toHaveBeenCalledWith({
                type: 'SET_REPOS_SIDEBAR_COLLAPSED',
                value: true,
            }),
        );

        expect(spy).toHaveBeenCalledWith('coc-repos-sidebar-collapsed', 'true');
        spy.mockRestore();
    });

    it('dispatches SET_WELCOME_PREFERENCES for an empty successful preferences response', async () => {
        mockGetUserPreferences.mockResolvedValue({});

        render(<App />);

        await waitFor(() =>
            expect(mockAppDispatch).toHaveBeenCalledWith({
                type: 'SET_WELCOME_PREFERENCES',
                payload: {
                    hasSeenWelcome: undefined,
                    onboardingProgress: undefined,
                    dismissedTips: undefined,
                    activityFilters: undefined,
                },
            }),
        );
    });

    it('dispatches SET_PREFERENCES_LOAD_FAILED when /preferences returns null so UI does not stall', async () => {
        mockGetUserPreferences.mockResolvedValue(null);

        render(<App />);

        await waitFor(() =>
            expect(mockAppDispatch).toHaveBeenCalledWith({
                type: 'SET_PREFERENCES_LOAD_FAILED',
            }),
        );
    });

    it('dispatches SET_PREFERENCES_LOAD_FAILED on network failure so UI does not stall', async () => {
        mockGetUserPreferences.mockRejectedValue(new Error('network failure'));

        render(<App />);

        await waitFor(() =>
            expect(mockAppDispatch).toHaveBeenCalledWith({
                type: 'SET_PREFERENCES_LOAD_FAILED',
            }),
        );
    });

    it('calls WebSocket connect after preferences fetch succeeds', async () => {
        mockGetUserPreferences.mockResolvedValue({ hasSeenWelcome: false });

        render(<App />);

        await waitFor(() => expect(mockWsConnect).toHaveBeenCalled());
    });

    it('calls WebSocket connect even when preferences fetch fails', async () => {
        mockGetUserPreferences.mockRejectedValue(new Error('network failure'));

        render(<App />);

        await waitFor(() => expect(mockWsConnect).toHaveBeenCalled());
    });

    it('refreshes welcome preferences when WebSocket reconnects after server restart', async () => {
        mockGetUserPreferences.mockResolvedValue({
            hasSeenWelcome: true,
            onboardingProgress: { hasCompletedTour: false },
            dismissedTips: [],
        });

        render(<App />);

        await waitFor(() =>
            expect(mockAppDispatch).toHaveBeenCalledWith({
                type: 'SET_WELCOME_PREFERENCES',
                payload: {
                    hasSeenWelcome: true,
                    onboardingProgress: { hasCompletedTour: false },
                    dismissedTips: [],
                    activityFilters: undefined,
                },
            }),
        );

        const readsBeforeReconnect = mockGetUserPreferences.mock.calls.length;
        mockGetUserPreferences.mockResolvedValue({
            hasSeenWelcome: true,
            onboardingProgress: { hasCompletedTour: true },
            dismissedTips: [],
        });
        await act(async () => {
            await capturedOnConnect?.();
        });

        expect(mockGetUserPreferences.mock.calls.length).toBeGreaterThan(readsBeforeReconnect);
        expect(mockAppDispatch).toHaveBeenCalledWith({
            type: 'SET_WELCOME_PREFERENCES',
            payload: {
                hasSeenWelcome: true,
                onboardingProgress: { hasCompletedTour: true },
                dismissedTips: [],
                activityFilters: undefined,
            },
        });
    });

    it('reports the selected dashboard workspace on mount and workspace changes', async () => {
        mockAppState = makeAppState({ selectedRepoId: 'ws-one' });
        const { rerender } = render(<App />);

        await waitFor(() =>
            expect(mockReportActiveWorkspace).toHaveBeenCalledWith({
                clientId: expect.any(String),
                workspaceId: 'ws-one',
            }),
        );
        const clientId = mockReportActiveWorkspace.mock.calls[0][0].clientId;

        mockAppState = makeAppState({ selectedRepoId: 'ws-two' });
        rerender(<App />);

        await waitFor(() =>
            expect(mockReportActiveWorkspace).toHaveBeenCalledWith({
                clientId,
                workspaceId: 'ws-two',
            }),
        );
    });

    it('reports a remote selection to its server by the remote workspace id', async () => {
        mockRemoteReportActiveWorkspace.mockReset();
        mockRemoteReportActiveWorkspace.mockResolvedValue({ activeWorkspaceIds: [], clients: [] });
        registerCloneBaseUrls([{ workspaceId: 'ws-abc', serverId: 'srv-1', baseUrl: 'http://remote.test' }]);
        try {
            mockAppState = makeAppState({ selectedRepoId: buildRemoteCloneKey('srv-1', 'ws-abc') });
            render(<App />);

            await waitFor(() =>
                expect(mockRemoteReportActiveWorkspace).toHaveBeenCalledWith('http://remote.test', {
                    clientId: expect.any(String),
                    workspaceId: 'ws-abc',
                }),
            );
            expect(mockReportActiveWorkspace).not.toHaveBeenCalled();
        } finally {
            resetCloneRegistryForTests();
        }
    });

    it('on a cold load of a remote selection, waits for its server and then reports there', async () => {
        mockRemoteReportActiveWorkspace.mockReset();
        mockRemoteReportActiveWorkspace.mockResolvedValue({ activeWorkspaceIds: [], clients: [] });
        resetCloneRegistryForTests();
        try {
            mockAppState = makeAppState({ selectedRepoId: buildRemoteCloneKey('srv-1', 'ws-abc') });
            render(<App />);

            // Not registered yet: nothing goes to this server under the remote id.
            await act(async () => { await Promise.resolve(); });
            expect(mockReportActiveWorkspace).not.toHaveBeenCalled();
            expect(mockRemoteReportActiveWorkspace).not.toHaveBeenCalled();

            act(() => {
                registerCloneBaseUrls([{ workspaceId: 'ws-abc', serverId: 'srv-1', baseUrl: 'http://remote.test' }]);
            });
            await waitFor(() =>
                expect(mockRemoteReportActiveWorkspace).toHaveBeenCalledWith('http://remote.test', {
                    clientId: expect.any(String),
                    workspaceId: 'ws-abc',
                }),
            );
            expect(mockReportActiveWorkspace).not.toHaveBeenCalled();
        } finally {
            resetCloneRegistryForTests();
        }
    });

    it('reports the project open in the Projects look, which routes from the hash', async () => {
        mockProjectsShellEnabled = true;
        try {
            // A stale classic selection must not win over the Projects route.
            mockAppState = makeAppState({ selectedRepoId: 'ws-stale' });
            window.location.hash = '#repos/ws-one/chats';
            render(<App />);

            await waitFor(() =>
                expect(mockReportActiveWorkspace).toHaveBeenCalledWith({ clientId: expect.any(String), workspaceId: 'ws-one' }),
            );

            mockReportActiveWorkspace.mockClear();
            act(() => {
                window.location.hash = '#repos/ws-two/project';
                window.dispatchEvent(new HashChangeEvent('hashchange'));
            });
            await waitFor(() =>
                expect(mockReportActiveWorkspace).toHaveBeenCalledWith({ clientId: expect.any(String), workspaceId: 'ws-two' }),
            );

            mockReportActiveWorkspace.mockClear();
            act(() => {
                window.location.hash = '#inbox';
                window.dispatchEvent(new HashChangeEvent('hashchange'));
            });
            await waitFor(() =>
                expect(mockReportActiveWorkspace).toHaveBeenCalledWith({ clientId: expect.any(String), workspaceId: null }),
            );
            expect(mockReportActiveWorkspace).not.toHaveBeenCalledWith(expect.objectContaining({ workspaceId: 'ws-stale' }));
        } finally {
            mockProjectsShellEnabled = false;
            window.location.hash = '';
        }
    });

    it('reports null when no dashboard workspace is selected', async () => {
        mockAppState = makeAppState({ selectedRepoId: null });

        render(<App />);

        await waitFor(() =>
            expect(mockReportActiveWorkspace).toHaveBeenCalledWith({
                clientId: expect.any(String),
                workspaceId: null,
            }),
        );
    });
});

// ── WebSocket event → context dispatch ──────────────────────────

describe('App WebSocket events dispatch to correct context slice', () => {
    beforeEach(() => {
        capturedOnMessage = null;
        mockWsStatus = 'open';
        mockAppState = makeAppState();
        mockAppDispatch.mockClear();
        mockQueueDispatch.mockClear();
        mockAddNotification.mockClear();
        mockGetUserPreferences.mockResolvedValue(null);
        mockQueueList.mockReset();
        mockQueueList.mockResolvedValue({ queued: [], running: [] });
        mockModelsList.mockReset();
        mockModelsList.mockResolvedValue([]);
    });

    function renderAndCapture() {
        render(<App />);
        expect(capturedOnMessage).toBeTruthy();
        return capturedOnMessage!;
    }

    it('process-added dispatches PROCESS_ADDED to AppContext', () => {
        const onMessage = renderAndCapture();
        const process = { id: 'p1', status: 'running', promptPreview: 'hello' };

        act(() => onMessage({ type: 'process-added', process }));

        expect(mockAppDispatch).toHaveBeenCalledWith({ type: 'PROCESS_ADDED', process });
    });

    it('process-removed dispatches PROCESS_REMOVED to AppContext', () => {
        const onMessage = renderAndCapture();

        act(() => onMessage({ type: 'process-removed', processId: 'p-del' }));

        expect(mockAppDispatch).toHaveBeenCalledWith({ type: 'PROCESS_REMOVED', processId: 'p-del' });
    });

    it('queue-updated with repoId dispatches REPO_QUEUE_UPDATED to QueueContext', () => {
        const onMessage = renderAndCapture();
        const queue = { repoId: 'ws-abc', queued: [], running: [], history: [] };

        act(() => onMessage({ type: 'queue-updated', queue }));

        expect(mockQueueDispatch).toHaveBeenCalledWith({
            type: 'REPO_QUEUE_UPDATED',
            repoId: 'ws-abc',
            queue,
            source: '["",""]',
        });
    });

    it('retains remote queue provenance without replacing the page-origin aggregate or process index', () => {
        const onMessage = renderAndCapture();
        const baseUrl = 'https://owner.example';
        const queue = { repoId: 'same-id', queued: [], running: [{ id: 'remote-job' }] };
        act(() => {
            onMessage({ type: 'queue-updated', queue }, baseUrl);
            onMessage({ type: 'queue-updated', queue: { queued: [], running: [] } }, baseUrl);
            onMessage({ type: 'process-added', process: { id: 'same-process', workspaceId: 'same-id' } }, baseUrl);
            onMessage({ type: 'process-updated', process: { id: 'same-process', workspaceId: 'same-id', status: 'running' } }, baseUrl);
            onMessage({ type: 'process-removed', processId: 'same-process' }, baseUrl);
            onMessage({ type: 'processes-cleared' }, baseUrl);
        });
        expect(mockQueueDispatch).toHaveBeenCalledTimes(1);
        expect(mockQueueDispatch).toHaveBeenCalledWith({
            type: 'REPO_QUEUE_UPDATED', repoId: 'same-id', queue, source: JSON.stringify([baseUrl, '']),
        });
        expect(mockAppDispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'PROCESS_ADDED' }));
        expect(mockAppDispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'PROCESS_UPDATED' }));
        expect(mockAppDispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'PROCESS_REMOVED' }));
        expect(mockAppDispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'PROCESSES_CLEARED' }));
    });

    it('queue-updated without repoId dispatches QUEUE_UPDATED to QueueContext', () => {
        const onMessage = renderAndCapture();
        const queue = { queued: [], running: [], history: [{ id: 'h1' }] };

        act(() => onMessage({ type: 'queue-updated', queue }));

        expect(mockQueueDispatch).toHaveBeenCalledWith({ type: 'QUEUE_UPDATED', queue });
    });

    it('legacy wiki messages dispatch nothing', () => {
        const onMessage = renderAndCapture();
        mockAppDispatch.mockClear();

        act(() => onMessage({ type: 'wiki-reload', wiki: { id: 'wiki-1' } }));
        act(() => onMessage({ type: 'wiki-rebuilding', wikiId: 'wiki-2' }));

        expect(mockAppDispatch).not.toHaveBeenCalled();
    });

    it('message with unknown type is silently ignored', () => {
        const onMessage = renderAndCapture();

        act(() => onMessage({ type: 'completely-unknown-event', data: 'noop' }));

        // No dispatch to either context
        const processDispatch = mockAppDispatch.mock.calls.filter(
            ([a]: [any]) => a.type !== 'SET_WS_STATUS',
        );
        expect(processDispatch).toHaveLength(0);
        expect(mockQueueDispatch).not.toHaveBeenCalled();
    });

    it('null or typeless message is silently ignored', () => {
        const onMessage = renderAndCapture();

        act(() => onMessage(null));
        act(() => onMessage({ noType: true }));

        const processDispatch = mockAppDispatch.mock.calls.filter(
            ([a]: [any]) => a.type !== 'SET_WS_STATUS',
        );
        expect(processDispatch).toHaveLength(0);
        expect(mockQueueDispatch).not.toHaveBeenCalled();
    });
});

// ── Connection-lost toast ────────────────────────────────────────

describe('App connection-lost toast', () => {
    beforeEach(() => {
        mockAddToast.mockClear();
        mockGetUserPreferences.mockResolvedValue(null);
        mockWsConnect.mockClear();
        mockQueueList.mockReset();
        mockQueueList.mockResolvedValue({ queued: [], running: [] });
        mockModelsList.mockReset();
        mockModelsList.mockResolvedValue([]);
    });

    it('shows connection-lost toast when WS status transitions open→closed', async () => {
        // prevWsStatusRef is initialised from appState.wsStatus ('open').
        // Returning 'closed' from useWebSocket mock simulates the open→closed transition on mount.
        mockWsStatus = 'closed';
        mockAppState = makeAppState({ wsStatus: 'open' });

        render(<App />);

        await waitFor(() =>
            expect(mockAddToast).toHaveBeenCalledWith('Connection lost — reconnecting…', 'error'),
        );
    });
});

// ── Review dialog lifecycle ──────────────────────────────────────

describe('App review dialog lifecycle', () => {
    const workspaces = [
        { id: 'ws-1', name: 'My Repo', rootPath: '/projects/my-repo' },
    ];

    beforeEach(() => {
        capturedReviewProps = null;
        mockWsStatus = 'open';
        mockAppState = makeAppState({ workspaces });
        mockRemoteWorkspaces.current = [];
        mockAppDispatch.mockClear();
        mockGetUserPreferences.mockResolvedValue(null);
        mockQueueList.mockReset();
        mockQueueList.mockResolvedValue({ queued: [], running: [] });
        mockModelsList.mockReset();
        mockModelsList.mockResolvedValue([]);
    });

    it('opens MarkdownReviewDialog with task-relative filePath when wsId hint is provided', async () => {
        render(<App />);

        // A genuine task file (e.g. a TaskTree click) ships an explicit
        // taskRootPath — that is what keeps the path task-relative in
        // fetchMode 'tasks'. A bare relative link WITHOUT taskRootPath is a
        // chat link and now resolves to an absolute/auto target instead
        // (covered by resolveMarkdownReviewTarget.test.ts).
        act(() => {
            window.dispatchEvent(
                new CustomEvent('coc-open-markdown-review', {
                    detail: {
                        wsId: 'ws-1',
                        filePath: 'tasks/plan.md',
                        taskRootPath: '/projects/my-repo/.vscode/tasks',
                    },
                }),
            );
        });

        await waitFor(() => {
            expect(capturedReviewProps?.open).toBe(true);
            expect(capturedReviewProps?.wsId).toBe('ws-1');
            expect(capturedReviewProps?.filePath).toBe('tasks/plan.md');
            expect(capturedReviewProps?.fetchMode).toBe('tasks');
        });
    });

    it('closes MarkdownReviewDialog when onClose callback is invoked', async () => {
        render(<App />);

        // Open the dialog
        act(() => {
            window.dispatchEvent(
                new CustomEvent('coc-open-markdown-review', {
                    detail: { wsId: 'ws-1', filePath: 'tasks/plan.md' },
                }),
            );
        });

        await waitFor(() => expect(capturedReviewProps?.open).toBe(true));

        // Invoke the onClose callback
        act(() => capturedReviewProps?.onClose());

        await waitFor(() => expect(capturedReviewProps?.open).toBe(false));
    });

    it('resolves workspace by longest-prefix match when no wsId hint is provided', async () => {
        render(<App />);

        act(() => {
            window.dispatchEvent(
                new CustomEvent('coc-open-markdown-review', {
                    detail: { filePath: '/projects/my-repo/docs/readme.md' },
                }),
            );
        });

        await waitFor(() => {
            expect(capturedReviewProps?.open).toBe(true);
            expect(capturedReviewProps?.wsId).toBe('ws-1');
        });
    });

    it('does not open dialog when filePath is empty', async () => {
        render(<App />);

        act(() => {
            window.dispatchEvent(
                new CustomEvent('coc-open-markdown-review', {
                    detail: { wsId: 'ws-1', filePath: '' },
                }),
            );
        });

        // Give React time to process
        await act(async () => {});

        expect(capturedReviewProps?.open).toBe(false);
    });

    it('opens the dialog for a REMOTE workspace, which is absent from state.workspaces', async () => {
        // Regression: remote workspaces live in the repos list / aggregation
        // snapshot only, so resolving against state.workspaces alone silently
        // dropped the event and nothing opened.
        mockRemoteWorkspaces.current = [{
            id: 'ws-remote-1',
            rootPath: '/remote/proj',
            baseUrl: 'http://127.0.0.1:4000',
            remote: { baseUrl: 'http://127.0.0.1:4000', serverId: 's1', serverLabel: 's1', offline: false },
        }];

        render(<App />);

        act(() => {
            window.dispatchEvent(
                new CustomEvent('coc-open-markdown-review', {
                    detail: {
                        wsId: 'ws-remote-1',
                        filePath: '/home/u/.coc/repos/ws-remote-1/notes/Plans/work-radar.plan.md',
                    },
                }),
            );
        });

        await waitFor(() => {
            expect(capturedReviewProps?.open).toBe(true);
            expect(capturedReviewProps?.wsId).toBe('ws-remote-1');
            expect(capturedReviewProps?.filePath)
                .toBe('/home/u/.coc/repos/ws-remote-1/notes/Plans/work-radar.plan.md');
            expect(capturedReviewProps?.fetchMode).toBe('auto');
        });
    });

    it('does not open dialog when no matching workspace is found for the path', async () => {
        render(<App />);

        act(() => {
            window.dispatchEvent(
                new CustomEvent('coc-open-markdown-review', {
                    detail: { filePath: '/some/unrelated/path/file.md' },
                }),
            );
        });

        await act(async () => {});

        expect(capturedReviewProps?.open).toBe(false);
    });
});

// ── Shell background ─────────────────────────────────────────────

describe('App shell background', () => {
    beforeEach(() => {
        mockWsStatus = 'open';
        mockAppState = makeAppState();
        mockGetUserPreferences.mockReset();
        mockGetUserPreferences.mockResolvedValue({});
        mockWsConnect.mockClear();
        mockQueueList.mockReset();
        mockQueueList.mockResolvedValue({ queued: [], running: [] });
        mockModelsList.mockReset();
        mockModelsList.mockResolvedValue([]);
        mockAgentProviderModelsList.mockReset();
        mockAgentProviderModelsList.mockResolvedValue({ models: [] });
        mockReportActiveWorkspace.mockReset();
        mockReportActiveWorkspace.mockResolvedValue({ activeWorkspaceIds: [], clients: [] });
    });

    // Regression: the GlobalStatusDock only spans the left-sidebar column, so the
    // shell root must paint a neutral background — otherwise the band to the right
    // of the dock shows the bare (black) window instead of the app background.
    it('paints a neutral background on the shell root so the docked status bar has no bare-window strip', () => {
        const { container } = render(<App />);
        const shellRoot = container.querySelector('.flex.flex-col.h-full');
        expect(shellRoot).not.toBeNull();
        expect(shellRoot?.className).toContain('bg-white');
        expect(shellRoot?.className).toContain('dark:bg-[#1e1e1e]');
    });
});
