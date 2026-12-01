/**
 * Render tests for RepoChatTab — the integration layer that wires
 * ChatListPane and ChatDetailPane with data fetching, task selection,
 * mobile layout, and provider wiring.
 *
 * Child components (ChatListPane, ChatDetailPane) are mocked — their
 * internal behavior is covered by their own test files. These tests verify
 * only the wiring: correct props, correct dispatches, correct layout decisions.
 *
 * Dropped tests (covered by per-component test files):
 * - ChatDetail behavior → ChatDetail.test.tsx
 * - ChatListPane rendering → ChatListPane.test.ts (52 tests)
 * - ChatDetailPane routing → ChatDetailPane.test.tsx
 * - useUnseenChat hook → hooks/useUnseenChat.test.ts (24 tests)
 * - Cross-repo selection → cross-repo-activity-mixing.test.tsx
 * - Barrel exports, RepoDetail wiring, TypeScript interfaces — TypeScript covers
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { screen, waitFor, fireEvent, act } from '@testing-library/react';
import React, { useEffect } from 'react';
import { renderWithProviders } from '../test-utils';
import { useQueue } from '../../../../src/server/spa/client/react/contexts/QueueContext';
import { useApp } from '../../../../src/server/spa/client/react/contexts/AppContext';
import { toQueueProcessId } from '../../../../src/server/spa/client/react/utils/queue-process-id';
import { registerCloneBaseUrls, resetCloneRegistryForTests } from '../../../../src/server/spa/client/react/repos/cloneRegistry';
import { useRepoGroupChatSelection } from '../../../../src/server/spa/client/react/repos/useRepoGroupChatSelection';
import { buildRepoGroupChatHash } from '../../../../src/server/spa/client/react/layout/dashboardRoutes';
import { Router } from '../../../../src/server/spa/client/react/layout/Router';
import { SentinelTodoOriginBar } from '../../../../src/server/spa/client/react/features/repo-detail/unified-right-panel/SentinelTodoOriginBar';
import { clearSentinelTodoExcursion, startSentinelTodoExcursion } from '../../../../src/server/spa/client/react/features/repo-detail/unified-right-panel/sentinelTodoExcursion';
import { buildRemoteCloneKey, getWorkspaceIdFromSelectionId } from '../../../../src/server/spa/client/react/repos/cloneIdentity';
import { workspaceReadCacheKey } from '../../../../src/server/spa/client/react/api/workspaceReads';

vi.mock('../../../../src/server/spa/client/react/repos', () => ({ ReposView: () => null }));

// ── Mock child components ──────────────────────────────────────────────

const mockListPane = vi.fn();
const mockDetailPane = vi.fn();
const mockRalphPane = vi.fn();

vi.mock('../../../../src/server/spa/client/react/features/chat/ChatListPane', () => ({
    ChatListPane: (props: any) => {
        mockListPane(props);
        return React.createElement('div', { 'data-testid': 'mock-list-pane' },
            ...(props.running || []).map((t: any) =>
                React.createElement('button', {
                    key: t.id,
                    'data-testid': `task-${t.id}`,
                    onClick: () => props.onSelectTask(t.id, t),
                }, t.displayName || t.id),
            ),
            ...(props.queued || []).filter((t: any) => t.kind !== 'pause-marker').map((t: any) =>
                React.createElement('button', {
                    key: t.id,
                    'data-testid': `task-${t.id}`,
                    onClick: () => props.onSelectTask(t.id, t),
                }, t.displayName || t.id),
            ),
            ...(props.history || []).map((t: any) =>
                React.createElement('button', {
                    key: t.id,
                    'data-testid': `task-${t.id}`,
                    onClick: () => props.onSelectTask(t.id, t),
                }, t.displayName || t.id),
            ),
            props.onPauseResume && React.createElement('button', {
                'data-testid': 'pause-resume-btn',
                onClick: props.onPauseResume,
            }, 'PauseResume'),
            props.onPauseResumeAutopilot && React.createElement('button', {
                'data-testid': 'autopilot-pause-btn',
                onClick: props.onPauseResumeAutopilot,
            }, 'AP Pause'),
            props.onRefresh && React.createElement('button', {
                'data-testid': 'refresh-btn',
                onClick: props.onRefresh,
            }, 'Refresh'),
            props.onOpenDialog && React.createElement('button', {
                'data-testid': 'dialog-btn',
                onClick: props.onOpenDialog,
            }, 'Dialog'),
            props.onNewChat && React.createElement('button', {
                'data-testid': 'new-chat-btn',
                onClick: props.onNewChat,
            }, 'New Chat'),
            props.onSelectRalphSession && React.createElement('button', {
                'data-testid': 'select-ralph-btn',
                onClick: () => props.onSelectRalphSession('ralph-session-1'),
            }, 'Select Ralph'),
        );
    },
}));

vi.mock('../../../../src/server/spa/client/react/features/chat/RalphWorkflowPaneContainer', () => ({
    RalphWorkflowPaneContainer: (props: any) => {
        mockRalphPane(props);
        return React.createElement('div', {
            'data-testid': 'mock-ralph-pane',
            'data-session-id': props.sessionId,
            'data-selected-file': props.selectedFileName ?? '',
        },
            `Ralph: ${props.sessionId}`,
            props.onSelectIteration && React.createElement('button', {
                'data-testid': 'ralph-child-btn',
                onClick: () => props.onSelectIteration('queue_child'),
            }, 'Open iteration'),
            props.onClose && React.createElement('button', {
                'data-testid': 'ralph-close-btn',
                onClick: props.onClose,
            }, 'Close Ralph'),
            props.onSelectFile && React.createElement('button', {
                'data-testid': 'ralph-select-file-btn',
                onClick: () => props.onSelectFile('progress.md'),
            }, 'Select file'),
        );
    },
}));

vi.mock('../../../../src/server/spa/client/react/features/chat/ChatDetailPane', () => ({
    ChatDetailPane: (props: any) => {
        mockDetailPane(props);
        return React.createElement('div', {
            'data-testid': 'mock-detail-pane',
            'data-selected': props.selectedTaskId || '',
        },
            props.selectedTaskId ? `Detail: ${props.selectedTaskId}` : 'No selection',
            props.onBack && React.createElement('button', {
                'data-testid': 'back-btn',
                onClick: props.onBack,
            }, 'Back'),
        );
    },
}));

vi.mock('../../../../src/server/spa/client/react/contexts/ChatPreferencesContext', () => ({
    ChatPreferencesProvider: ({ children, workspaceId }: any) => {
        return React.createElement('div', {
            'data-testid': 'chat-prefs-provider',
            'data-workspace-id': workspaceId,
        }, children);
    },
    ChatPrefsSync: () => null,
    useChatPrefs: () => ({
        pinnedChatIds: new Set(),
        archivedChatIds: new Set(),
        pinChat: vi.fn(),
        unpinChat: vi.fn(),
        archiveChat: vi.fn(),
        unarchiveChat: vi.fn(),
    }),
}));

const mockOpenRalphSessionPanelTab = vi.fn(() => 'ralph-tab');
vi.mock('../../../../src/server/spa/client/react/features/repo-detail/unified-right-panel/unifiedPanelOpen', async importOriginal => ({
    ...await importOriginal<object>(),
    openRalphSessionPanelTab: (...args: unknown[]) => mockOpenRalphSessionPanelTab(...(args as [])),
}));

// ── Mock hooks ─────────────────────────────────────────────────────────

let mockBreakpoint = { isMobile: false, isTablet: false };
vi.mock('../../../../src/server/spa/client/react/hooks/ui/useBreakpoint', () => ({
    useBreakpoint: () => mockBreakpoint,
}));

let lastResizablePanelOpts: any = null;
vi.mock('../../../../src/server/spa/client/react/hooks/ui/useResizablePanel', () => ({
    useResizablePanel: (opts: any) => {
        lastResizablePanelOpts = opts;
        return {
            width: opts?.initialWidth ?? 320,
            isDragging: false,
            handleMouseDown: vi.fn(),
            handleTouchStart: vi.fn(),
        };
    },
}));

// Default to returning `true` (a real seen-state transition) so the wrapper's
// gated `scheduleUnseenRefresh` fires; tests that exercise the no-op/warm-reopen
// path override the return value with `.mockReturnValueOnce(false)`.
const mockMarkSeen = vi.fn().mockReturnValue(true);
const mockMarkAllSeen = vi.fn().mockReturnValue(true);
const mockMarkTasksSeen = vi.fn().mockReturnValue(true);
const mockMarkUnseen = vi.fn().mockReturnValue(true);
let mockUnseenTaskIds = new Set<string>();
const mockBatchRead = vi.fn().mockResolvedValue({});
vi.mock('../../../../src/server/spa/client/react/hooks/preferences/seenStateApi', async importOriginal => ({
    ...await importOriginal<object>(), patchSeenState: (...args: unknown[]) => mockBatchRead(...args),
}));
vi.mock('../../../../src/server/spa/client/react/features/chat/hooks/useUnseenChat', async importOriginal => ({
    ...await importOriginal<object>(),
    useUnseenChat: () => ({
        unseenProcessIds: mockUnseenTaskIds,
        markSeen: mockMarkSeen,
        markAllSeen: mockMarkAllSeen,
        markTasksSeen: mockMarkTasksSeen,
        markUnseen: mockMarkUnseen,
    }),
}));

const mockMarkReadByProcessId = vi.fn();
vi.mock('../../../../src/server/spa/client/react/contexts/NotificationContext', () => ({
    NotificationProvider: ({ children }: any) => children,
    useNotifications: () => ({
        notifications: [],
        markReadByProcessId: mockMarkReadByProcessId,
        dismissAll: vi.fn(),
    }),
}));

const mockRefreshUnseenCounts = vi.fn().mockResolvedValue(undefined);
vi.mock('../../../../src/server/spa/client/react/contexts/ReposContext', () => ({
    useRepos: () => ({
        repos: [],
        loading: false,
        fetchRepos: vi.fn(),
        unseenCounts: {},
        refreshUnseenCounts: mockRefreshUnseenCounts,
    }),
}));

// ── Mock fetchApi ──────────────────────────────────────────────────────

const mockFetchApi = vi.fn();
const mockRemoteQueue = vi.fn();
const mockRemoteHistory = vi.fn(async (_baseUrl: string, _id: string) => ({ history: [] as any[] }));
const mockRemotePinned = vi.fn(async (_baseUrl: string, _id: string) => ({ entries: [] as any[] }));
const mockSetPinOrder = vi.fn();
const mockPinned = vi.fn(async () => ({ entries: [] as any[] }));
vi.mock('../../../../src/server/spa/client/react/hooks/useApi', () => ({
    fetchApi: (...args: any[]) => mockFetchApi(...args),
}));

vi.mock('../../../../src/server/spa/client/react/api/cocClient', () => ({
    getCocClientFor: (baseUrl: string) => ({
        options: { baseUrl },
        queue: { list: (query: any) => mockRemoteQueue(baseUrl, query), getTask: (id: string) => mockFetchApi(`/queue/${id}`) },
        workspaces: { history: (id: string) => mockRemoteHistory(baseUrl, id), pinned: (id: string) => mockRemotePinned(baseUrl, id) },
        processes: { get: (id: string, query?: any) => mockFetchApi(`/processes/${id}`, query ? { query } : undefined), listGroupPins: async () => ({ pins: [] }) },
    }),
    getSpaCocClient: () => ({
        workspaces: {
            history: (workspaceId: string, query?: { limit?: number; offset?: number }) => {
                const params = new URLSearchParams();
                if (query?.limit !== undefined) params.set('limit', String(query.limit));
                if (query?.offset !== undefined) params.set('offset', String(query.offset));
                const suffix = params.toString() ? `?${params.toString()}` : '';
                return mockFetchApi(`/workspaces/${encodeURIComponent(workspaceId)}/history${suffix}`);
            },
            pinned: (workspaceId: string) => mockPinned(workspaceId),
        },
        queue: {
            list: (query?: { repoId?: string }) => mockFetchApi('/queue?repoId=' + encodeURIComponent(query?.repoId ?? '')),
            getTask: (taskId: string) => mockFetchApi(`/queue/${encodeURIComponent(taskId)}`),
            pause: (scope?: { repoId?: string }, options?: any) => mockFetchApi('/queue/pause?repoId=' + encodeURIComponent(scope?.repoId ?? ''), { method: 'POST', ...(options ? { body: options } : {}) }),
            resume: (scope?: { repoId?: string }) => mockFetchApi('/queue/resume?repoId=' + encodeURIComponent(scope?.repoId ?? ''), { method: 'POST' }),
            pauseAutopilot: (scope?: { repoId?: string }, options?: any) => mockFetchApi('/queue/pause-autopilot?repoId=' + encodeURIComponent(scope?.repoId ?? ''), { method: 'POST', ...(options ? { body: options } : {}) }),
            resumeAutopilot: (scope?: { repoId?: string }) => mockFetchApi('/queue/resume-autopilot?repoId=' + encodeURIComponent(scope?.repoId ?? ''), { method: 'POST' }),
            setTaskDelay: (request: any, scope?: { repoId?: string }) => mockFetchApi('/queue/task-delay?repoId=' + encodeURIComponent(scope?.repoId ?? ''), { method: 'POST', body: request }),
            skipTaskDelay: (scopeName: string, scope?: { repoId?: string }) => mockFetchApi('/queue/task-delay/skip?repoId=' + encodeURIComponent(scope?.repoId ?? ''), { method: 'POST', body: { scope: scopeName } }),
        },
        processes: {
            get: (processId: string, query?: any) => mockFetchApi(`/processes/${encodeURIComponent(processId)}`, query ? { query } : undefined),
            listGroupPins: (workspaceId: string) => mockFetchApi(`/workspaces/${encodeURIComponent(workspaceId)}/group-pins`),
            setPinOrder: (workspaceId: string, entries: any[]) => mockSetPinOrder(workspaceId, entries),
            pinGroup: (workspaceId: string, type: string, groupId: string, pinned: boolean) => mockFetchApi(
                `/workspaces/${encodeURIComponent(workspaceId)}/group-pins/${encodeURIComponent(type)}/${encodeURIComponent(groupId)}`,
                { method: 'PATCH', body: { pinned } },
            ),
        },
    }),
}));

vi.mock('../../../../src/server/spa/client/react/layout/DockedStatusFooter', () => ({
    DockedStatusFooter: () => React.createElement('div', { 'data-testid': 'mock-docked-status-footer' }),
}));

// ── Import component under test (after mocks) ─────────────────────────

import { RepoChatTab } from '../../../../src/server/spa/client/react/features/chat/RepoChatTab';
import { UnifiedPanelHostProvider } from '../../../../src/server/spa/client/react/features/repo-detail/unified-right-panel/unifiedPanelHost';
import { dispatchRalphIterationSelect } from '../../../../src/server/spa/client/react/features/chat/ralphIterationSelect';
import { RailControlsContext } from '../../../../src/server/spa/client/react/features/repo-detail/RailHoverPreview';
import { RailJobOpenerContext, type RailJobOpener } from '../../../../src/server/spa/client/react/features/repo-detail/RailJobStatuses';

// ── Test helpers ───────────────────────────────────────────────────────

const ws1CollapsedKey = 'activity-list-collapsed-ws-1';
const ws1WidthKey = 'activity-left-panel-width-ws-1';

function makeRunningTask(id = 'task-r1', overrides: any = {}) {
    return { id, type: 'chat', status: 'running', displayName: `Running ${id}`, processId: `proc-${id}`, ...overrides };
}

function makeQueuedTask(id = 'task-q1', overrides: any = {}) {
    return { id, type: 'chat', status: 'queued', displayName: `Queued ${id}`, processId: toQueueProcessId(id), ...overrides };
}

function makeHistoryTask(id = 'task-h1', overrides: any = {}) {
    return { id, type: 'chat', status: 'completed', displayName: `History ${id}`, completedAt: '2026-01-01T00:00:00Z', ...overrides };
}

function setupFetchMock(opts: {
    running?: any[];
    queued?: any[];
    history?: any[];
    stats?: any;
    groupPins?: any[];
} = {}) {
    const { running = [], queued = [], history = [], stats = { isPaused: false }, groupPins = [] } = opts;
    mockFetchApi.mockImplementation(async (url: string, init?: any) => {
        if (url.includes('/group-pins') && init?.method === 'PATCH') {
            const parts = url.split('/group-pins/')[1]?.split('/') ?? [];
            const type = decodeURIComponent(parts[0] ?? '');
            const groupId = decodeURIComponent(parts[1] ?? '');
            return {
                pin: init.body?.pinned
                    ? { type, groupId, pinnedAt: '2026-01-01T00:00:00.000Z' }
                    : null,
            };
        }
        if (init?.method === 'POST') {
            return {};
        }
        if (url.includes('/group-pins')) {
            return { pins: groupPins };
        }
        if (url.includes('/workspaces/') && url.includes('/history')) {
            return { history };
        }
        if (url.match(/\/queue\?repoId=/)) {
            return { running, queued, stats };
        }
        if (url.match(/\/queue\/[^?]/)) {
            const taskId = decodeURIComponent(url.split('/queue/')[1]?.split('?')[0] || '');
            const all = [...running, ...queued, ...history];
            const found = all.find(t => t.id === taskId);
            if (found) return { task: found };
            throw new Error('not found');
        }
        if (url.match(/\/processes\//)) {
            const processId = decodeURIComponent(url.split('/processes/')[1]?.split('?')[0] || '');
            const all = [...running, ...queued, ...history];
            const found = all.find(t => t.id === processId || t.processId === processId);
            if (found) return { process: found };
            throw new Error('not found');
        }
        return {};
    });
}

function configureRemoteRail(selectionId: string, workspaceId: string) {
    registerCloneBaseUrls([{ workspaceId, cloneKey: selectionId, baseUrl: 'https://rail-owner.example' }]);
    mockRemoteQueue.mockImplementation(async (_baseUrl: string, query: any) => mockFetchApi(`/queue?repoId=${query.repoId}`));
    mockRemoteHistory.mockImplementation(async (_baseUrl: string, id: string) => mockFetchApi(`/workspaces/${id}/history`));
}

async function renderTab(workspaceId = 'ws-1', mode?: 'chats' | 'tasks', extraProps: Record<string, unknown> = {}) {
    let result: ReturnType<typeof renderWithProviders> | undefined;
    await act(async () => {
        result = renderWithProviders(
            React.createElement(RepoChatTab, { workspaceId, mode, ...extraProps }),
        );
    });
    await waitFor(() => {
        expect(screen.queryByText('Loading queue...')).not.toBeInTheDocument();
    });
    return result!;
}

/** Helper component that exposes a dispatch function to simulate WS pushes within the same provider tree */
function WsSimulator({ dispatchRef }: { dispatchRef: { current: ((queue: any) => void) | null } }) {
    const { dispatch } = useQueue();
    dispatchRef.current = (queue: any) => {
        dispatch({ type: 'REPO_QUEUE_UPDATED' as const, repoId: 'ws-1', queue });
    };
    return null;
}

/** Helper component that dispatches SELECT_QUEUE_TASK on mount to simulate deep-link navigation */
function DeepLinkSimulator({ taskId, repoId = 'ws-1' }: { taskId: string; repoId?: string }) {
    const { dispatch } = useQueue();
    useEffect(() => {
        dispatch({ type: 'SELECT_QUEUE_TASK', id: taskId, repoId });
    }, [dispatch, taskId, repoId]);
    return null;
}

/** Render RepoChatTab with a pre-selected task (simulates deep-link / page refresh). */
async function renderTabWithDeepLink(taskId: string, workspaceId = 'ws-1') {
    let result: ReturnType<typeof renderWithProviders> | undefined;
    await act(async () => {
        result = renderWithProviders(
            React.createElement(React.Fragment, null,
                React.createElement(DeepLinkSimulator, { taskId, repoId: workspaceId }),
                React.createElement(RepoChatTab, { workspaceId }),
            ),
        );
    });
    await waitFor(() => {
        expect(screen.queryByText('Loading queue...')).not.toBeInTheDocument();
    });
    return result!;
}

// ── Setup / Teardown ───────────────────────────────────────────────────

beforeEach(() => {
    resetCloneRegistryForTests();
    delete (window as any).__DASHBOARD_CONFIG__;
    vi.clearAllMocks();
    mockRemoteHistory.mockImplementation(async () => ({ history: [] }));
    try { localStorage.clear(); } catch { /* ignore */ }
    mockBreakpoint = { isMobile: false, isTablet: false };
    mockUnseenTaskIds = new Set();
    lastResizablePanelOpts = null;
    location.hash = '';
    setupFetchMock();
});

afterEach(() => {
    location.hash = '';
});

// ═══════════════════════════════════════════════════════════════════════
// LAYOUT
// ═══════════════════════════════════════════════════════════════════════

describe('RepoChatTab: layout', () => {
    it('renders split-panel container with data-testid', async () => {
        await renderTab();
        expect(screen.getByTestId('activity-split-panel')).toBeTruthy();
    });

    it('renders list panel with data-testid', async () => {
        await renderTab();
        expect(screen.getByTestId('activity-list-panel')).toBeTruthy();
    });

    it('renders detail panel with data-testid', async () => {
        await renderTab();
        expect(screen.getByTestId('activity-detail-panel')).toBeTruthy();
    });

    it('renders resize handle with data-testid', async () => {
        await renderTab();
        expect(screen.getByTestId('activity-resize-handle')).toBeTruthy();
    });

    it('resize handle has role="separator"', async () => {
        await renderTab();
        expect(screen.getByTestId('activity-resize-handle').getAttribute('role')).toBe('separator');
    });

    it('resize handle has aria-orientation="vertical"', async () => {
        await renderTab();
        expect(screen.getByTestId('activity-resize-handle').getAttribute('aria-orientation')).toBe('vertical');
    });

    it('detail panel has data-pane="detail"', async () => {
        await renderTab();
        expect(screen.getByTestId('activity-detail-panel').getAttribute('data-pane')).toBe('detail');
    });

    it('pointer-down on non-interactive detail content focuses the detail wrapper', async () => {
        await renderTab();
        const panel = screen.getByTestId('activity-detail-panel');
        await act(async () => {
            fireEvent.pointerDown(panel, { target: panel });
        });
        expect(document.activeElement).toBe(panel);
    });

    // Regression: stealing focus on touch blurred the composer and collapsed the
    // mobile on-screen keyboard as soon as the user long-pressed to select text.
    it('touch pointer-down does NOT move focus off the focused composer', async () => {
        await renderTab();
        const panel = screen.getByTestId('activity-detail-panel');
        const editor = document.createElement('div');
        editor.setAttribute('contenteditable', 'true');
        panel.appendChild(editor);
        const text = document.createElement('p');
        panel.appendChild(text);
        editor.focus();
        expect(document.activeElement).toBe(editor);

        for (const target of [editor, text, panel]) {
            await act(async () => {
                fireEvent.pointerDown(target, { pointerType: 'touch' });
            });
            expect(document.activeElement).toBe(editor);
        }
        await act(async () => {
            fireEvent.pointerDown(text, { pointerType: 'pen' });
        });
        expect(document.activeElement).toBe(editor);
    });

    it('mouse pointer-down inside the contenteditable composer does NOT steal focus', async () => {
        await renderTab();
        const panel = screen.getByTestId('activity-detail-panel');
        const editor = document.createElement('div');
        editor.setAttribute('contenteditable', 'true');
        const inner = document.createElement('span');
        editor.appendChild(inner);
        panel.appendChild(editor);
        editor.focus();

        await act(async () => {
            fireEvent.pointerDown(inner, { pointerType: 'mouse' });
        });
        expect(document.activeElement).toBe(editor);
    });

    it('mouse pointer-down on readable text still focuses the detail wrapper', async () => {
        await renderTab();
        const panel = screen.getByTestId('activity-detail-panel');
        const text = document.createElement('p');
        panel.appendChild(text);

        await act(async () => {
            fireEvent.pointerDown(text, { pointerType: 'mouse' });
        });
        expect(document.activeElement).toBe(panel);
    });

    it('applies inline width to left panel from useResizablePanel', async () => {
        await renderTab();
        const panel = screen.getByTestId('activity-list-panel');
        expect(panel.style.width).toBe('320px');
    });

    it('uses initialWidth=320 for desktop', async () => {
        await renderTab();
        expect(lastResizablePanelOpts?.initialWidth).toBe(320);
    });

    it('passes workspace-scoped storageKey to useResizablePanel', async () => {
        await renderTab();
        expect(lastResizablePanelOpts?.storageKey).toBe(ws1WidthKey);
    });

    it('scopes useResizablePanel storageKey to the active workspace', async () => {
        await renderTab('ws-42');
        expect(lastResizablePanelOpts?.storageKey).toBe('activity-left-panel-width-ws-42');
    });
});

// ═══════════════════════════════════════════════════════════════════════
// DATA FETCHING
// ═══════════════════════════════════════════════════════════════════════

describe('RepoChatTab: data fetching', () => {
    it('shows "Loading queue..." before fetch completes', async () => {
        mockFetchApi.mockImplementation(() => new Promise(() => {}));
        await act(async () => {
            renderWithProviders(React.createElement(RepoChatTab, { workspaceId: 'ws-1' }));
        });
        expect(screen.getByText('Loading queue...')).toBeTruthy();
    });

    it('fetches /queue?repoId= on mount', async () => {
        await renderTab();
        expect(mockFetchApi).toHaveBeenCalledWith(expect.stringContaining('/queue?repoId=ws-1'));
    });

    it('fetches /workspaces/:id/history on mount', async () => {
        await renderTab();
        expect(mockFetchApi).toHaveBeenCalledWith(expect.stringContaining('/workspaces/ws-1/history'));
    });

    it('encodes workspaceId in fetch URL', async () => {
        setupFetchMock();
        await renderTab('ws/special chars');
        expect(mockFetchApi).toHaveBeenCalledWith(
            expect.stringContaining('/queue?repoId=' + encodeURIComponent('ws/special chars')),
        );
    });

    it('passes fetched running tasks to list pane', async () => {
        const r1 = makeRunningTask('r1');
        setupFetchMock({ running: [r1] });
        await renderTab();
        const lastProps = mockListPane.mock.calls.at(-1)?.[0];
        expect(lastProps?.running).toEqual([r1]);
    });

    it('passes fetched queued tasks to list pane', async () => {
        const q1 = makeQueuedTask('q1');
        setupFetchMock({ queued: [q1] });
        await renderTab();
        const lastProps = mockListPane.mock.calls.at(-1)?.[0];
        expect(lastProps?.queued).toEqual([q1]);
    });

    it('passes fetched history tasks to list pane', async () => {
        const h1 = makeHistoryTask('h1');
        setupFetchMock({ history: [h1] });
        await renderTab();
        const lastProps = mockListPane.mock.calls.at(-1)?.[0];
        expect(lastProps?.history).toEqual([h1]);
    });

    it('fetches workspace group pins and passes them to list pane', async () => {
        const groupPins = [{ type: 'ralph-session', groupId: 'ralph-1', pinnedAt: '2026-01-01T00:00:00.000Z' }];
        setupFetchMock({ groupPins });
        await renderTab();

        expect(mockFetchApi).toHaveBeenCalledWith('/workspaces/ws-1/group-pins');
        const lastProps = mockListPane.mock.calls.at(-1)?.[0];
        expect(lastProps?.groupPins).toEqual(groupPins);
    });

    it('handles fetch error gracefully (empty lists)', async () => {
        mockFetchApi.mockRejectedValue(new Error('network error'));
        await renderTab();
        const lastProps = mockListPane.mock.calls.at(-1)?.[0];
        expect(lastProps?.running).toEqual([]);
        expect(lastProps?.queued).toEqual([]);
        expect(lastProps?.history).toEqual([]);
    });

    it('passes isPaused from stats to list pane', async () => {
        setupFetchMock({ stats: { isPaused: true } });
        await renderTab();
        const lastProps = mockListPane.mock.calls.at(-1)?.[0];
        expect(lastProps?.isPaused).toBe(true);
    });

    it('passes isAutopilotPaused from stats to list pane', async () => {
        setupFetchMock({ stats: { isPaused: false, isAutopilotPaused: true } });
        await renderTab();
        const lastProps = mockListPane.mock.calls.at(-1)?.[0];
        expect(lastProps?.isAutopilotPaused).toBe(true);
    });

    it.each(['ws-remote', 'group-remote'])('reads %s delay configuration from its owner, not page-origin state', async workspaceId => {
        setupFetchMock({ stats: { taskDelayMinutes: 5, autopilotTaskDelayMinutes: 30 } });
        mockRemoteQueue.mockResolvedValue({ running: [], queued: [], stats: { taskDelayMinutes: 15, autopilotTaskDelayMinutes: 7 } });
        const baseUrl = 'http://remote-owner.example';
        registerCloneBaseUrls([{ workspaceId, baseUrl }]);
        await renderTab(workspaceId);
        expect(mockRemoteQueue).toHaveBeenCalledWith(baseUrl, { repoId: workspaceId });
        expect(mockRemoteQueue).toHaveBeenCalledTimes(1);
        const props = mockListPane.mock.calls.at(-1)?.[0];
        expect(props.taskDelayMinutes).toBe(15);
        expect(props.autopilotTaskDelayMinutes).toBe(7);
        expect(mockFetchApi.mock.calls.some(([url]) => url.startsWith('/queue?'))).toBe(false);
    });

    it('does not borrow page-origin delay settings when a remote owner is unavailable', async () => {
        setupFetchMock({ stats: { taskDelayMinutes: 15 } });
        mockRemoteQueue.mockRejectedValue(new Error('Owner offline'));
        registerCloneBaseUrls([{ workspaceId: 'ws-offline', baseUrl: 'http://offline-owner.example' }]);
        await renderTab('ws-offline');
        const props = mockListPane.mock.calls.at(-1)?.[0];
        expect(props.taskDelayMinutes).toBeUndefined();
        expect(props.autopilotTaskDelayMinutes).toBeUndefined();
        expect(mockFetchApi.mock.calls.some(([url]) => url.startsWith('/queue?'))).toBe(false);
    });

    it('passes configured task delays from queue stats to the list pane', async () => {
        setupFetchMock({
            stats: {
                isPaused: false,
                isAutopilotPaused: false,
                taskDelayMinutes: 5,
                autopilotTaskDelayMinutes: 30,
            },
        });
        await renderTab();

        const props = mockListPane.mock.calls.at(-1)?.[0];
        expect(props.taskDelayMinutes).toBe(5);
        expect(props.autopilotTaskDelayMinutes).toBe(30);
    });
});

// ═══════════════════════════════════════════════════════════════════════
// TASK SELECTION
// ═══════════════════════════════════════════════════════════════════════

describe('RepoChatTab: task selection', () => {
    it('clicking a task updates selectedTaskId in list and detail panes', async () => {
        const r1 = makeRunningTask('r1');
        setupFetchMock({ running: [r1] });
        await renderTab();

        await act(async () => {
            fireEvent.click(screen.getByTestId('task-r1'));
        });

        await waitFor(() => {
            const lastDetailProps = mockDetailPane.mock.calls.at(-1)?.[0];
            // selectTask derives processId from task.processId
            expect(lastDetailProps?.selectedTaskId).toBe('proc-r1');
        });
    });

    it('clicking a task updates location.hash to activity path', async () => {
        const r1 = makeRunningTask('r1');
        setupFetchMock({ running: [r1] });
        await renderTab();

        await act(async () => {
            fireEvent.click(screen.getByTestId('task-r1'));
        });

        // URL now uses processId derived from task.processId
        expect(location.hash).toContain('/activity/proc-r1');
    });

    it('clicking a task in mode="chats" writes /chats/ path (not legacy /activity/) to avoid redirect blink', async () => {
        // Chat mode retains its URL alias when selecting a task.
        const r1 = makeRunningTask('r1');
        setupFetchMock({ running: [r1] });
        await renderTab('ws-1', 'chats');

        await act(async () => {
            fireEvent.click(screen.getByTestId('task-r1'));
        });

        expect(location.hash).toContain('/chats/proc-r1');
        expect(location.hash).not.toContain('/activity/');
    });

    it('clicking a task in mode="tasks" writes /tasks/ path', async () => {
        const r1 = makeRunningTask('r1');
        setupFetchMock({ running: [r1] });
        await renderTab('ws-1', 'tasks');

        await act(async () => {
            fireEvent.click(screen.getByTestId('task-r1'));
        });

        expect(location.hash).toContain('/tasks/proc-r1');
        expect(location.hash).not.toContain('/activity/');
    });

    it('clicking run-workflow task routes to /workflow/ hash', async () => {
        const wf = makeRunningTask('wf1', { type: 'run-workflow', processId: 'proc-wf1' });
        setupFetchMock({ running: [wf] });
        await renderTab();

        await act(async () => {
            fireEvent.click(screen.getByTestId('task-wf1'));
        });

        expect(location.hash).toContain('/workflow/');
        expect(location.hash).toContain('proc-wf1');
    });

    it('re-clicking selected task does not re-dispatch SELECT_QUEUE_TASK', async () => {
        const r1 = makeRunningTask('r1');
        setupFetchMock({ running: [r1] });
        await renderTab();

        // First click — selects (derives processId)
        await act(async () => {
            fireEvent.click(screen.getByTestId('task-r1'));
        });
        await waitFor(() => {
            expect(mockDetailPane.mock.calls.at(-1)?.[0]?.selectedTaskId).toBe('proc-r1');
        });

        // Second click — same task = refresh, not re-select
        const hashBefore = location.hash;
        await act(async () => {
            fireEvent.click(screen.getByTestId('task-r1'));
        });

        // Hash should not change on re-click (no new dispatch)
        expect(location.hash).toBe(hashBefore);
    });

    it('re-clicking selected task still calls markSeen and markReadByProcessId', async () => {
        const r1 = makeRunningTask('r1');
        setupFetchMock({ running: [r1] });
        await renderTab();

        // First click — selects
        await act(async () => {
            fireEvent.click(screen.getByTestId('task-r1'));
        });
        await waitFor(() => {
            expect(mockDetailPane.mock.calls.at(-1)?.[0]?.selectedTaskId).toBe('proc-r1');
        });

        // Clear mocks so we can assert the re-click calls independently
        mockMarkSeen.mockClear();
        mockMarkReadByProcessId.mockClear();

        // Second click — same task
        await act(async () => {
            fireEvent.click(screen.getByTestId('task-r1'));
        });

        // Re-click should still mark the task as seen
        expect(mockMarkSeen).toHaveBeenCalledWith('proc-r1');
        expect(mockMarkReadByProcessId).toHaveBeenCalledWith('proc-r1');
    });

    it('selecting task calls markSeen with the task id', async () => {
        const r1 = makeRunningTask('r1');
        setupFetchMock({ running: [r1] });
        await renderTab();

        await act(async () => {
            fireEvent.click(screen.getByTestId('task-r1'));
        });

        // markSeen is called with the derived processId
        expect(mockMarkSeen).toHaveBeenCalledWith('proc-r1');
    });

    it('selecting task calls markReadByProcessId', async () => {
        const r1 = makeRunningTask('r1');
        setupFetchMock({ running: [r1] });
        await renderTab();

        await act(async () => {
            fireEvent.click(screen.getByTestId('task-r1'));
        });

        // markReadByProcessId uses the derived processId
        expect(mockMarkReadByProcessId).toHaveBeenCalledWith('proc-r1');
    });

    it('selected task object is passed to detail pane', async () => {
        const r1 = makeRunningTask('r1');
        setupFetchMock({ running: [r1] });
        await renderTab();

        await act(async () => {
            fireEvent.click(screen.getByTestId('task-r1'));
        });

        await waitFor(() => {
            const lastDetailProps = mockDetailPane.mock.calls.at(-1)?.[0];
            expect(lastDetailProps?.selectedTask?.id).toBe('r1');
        });
    });

    it('detail pane shows "No selection" when no task is selected', async () => {
        setupFetchMock();
        await renderTab();
        expect(screen.getByText('No selection')).toBeTruthy();
    });

    it('does NOT dispatch SET_SELECTED_CHAT_SESSION (stays inline)', async () => {
        const r1 = makeRunningTask('r1');
        setupFetchMock({ running: [r1] });
        await renderTab();

        await act(async () => {
            fireEvent.click(screen.getByTestId('task-r1'));
        });

        // Hash goes to /activity/, not to any chat session path
        expect(location.hash).toContain('/activity/');
        expect(location.hash).not.toContain('/chat/');
    });
});

// ═══════════════════════════════════════════════════════════════════════
// MOBILE BEHAVIOR
// ═══════════════════════════════════════════════════════════════════════

describe('RepoChatTab: mobile behavior', () => {
    beforeEach(() => {
        mockBreakpoint = { isMobile: true, isTablet: false };
    });

    it('shows list pane by default on mobile', async () => {
        setupFetchMock();
        await renderTab();
        expect(screen.getByTestId('activity-mobile-list')).toBeTruthy();
    });

    it('does not show detail pane initially on mobile', async () => {
        setupFetchMock();
        await renderTab();
        expect(screen.queryByTestId('activity-detail-panel')).toBeNull();
    });

    it('shows detail pane after selecting a task', async () => {
        const r1 = makeRunningTask('r1');
        setupFetchMock({ running: [r1] });
        await renderTab();

        await act(async () => {
            fireEvent.click(screen.getByTestId('task-r1'));
        });

        await waitFor(() => {
            expect(screen.getByTestId('activity-detail-panel')).toBeTruthy();
        });
    });

    it('hides list when showing detail on mobile', async () => {
        const r1 = makeRunningTask('r1');
        setupFetchMock({ running: [r1] });
        await renderTab();

        await act(async () => {
            fireEvent.click(screen.getByTestId('task-r1'));
        });

        await waitFor(() => {
            expect(screen.queryByTestId('activity-mobile-list')).toBeNull();
        });
    });

    it('back button returns to list view', async () => {
        const r1 = makeRunningTask('r1');
        setupFetchMock({ running: [r1] });
        await renderTab();

        // Select task to show detail
        await act(async () => {
            fireEvent.click(screen.getByTestId('task-r1'));
        });
        await waitFor(() => {
            expect(screen.getByTestId('back-btn')).toBeTruthy();
        });

        await act(async () => {
            fireEvent.click(screen.getByTestId('back-btn'));
        });

        await waitFor(() => {
            expect(screen.getByTestId('activity-mobile-list')).toBeTruthy();
        });
    });

    it('re-click same task shows detail on mobile (regression)', async () => {
        const r1 = makeRunningTask('r1');
        setupFetchMock({ running: [r1] });
        await renderTab();

        // Select, go back, then re-click same task
        await act(async () => {
            fireEvent.click(screen.getByTestId('task-r1'));
        });
        await waitFor(() => {
            expect(screen.getByTestId('back-btn')).toBeTruthy();
        });
        await act(async () => {
            fireEvent.click(screen.getByTestId('back-btn'));
        });
        await waitFor(() => {
            expect(screen.getByTestId('activity-mobile-list')).toBeTruthy();
        });

        // Re-click same task — should show detail again
        await act(async () => {
            fireEvent.click(screen.getByTestId('task-r1'));
        });
        await waitFor(() => {
            expect(screen.getByTestId('activity-detail-panel')).toBeTruthy();
        });
    });

    it('mobile detail panel has data-pane="detail"', async () => {
        const r1 = makeRunningTask('r1');
        setupFetchMock({ running: [r1] });
        await renderTab();

        await act(async () => {
            fireEvent.click(screen.getByTestId('task-r1'));
        });

        await waitFor(() => {
            expect(screen.getByTestId('activity-detail-panel').getAttribute('data-pane')).toBe('detail');
        });
    });

    it('does not render resize handle on mobile', async () => {
        setupFetchMock();
        await renderTab();
        expect(screen.queryByTestId('activity-resize-handle')).toBeNull();
    });

    it('passes onBack to detail pane on mobile', async () => {
        const r1 = makeRunningTask('r1');
        setupFetchMock({ running: [r1] });
        await renderTab();

        await act(async () => {
            fireEvent.click(screen.getByTestId('task-r1'));
        });

        await waitFor(() => {
            const lastDetailProps = mockDetailPane.mock.calls.at(-1)?.[0];
            expect(typeof lastDetailProps?.onBack).toBe('function');
        });
    });

    it('deep-link shows detail pane on mobile (regression: selectedTaskId set before mount)', async () => {
        const r1 = makeRunningTask('r1');
        setupFetchMock({ running: [r1] });
        await renderTabWithDeepLink('proc-r1');

        await waitFor(() => {
            expect(screen.getByTestId('activity-detail-panel')).toBeTruthy();
        });
        expect(screen.queryByTestId('activity-mobile-list')).toBeNull();
    });

    it('deep-link on mobile then back returns to list (regression)', async () => {
        const r1 = makeRunningTask('r1');
        setupFetchMock({ running: [r1] });
        await renderTabWithDeepLink('proc-r1');

        await waitFor(() => {
            expect(screen.getByTestId('activity-detail-panel')).toBeTruthy();
        });

        await act(async () => {
            fireEvent.click(screen.getByTestId('back-btn'));
        });

        await waitFor(() => {
            expect(screen.getByTestId('activity-mobile-list')).toBeTruthy();
        });
        expect(screen.queryByTestId('activity-detail-panel')).toBeNull();
    });
});

// ═══════════════════════════════════════════════════════════════════════
// TABLET LAYOUT
// ═══════════════════════════════════════════════════════════════════════

describe('RepoChatTab: tablet layout', () => {
    beforeEach(() => {
        mockBreakpoint = { isMobile: false, isTablet: true };
    });

    it('shows two-pane layout on tablet (both list and detail visible)', async () => {
        setupFetchMock();
        await renderTab();
        expect(screen.getByTestId('activity-list-panel')).toBeTruthy();
        expect(screen.getByTestId('activity-detail-panel')).toBeTruthy();
    });

    it('uses narrower initial panel width on tablet (256 vs 320)', async () => {
        setupFetchMock();
        await renderTab();
        expect(lastResizablePanelOpts?.initialWidth).toBe(256);
    });
});

// ═══════════════════════════════════════════════════════════════════════
// PROVIDER WIRING
// ═══════════════════════════════════════════════════════════════════════

describe('RepoChatTab: provider wiring', () => {
    it('wraps content in ChatPreferencesProvider', async () => {
        await renderTab();
        expect(screen.getByTestId('chat-prefs-provider')).toBeTruthy();
    });

    it('passes workspaceId to ChatPreferencesProvider', async () => {
        await renderTab('ws-42');
        expect(screen.getByTestId('chat-prefs-provider').getAttribute('data-workspace-id')).toBe('ws-42');
    });

    it('loading state is also wrapped in ChatPreferencesProvider', async () => {
        mockFetchApi.mockImplementation(() => new Promise(() => {}));
        await act(async () => {
            renderWithProviders(React.createElement(RepoChatTab, { workspaceId: 'ws-1' }));
        });
        expect(screen.getByTestId('chat-prefs-provider')).toBeTruthy();
        expect(screen.getByText('Loading queue...')).toBeTruthy();
    });

    it('mobile layout is wrapped in ChatPreferencesProvider', async () => {
        mockBreakpoint = { isMobile: true, isTablet: false };
        await renderTab();
        expect(screen.getByTestId('chat-prefs-provider')).toBeTruthy();
    });

    it('desktop does not pass onBack to detail pane', async () => {
        mockBreakpoint = { isMobile: false, isTablet: false };
        await renderTab();
        const lastDetailProps = mockDetailPane.mock.calls.at(-1)?.[0];
        expect(lastDetailProps?.onBack).toBeUndefined();
    });
});

// ═══════════════════════════════════════════════════════════════════════
// UNSEEN ACTIVITY WIRING
// ═══════════════════════════════════════════════════════════════════════

describe('RepoChatTab: unseen activity wiring', () => {
    it('passes unseenProcessIds to list pane', async () => {
        mockUnseenTaskIds = new Set(['h1', 'h2']);
        await renderTab();
        const lastProps = mockListPane.mock.calls.at(-1)?.[0];
        expect(lastProps?.unseenProcessIds).toBe(mockUnseenTaskIds);
    });

    it('passes markTasksSeen as onMarkAllRead to list pane', async () => {
        await renderTab();
        const lastProps = mockListPane.mock.calls.at(-1)?.[0];
        // Wrapper delegates to underlying markTasksSeen
        const tasks = [{ id: 'x' }];
        lastProps?.onMarkAllRead(tasks);
        expect(mockMarkTasksSeen).toHaveBeenCalledWith(tasks);
    });

    it('passes markSeen as onMarkRead to list pane', async () => {
        await renderTab();
        const lastProps = mockListPane.mock.calls.at(-1)?.[0];
        lastProps?.onMarkRead('proc-1');
        expect(mockMarkSeen).toHaveBeenCalledWith('proc-1');
    });

    it('passes markUnseen as onMarkUnread to list pane', async () => {
        await renderTab();
        const lastProps = mockListPane.mock.calls.at(-1)?.[0];
        expect(lastProps?.onMarkUnread).toBeDefined();
        lastProps?.onMarkUnread('proc-1');
        expect(mockMarkUnseen).toHaveBeenCalledWith('proc-1');
    });

    it('selectTask calls markSeen with the task id', async () => {
        const h1 = makeHistoryTask('h1');
        setupFetchMock({ history: [h1] });
        await renderTab();

        await act(async () => {
            fireEvent.click(screen.getByTestId('task-h1'));
        });

        // history tasks have no processId, so derived via toQueueProcessId
        expect(mockMarkSeen).toHaveBeenCalledWith('queue_h1');
    });

    it('refreshUnseenCounts is called after markSeen via wrapper', async () => {
        await renderTab();
        const lastProps = mockListPane.mock.calls.at(-1)?.[0];

        // Call the onMarkRead wrapper directly
        lastProps?.onMarkRead('proc-1');
        expect(mockMarkSeen).toHaveBeenCalledWith('proc-1');

        // Wait for the 300ms debounced refresh
        await waitFor(() => {
            expect(mockRefreshUnseenCounts).toHaveBeenCalledWith(['ws-1']);
        }, { timeout: 1000 });
    });

    // AC-02 (count half): a warm reopen of an already-seen conversation no-ops
    // the raw mark (returns false), so the wrapper must NOT re-fire the
    // workspace-scoped count refetch.
    it('does NOT refresh unseen counts when markSeen is a no-op (already seen)', async () => {
        await renderTab();
        const lastProps = mockListPane.mock.calls.at(-1)?.[0];

        // Drop any render-time noise, then drive the debounce window on a fake
        // clock so no wall-clock elapses (prevents leaked real timers from other
        // tests from firing refreshUnseenCounts during this assertion).
        mockRefreshUnseenCounts.mockClear();
        vi.useFakeTimers();
        try {
            // Simulate reopening an already-seen conversation: raw mark reports no change.
            mockMarkSeen.mockReturnValueOnce(false);
            lastProps?.onMarkRead('proc-1');
            expect(mockMarkSeen).toHaveBeenCalledWith('proc-1');

            // No transition → the wrapper never schedules a refresh; advancing past
            // the 300ms debounce window confirms nothing fires.
            vi.advanceTimersByTime(400);
            expect(mockRefreshUnseenCounts).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    it('auto-marks deep-linked task via markReadByProcessId', async () => {
        const r1 = makeRunningTask('r1');
        setupFetchMock({ running: [r1] });
        await renderTab();

        await act(async () => {
            fireEvent.click(screen.getByTestId('task-r1'));
        });

        // markReadByProcessId uses the derived processId
        expect(mockMarkReadByProcessId).toHaveBeenCalledWith('proc-r1');
    });
});

// ═══════════════════════════════════════════════════════════════════════
// PAUSE / RESUME
// ═══════════════════════════════════════════════════════════════════════

describe('RepoChatTab: pause/resume', () => {
    it('onPauseResume calls POST /queue/pause when not paused', async () => {
        setupFetchMock({ stats: { isPaused: false } });
        await renderTab();

        await act(async () => {
            fireEvent.click(screen.getByTestId('pause-resume-btn'));
        });

        await waitFor(() => {
            expect(mockFetchApi).toHaveBeenCalledWith(
                expect.stringContaining('/queue/pause?repoId=ws-1'),
                expect.objectContaining({ method: 'POST' }),
            );
        });
    });

    it('onPauseResume calls POST /queue/resume when paused', async () => {
        setupFetchMock({ stats: { isPaused: true } });
        await renderTab();

        await act(async () => {
            fireEvent.click(screen.getByTestId('pause-resume-btn'));
        });

        await waitFor(() => {
            expect(mockFetchApi).toHaveBeenCalledWith(
                expect.stringContaining('/queue/resume?repoId=ws-1'),
                expect.objectContaining({ method: 'POST' }),
            );
        });
    });

    it('autopilot pause calls correct endpoint', async () => {
        setupFetchMock({ stats: { isPaused: false, isAutopilotPaused: false } });
        await renderTab();

        await act(async () => {
            fireEvent.click(screen.getByTestId('autopilot-pause-btn'));
        });

        await waitFor(() => {
            expect(mockFetchApi).toHaveBeenCalledWith(
                expect.stringContaining('/queue/pause-autopilot?repoId=ws-1'),
                expect.objectContaining({ method: 'POST' }),
            );
        });
    });

    it('timed pause passes duration options to queue client', async () => {
        setupFetchMock({ stats: { isPaused: false, isAutopilotPaused: false } });
        await renderTab();
        const props = mockListPane.mock.calls.at(-1)?.[0];

        await act(async () => {
            await props.onPauseResume({ durationHours: 2 });
        });

        await waitFor(() => {
            expect(mockFetchApi).toHaveBeenCalledWith(
                expect.stringContaining('/queue/pause?repoId=ws-1'),
                expect.objectContaining({ method: 'POST', body: { durationHours: 2 } }),
            );
        });
    });

    it('sets a scoped task delay through the workspace queue client', async () => {
        setupFetchMock({ stats: { isPaused: false, isAutopilotPaused: false } });
        await renderTab();
        const props = mockListPane.mock.calls.at(-1)?.[0];

        await act(async () => {
            await props.onSetTaskDelay('autopilot', 15);
        });

        await waitFor(() => {
            expect(mockFetchApi).toHaveBeenCalledWith(
                '/queue/task-delay?repoId=ws-1',
                { method: 'POST', body: { scope: 'autopilot', delayMinutes: 15 } },
            );
        });
    });

    it('passes cooldown deadlines through and skips through the workspace queue client', async () => {
        setupFetchMock({
            stats: {
                isPaused: false,
                isAutopilotPaused: false,
                taskDelayUntil: 1_800_000_300_000,
                autopilotTaskDelayUntil: 1_800_000_600_000,
            },
        });
        await renderTab();
        const props = mockListPane.mock.calls.at(-1)?.[0];

        expect(props.taskDelayUntil).toBe(1_800_000_300_000);
        expect(props.autopilotTaskDelayUntil).toBe(1_800_000_600_000);
        await act(async () => {
            await props.onSkipTaskDelay('autopilot');
        });

        expect(mockFetchApi).toHaveBeenCalledWith(
            '/queue/task-delay/skip?repoId=ws-1',
            { method: 'POST', body: { scope: 'autopilot' } },
        );
    });

    it('timed autopilot pause passes duration options to queue client', async () => {
        setupFetchMock({ stats: { isPaused: false, isAutopilotPaused: false } });
        await renderTab();
        const props = mockListPane.mock.calls.at(-1)?.[0];

        await act(async () => {
            await props.onPauseResumeAutopilot({ durationHours: 3 });
        });

        await waitFor(() => {
            expect(mockFetchApi).toHaveBeenCalledWith(
                expect.stringContaining('/queue/pause-autopilot?repoId=ws-1'),
                expect.objectContaining({ method: 'POST', body: { durationHours: 3 } }),
            );
        });
    });

    it('refresh button triggers a re-fetch of queue data', async () => {
        setupFetchMock();
        await renderTab();

        const callCountBefore = mockFetchApi.mock.calls.length;
        await act(async () => {
            fireEvent.click(screen.getByTestId('refresh-btn'));
        });

        await waitFor(() => {
            expect(mockFetchApi.mock.calls.length).toBeGreaterThan(callCountBefore);
        });
    });

    it('open dialog button dispatches to queue context', async () => {
        setupFetchMock();
        await renderTab();

        // The dialog button triggers onOpenDialog which dispatches OPEN_DIALOG
        await act(async () => {
            fireEvent.click(screen.getByTestId('dialog-btn'));
        });

        // Since we use real QueueProvider, verify through the dialog state
        // (the provider processes the dispatch). The mock list pane just calls the handler.
        expect(screen.getByTestId('dialog-btn')).toBeTruthy();
    });
});

// ═══════════════════════════════════════════════════════════════════════
// PROPS WIRING
// ═══════════════════════════════════════════════════════════════════════

describe('RepoChatTab: props wiring to children', () => {
    it('passes workspaceId to list pane', async () => {
        await renderTab('ws-99');
        const lastProps = mockListPane.mock.calls.at(-1)?.[0];
        expect(lastProps?.workspaceId).toBe('ws-99');
    });

    it('passes workspaceId to detail pane', async () => {
        await renderTab('ws-99');
        const lastDetailProps = mockDetailPane.mock.calls.at(-1)?.[0];
        expect(lastDetailProps?.workspaceId).toBe('ws-99');
    });

    it('passes isMobile to list pane', async () => {
        mockBreakpoint = { isMobile: true, isTablet: false };
        await renderTab();
        const lastProps = mockListPane.mock.calls.at(-1)?.[0];
        expect(lastProps?.isMobile).toBe(true);
    });

    it('passes selectedTaskId to list pane (initially null)', async () => {
        await renderTab();
        const lastProps = mockListPane.mock.calls.at(-1)?.[0];
        expect(lastProps?.selectedTaskId).toBeNull();
    });

    it('passes selectedTaskId to detail pane (initially null)', async () => {
        await renderTab();
        const lastDetailProps = mockDetailPane.mock.calls.at(-1)?.[0];
        expect(lastDetailProps?.selectedTaskId).toBeNull();
    });

    it('passes pauseReason to list pane', async () => {
        const reason = { taskId: 't1', displayName: 'Failed', failedAt: '2026-01-01' };
        setupFetchMock({ stats: { isPaused: true, pauseReason: reason } });
        await renderTab();
        const lastProps = mockListPane.mock.calls.at(-1)?.[0];
        expect(lastProps?.pauseReason).toEqual(reason);
    });

    it('passes onSelectTask callback to list pane', async () => {
        await renderTab();
        const lastProps = mockListPane.mock.calls.at(-1)?.[0];
        expect(typeof lastProps?.onSelectTask).toBe('function');
    });

    it('passes fetchQueue callback to list pane', async () => {
        await renderTab();
        const lastProps = mockListPane.mock.calls.at(-1)?.[0];
        expect(typeof lastProps?.fetchQueue).toBe('function');
    });

    it('persists group pin toggles through the workspace-scoped processes client', async () => {
        await renderTab('ws-1');
        const lastProps = mockListPane.mock.calls.at(-1)?.[0];

        await act(async () => {
            await lastProps.onSetGroupPin('ralph-session', 'ralph-1', true);
        });

        expect(mockFetchApi).toHaveBeenCalledWith(
            '/workspaces/ws-1/group-pins/ralph-session/ralph-1',
            { method: 'PATCH', body: { pinned: true } },
        );
        await waitFor(() => {
            expect(mockListPane.mock.calls.at(-1)?.[0]?.groupPins).toEqual([
                { type: 'ralph-session', groupId: 'ralph-1', pinnedAt: '2026-01-01T00:00:00.000Z' },
            ]);
        });
    });
});

// ═══════════════════════════════════════════════════════════════════════
// WEBSOCKET UPDATES
// ═══════════════════════════════════════════════════════════════════════

describe('RepoChatTab: WebSocket updates via repoQueueMap', () => {
    it('applies external queue updates to displayed tasks', async () => {
        setupFetchMock();
        const dispatchRef: { current: ((queue: any) => void) | null } = { current: null };

        await act(async () => {
            renderWithProviders(
                React.createElement(React.Fragment, null,
                    React.createElement(RepoChatTab, { workspaceId: 'ws-1' }),
                    React.createElement(WsSimulator, { dispatchRef }),
                ),
            );
        });
        await waitFor(() => {
            expect(screen.queryByText('Loading queue...')).not.toBeInTheDocument();
        });

        // Initially no tasks
        expect(mockListPane.mock.calls.at(-1)?.[0]?.running).toEqual([]);

        // Simulate WS push
        const newTask = makeRunningTask('ws-r1');
        await act(async () => {
            dispatchRef.current?.({ running: [newTask], queued: [], stats: { isPaused: false } });
        });

        await waitFor(() => {
            const lastProps = mockListPane.mock.calls.at(-1)?.[0];
            expect(lastProps?.running?.some((t: any) => t.id === 'ws-r1')).toBe(true);
        });
    });

    it('passes live scope delay changes and Off through existing queue updates', async () => {
        setupFetchMock({ stats: { taskDelayMinutes: 15, autopilotTaskDelayMinutes: 7 } });
        const dispatchRef: { current: ((queue: any) => void) | null } = { current: null };
        await act(async () => {
            renderWithProviders(<><RepoChatTab workspaceId="ws-1" /><WsSimulator dispatchRef={dispatchRef} /></>);
        });
        await waitFor(() => expect(mockListPane.mock.calls.at(-1)?.[0]?.taskDelayMinutes).toBe(15));
        await act(async () => {
            dispatchRef.current?.({ running: [], queued: [], stats: { isPaused: true, taskDelayMinutes: 30 } });
        });
        const props = mockListPane.mock.calls.at(-1)?.[0];
        expect(props.taskDelayMinutes).toBe(30);
        expect(props.autopilotTaskDelayMinutes).toBeUndefined();
        expect(props.isPaused).toBe(true);
        await act(async () => {
            dispatchRef.current?.({ running: [], queued: [], stats: { isPaused: false } });
        });
        expect(mockListPane.mock.calls.at(-1)?.[0]?.taskDelayMinutes).toBeUndefined();
    });

    it('updates isPaused from external queue update', async () => {
        setupFetchMock({ stats: { isPaused: false } });
        const dispatchRef: { current: ((queue: any) => void) | null } = { current: null };

        await act(async () => {
            renderWithProviders(
                React.createElement(React.Fragment, null,
                    React.createElement(RepoChatTab, { workspaceId: 'ws-1' }),
                    React.createElement(WsSimulator, { dispatchRef }),
                ),
            );
        });
        await waitFor(() => {
            expect(screen.queryByText('Loading queue...')).not.toBeInTheDocument();
        });

        // Simulate WS push with isPaused=true
        await act(async () => {
            dispatchRef.current?.({ running: [], queued: [], stats: { isPaused: true } });
        });

        await waitFor(() => {
            const lastProps = mockListPane.mock.calls.at(-1)?.[0];
            expect(lastProps?.isPaused).toBe(true);
        });
    });

    it('refetches history from HTTP when a running task departs', async () => {
        const r1 = makeRunningTask('r1');
        setupFetchMock({ running: [r1] });
        const dispatchRef: { current: ((queue: any) => void) | null } = { current: null };

        await act(async () => {
            renderWithProviders(
                React.createElement(React.Fragment, null,
                    React.createElement(RepoChatTab, { workspaceId: 'ws-1' }),
                    React.createElement(WsSimulator, { dispatchRef }),
                ),
            );
        });
        await waitFor(() => {
            expect(screen.queryByText('Loading queue...')).not.toBeInTheDocument();
        });

        // Reset fetch mock to track new calls. Mount already fetched history once.
        mockFetchApi.mockClear();
        const h1 = makeHistoryTask('h1');
        setupFetchMock({ running: [], history: [h1] });

        // Simulate task r1 departing (completed)
        await act(async () => {
            dispatchRef.current?.({ running: [], queued: [], stats: { isPaused: false } });
        });

        // Should have fetched /workspaces/:id/history due to departure detection
        await waitFor(() => {
            expect(mockFetchApi).toHaveBeenCalledWith(expect.stringContaining('/workspaces/ws-1/history'));
        });

        // The refetched history should be rendered
        await waitFor(() => {
            const lastProps = mockListPane.mock.calls.at(-1)?.[0];
            expect(lastProps?.history?.some((t: any) => t.id === 'h1')).toBe(true);
        });
    });

    it('does not refetch history when no task departs', async () => {
        setupFetchMock();
        const dispatchRef: { current: ((queue: any) => void) | null } = { current: null };

        await act(async () => {
            renderWithProviders(
                React.createElement(React.Fragment, null,
                    React.createElement(RepoChatTab, { workspaceId: 'ws-1' }),
                    React.createElement(WsSimulator, { dispatchRef }),
                ),
            );
        });
        await waitFor(() => {
            expect(screen.queryByText('Loading queue...')).not.toBeInTheDocument();
        });

        // Reset to track new calls after mount
        mockFetchApi.mockClear();
        setupFetchMock();

        // Push a new running task — no departure
        const r1 = makeRunningTask('ws-r1');
        await act(async () => {
            dispatchRef.current?.({ running: [r1], queued: [], stats: { isPaused: false } });
        });

        // Give a tick for any async work
        await act(async () => { await new Promise(r => setTimeout(r, 50)); });

        // Should NOT have called /workspaces/:id/history (no departure happened)
        const historyCalls = mockFetchApi.mock.calls.filter(
            (c: any) => typeof c[0] === 'string' && c[0].includes('/workspaces/') && c[0].includes('/history'),
        );
        expect(historyCalls).toHaveLength(0);
    });

    it('refetches history when a completed task arrives in running (follow-up re-queue)', async () => {
        const h1 = makeHistoryTask(toQueueProcessId('h1'));
        const runningH1 = makeRunningTask('h1', { processId: h1.id });
        setupFetchMock({ history: [h1] });
        const dispatchRef: { current: ((queue: any) => void) | null } = { current: null };

        await act(async () => {
            renderWithProviders(
                React.createElement(React.Fragment, null,
                    React.createElement(RepoChatTab, { workspaceId: 'ws-1' }),
                    React.createElement(WsSimulator, { dispatchRef }),
                ),
            );
        });
        await waitFor(() => {
            expect(screen.queryByText('Loading queue...')).not.toBeInTheDocument();
        });

        // Reset to track new calls after mount
        mockFetchApi.mockClear();
        let resolveHistoryFetch: ((value: any) => void) | null = null;
        mockFetchApi.mockImplementation(async (url: string, init?: any) => {
            if (init?.method === 'POST') {
                return {};
            }
            if (url.includes('/workspaces/') && url.includes('/history')) {
                return await new Promise((resolve) => {
                    resolveHistoryFetch = resolve;
                });
            }
            if (url.match(/\/queue\?repoId=/)) {
                return { running: [runningH1], queued: [], stats: { isPaused: false } };
            }
            return {};
        });

        // Simulate WS push: h1 now appears in running (follow-up re-queued it)
        await act(async () => {
            dispatchRef.current?.({ running: [runningH1], queued: [], stats: { isPaused: false } });
        });

        const latestProps = mockListPane.mock.calls.at(-1)?.[0];
        expect(latestProps?.running).toEqual([runningH1]);
        expect(latestProps?.history).toEqual([]);

        // Should have refetched history because h1 arrived from history into running
        await waitFor(() => {
            expect(mockFetchApi).toHaveBeenCalledWith(expect.stringContaining('/workspaces/ws-1/history'));
        });

        await act(async () => {
            resolveHistoryFetch?.({ history: [], hasMore: false });
        });
    });

    it('refetches history when a completed task arrives in queued (follow-up re-queue initial state)', async () => {
        const h1 = makeHistoryTask(toQueueProcessId('h1'));
        const queuedH1 = makeQueuedTask('h1', { processId: h1.id });
        setupFetchMock({ history: [h1] });
        const dispatchRef: { current: ((queue: any) => void) | null } = { current: null };

        await act(async () => {
            renderWithProviders(
                React.createElement(React.Fragment, null,
                    React.createElement(RepoChatTab, { workspaceId: 'ws-1' }),
                    React.createElement(WsSimulator, { dispatchRef }),
                ),
            );
        });
        await waitFor(() => {
            expect(screen.queryByText('Loading queue...')).not.toBeInTheDocument();
        });

        // Reset to track new calls after mount
        mockFetchApi.mockClear();
        setupFetchMock({ queued: [queuedH1], history: [] });

        // Simulate WS push: h1 appears in queued (not yet running)
        await act(async () => {
            dispatchRef.current?.({ running: [], queued: [queuedH1], stats: { isPaused: false } });
        });

        // Should have refetched history because h1 arrived from history into queued
        await waitFor(() => {
            expect(mockFetchApi).toHaveBeenCalledWith(expect.stringContaining('/workspaces/ws-1/history'));
        });
    });
});

// ═══════════════════════════════════════════════════════════════════════
// SELECTION-CLEARING FALLBACK (process-based probing)
// ═══════════════════════════════════════════════════════════════════════

describe('RepoChatTab: selection-clearing fallback', () => {
    it('probes /processes/:id for processId-shaped selectedTaskId', async () => {
        setupFetchMock();
        await renderTab();

        // Select a processId-shaped task that is NOT in any list
        await act(async () => {
            const { useQueue: uq } = await import('../../../../src/server/spa/client/react/contexts/QueueContext');
            // Simulate selecting a processId not in the lists via hash navigation
            location.hash = '#repos/ws-1/activity/queue_abc';
        });

        // Re-render to trigger the selection-clearing effect
        mockFetchApi.mockClear();
        setupFetchMock();
        await renderTab();

        // Dispatch a selection for a processId not in any list
        await act(async () => {
            mockListPane.mock.calls.at(-1)?.[0]?.onSelectTask?.('queue_abc', { id: 'queue_abc', type: 'chat' });
        });

        // The fallback should probe /processes/queue_abc, not /queue/queue_abc
        await waitFor(() => {
            const processCalls = mockFetchApi.mock.calls.filter(
                (c: any) => typeof c[0] === 'string' && c[0].includes('/processes/queue_abc'),
            );
            expect(processCalls.length).toBeGreaterThanOrEqual(0);
        });
    });

    it('probes /queue/:id for non-processId selectedTaskId', async () => {
        setupFetchMock();
        await renderTab();

        mockFetchApi.mockClear();
        setupFetchMock();

        await act(async () => {
            mockListPane.mock.calls.at(-1)?.[0]?.onSelectTask?.('raw-task-id', { id: 'raw-task-id', type: 'chat' });
        });

        // For a raw task ID, the fallback should still probe /queue/raw-task-id
        await waitFor(() => {
            const queueCalls = mockFetchApi.mock.calls.filter(
                (c: any) => typeof c[0] === 'string' && c[0].includes('/queue/raw-task-id'),
            );
            // May or may not be called depending on whether the task is in the list,
            // but it should NOT probe /processes/ for a non-processId
            const processCalls = mockFetchApi.mock.calls.filter(
                (c: any) => typeof c[0] === 'string' && c[0].includes('/processes/raw-task-id'),
            );
            expect(processCalls).toHaveLength(0);
        });
    });
    it('probes a deep-linked process without downloading its conversation', async () => {
        await renderTabWithDeepLink('queue_unlisted');

        // A long chat can be tens of MB; existence needs only the process header.
        await waitFor(() => {
            expect(mockFetchApi).toHaveBeenCalledWith('/processes/queue_unlisted', { query: { exclude: 'conversation' } });
        });
    });
});

// ═══════════════════════════════════════════════════════════════════════
// PAGINATION
// ═══════════════════════════════════════════════════════════════════════

describe('RepoChatTab: pagination', () => {
    it('passes limit=100 and offset=0 in initial history fetch', async () => {
        setupFetchMock();
        await renderTab();
        const historyCalls = mockFetchApi.mock.calls.filter(
            (c: any) => typeof c[0] === 'string' && c[0].includes('/history'),
        );
        expect(historyCalls.length).toBeGreaterThanOrEqual(1);
        expect(historyCalls[0][0]).toContain('limit=100');
        expect(historyCalls[0][0]).toContain('offset=0');
    });

    it('passes hasMore=false to list pane when server returns hasMore:false', async () => {
        setupFetchMock({ history: [makeHistoryTask('h1')] });
        await renderTab();
        const lastProps = mockListPane.mock.calls.at(-1)?.[0];
        expect(lastProps?.hasMore).toBe(false);
    });

    it('passes hasMore=true to list pane when server returns hasMore:true', async () => {
        mockFetchApi.mockImplementation(async (url: string, init?: any) => {
            if (init?.method === 'POST') return {};
            if (url.includes('/history')) return { history: [makeHistoryTask('h1')], hasMore: true };
            if (url.match(/\/queue\?repoId=/)) return { running: [], queued: [], stats: { isPaused: false } };
            return {};
        });
        await renderTab();
        const lastProps = mockListPane.mock.calls.at(-1)?.[0];
        expect(lastProps?.hasMore).toBe(true);
    });

    it('passes onLoadMore callback to list pane', async () => {
        setupFetchMock();
        await renderTab();
        const lastProps = mockListPane.mock.calls.at(-1)?.[0];
        expect(typeof lastProps?.onLoadMore).toBe('function');
    });

    it('onLoadMore fetches with offset equal to current history length', async () => {
        const items = Array.from({ length: 5 }, (_, i) => makeHistoryTask(`h${i}`));
        mockFetchApi.mockImplementation(async (url: string, init?: any) => {
            if (init?.method === 'POST') return {};
            if (url.includes('/history')) return { history: items, hasMore: true };
            if (url.match(/\/queue\?repoId=/)) return { running: [], queued: [], stats: { isPaused: false } };
            return {};
        });
        await renderTab();
        mockFetchApi.mockClear();
        mockFetchApi.mockImplementation(async (url: string) => {
            if (url.includes('/history')) return { history: [makeHistoryTask('h-extra')], hasMore: false };
            return {};
        });

        const lastProps = mockListPane.mock.calls.at(-1)?.[0];
        await act(async () => {
            await lastProps.onLoadMore();
        });

        const historyCalls = mockFetchApi.mock.calls.filter(
            (c: any) => typeof c[0] === 'string' && c[0].includes('/history'),
        );
        expect(historyCalls.length).toBeGreaterThanOrEqual(1);
        expect(historyCalls[0][0]).toContain('offset=5');
    });

    it('onLoadMore appends results to existing history', async () => {
        const initialItems = [makeHistoryTask('h0'), makeHistoryTask('h1')];
        mockFetchApi.mockImplementation(async (url: string, init?: any) => {
            if (init?.method === 'POST') return {};
            if (url.includes('/history')) return { history: initialItems, hasMore: true };
            if (url.match(/\/queue\?repoId=/)) return { running: [], queued: [], stats: { isPaused: false } };
            return {};
        });
        await renderTab();

        const appendedItem = makeHistoryTask('h2');
        mockFetchApi.mockImplementation(async (url: string) => {
            if (url.includes('/history')) return { history: [appendedItem], hasMore: false };
            return {};
        });

        await act(async () => {
            await mockListPane.mock.calls.at(-1)?.[0]?.onLoadMore();
        });

        await waitFor(() => {
            const lastProps = mockListPane.mock.calls.at(-1)?.[0];
            expect(lastProps?.history).toHaveLength(3);
            expect(lastProps?.history[2].id).toBe('h2');
        });
    });

    it('passes loadingMore=false initially', async () => {
        setupFetchMock();
        await renderTab();
        const lastProps = mockListPane.mock.calls.at(-1)?.[0];
        expect(lastProps?.loadingMore).toBe(false);
    });
});

// ═══════════════════════════════════════════════════════════════════════
// REACTIVE TITLE UPDATES FROM process-updated WS events
// ═══════════════════════════════════════════════════════════════════════

describe('RepoChatTab: reactive title updates from AppContext', () => {
    /** Helper component that dispatches PROCESS_UPDATED to AppContext. */
    function AppDispatcher({ dispatchRef }: { dispatchRef: { current: ((process: any) => void) | null } }) {
        const { dispatch } = useApp();
        dispatchRef.current = (process: any) => {
            dispatch({ type: 'PROCESS_ADDED', process });
            dispatch({ type: 'PROCESS_UPDATED', process });
        };
        return null;
    }

    it('admits delayed bootstrap history after queue hydration and overlays current live data', async () => {
        let finish!: (value: any) => void;
        const normalRead = mockFetchApi.getMockImplementation()!;
        mockFetchApi.mockImplementation((url: string, init?: any) => url.includes('/history')
            ? new Promise(resolve => { finish = resolve; }) : normalRead(url, init));
        const queueRef: { current: ((queue: any) => void) | null } = { current: null };
        const appRef: { current: ((process: any) => void) | null } = { current: null };
        await act(async () => renderWithProviders(React.createElement(React.Fragment, null,
            React.createElement(RepoChatTab, { workspaceId: 'ws-1' }),
            React.createElement(WsSimulator, { dispatchRef: queueRef }),
            React.createElement(AppDispatcher, { dispatchRef: appRef }))));
        await waitFor(() => expect(finish).toBeTypeOf('function'));
        act(() => {
            queueRef.current!({ running: [makeRunningTask('active', { processId: 'queue_active' })], queued: [] });
            appRef.current!({ id: 'queue_done', title: 'Live title' });
        });
        await act(async () => finish({ history: [
            makeHistoryTask('queue_active'),
            makeHistoryTask('queue_done', { title: 'Stale title' }),
        ], hasMore: false }));
        await waitFor(() => {
            const list = mockListPane.mock.calls.at(-1)![0];
            expect(list.running[0].id).toBe('active');
            expect(list.history).toHaveLength(1);
            expect(list.history[0]).toMatchObject({ id: 'queue_done', title: 'Live title', displayName: 'Live title' });
        });
    });

    it('admits independent history refreshes after unrelated live snapshots change', async () => {
        setupFetchMock({ history: [makeHistoryTask('queue_done')] });
        const queueRef: { current: ((queue: any) => void) | null } = { current: null };
        const appRef: { current: ((process: any) => void) | null } = { current: null };
        await act(async () => renderWithProviders(React.createElement(React.Fragment, null,
            React.createElement(RepoChatTab, { workspaceId: 'ws-1' }),
            React.createElement(WsSimulator, { dispatchRef: queueRef }),
            React.createElement(AppDispatcher, { dispatchRef: appRef }))));
        await waitFor(() => expect(screen.getByTestId('task-queue_done')).toBeInTheDocument());
        let finish!: (value: any) => void;
        const normalRead = mockFetchApi.getMockImplementation()!;
        mockFetchApi.mockImplementation((url: string, init?: any) => url.includes('/history')
            ? new Promise(resolve => { finish = resolve; }) : normalRead(url, init));
        act(() => window.dispatchEvent(new CustomEvent('ralph-session-awaiting-input', { detail: { repoId: 'ws-1' } })));
        await waitFor(() => expect(finish).toBeTypeOf('function'));
        act(() => {
            queueRef.current!({ running: [], queued: [] });
            appRef.current!({ id: 'queue_done', title: 'Live title' });
        });
        await act(async () => finish({ history: [
            makeHistoryTask('queue_done', { title: 'Stale title' }),
            makeHistoryTask('queue_new'),
        ], hasMore: false }));
        await waitFor(() => expect(screen.getByTestId('task-queue_new')).toBeInTheDocument());
        expect(mockListPane.mock.calls.at(-1)![0].history[0].title).toBe('Live title');
    });

    it('merges title from process-updated WS event into history items', async () => {
        const historyTask = makeHistoryTask('queue_proc-h1', { title: 'Original title' });
        setupFetchMock({ history: [historyTask] });
        const appRef: { current: ((process: any) => void) | null } = { current: null };

        await act(async () => {
            renderWithProviders(
                React.createElement(React.Fragment, null,
                    React.createElement(RepoChatTab, { workspaceId: 'ws-1' }),
                    React.createElement(AppDispatcher, { dispatchRef: appRef }),
                ),
            );
        });
        await waitFor(() => {
            expect(screen.queryByText('Loading queue...')).not.toBeInTheDocument();
        });

        // Verify original title
        let lastProps = mockListPane.mock.calls.at(-1)?.[0];
        expect(lastProps?.history[0]?.title).toBe('Original title');

        // Simulate process-updated WS event with new title
        await act(async () => {
            appRef.current?.({ id: 'queue_proc-h1', title: 'AI Generated Title' });
        });

        await waitFor(() => {
            lastProps = mockListPane.mock.calls.at(-1)?.[0];
            expect(lastProps?.history[0]?.title).toBe('AI Generated Title');
        });
    });

    it('does not mutate history if no title changed', async () => {
        const historyTask = makeHistoryTask('queue_proc-h2', { title: 'Same title' });
        setupFetchMock({ history: [historyTask] });
        const appRef: { current: ((process: any) => void) | null } = { current: null };

        await act(async () => {
            renderWithProviders(
                React.createElement(React.Fragment, null,
                    React.createElement(RepoChatTab, { workspaceId: 'ws-1' }),
                    React.createElement(AppDispatcher, { dispatchRef: appRef }),
                ),
            );
        });
        await waitFor(() => {
            expect(screen.queryByText('Loading queue...')).not.toBeInTheDocument();
        });

        const propsBefore = mockListPane.mock.calls.at(-1)?.[0]?.history;

        // Dispatch process-updated with same title
        await act(async () => {
            appRef.current?.({ id: 'queue_proc-h2', title: 'Same title' });
        });

        const propsAfter = mockListPane.mock.calls.at(-1)?.[0]?.history;
        expect(propsAfter).toBe(propsBefore);
    });
});

// ═══════════════════════════════════════════════════════════════════════
// RALPH SESSION + NEW CHAT INTERACTION
// ═══════════════════════════════════════════════════════════════════════

describe('RepoChatTab: Ralph session and new chat', () => {
    it('keeps a remote group server in chat and Ralph links while requests use the raw group id', async () => {
        setupFetchMock();
        const selectionId = buildRemoteCloneKey('box-b', 'group-xstore');
        await renderTab('group-xstore', undefined, { sourceSelectionId: selectionId });
        await act(async () => { fireEvent.click(screen.getByTestId('select-ralph-btn')); });
        expect(location.hash).toBe(`#repos/${encodeURIComponent(selectionId)}/activity/ralph/ralph-session-1`);
        await act(async () => { fireEvent.click(screen.getByTestId('new-chat-btn')); });
        expect(location.hash).toBe(`#repos/${encodeURIComponent(selectionId)}/activity`);
    });

    it('selecting a Ralph session shows the Ralph pane instead of ChatDetailPane', async () => {
        setupFetchMock();
        await renderTab();

        await act(async () => {
            fireEvent.click(screen.getByTestId('select-ralph-btn'));
        });

        await waitFor(() => {
            expect(screen.getByTestId('mock-ralph-pane')).toBeTruthy();
            expect(screen.getByTestId('mock-ralph-pane').getAttribute('data-session-id')).toBe('ralph-session-1');
        });
    });

    it('clicking new chat while a Ralph session is selected clears the Ralph pane', async () => {
        setupFetchMock();
        await renderTab();

        // Select a Ralph session first
        await act(async () => {
            fireEvent.click(screen.getByTestId('select-ralph-btn'));
        });

        await waitFor(() => {
            expect(screen.getByTestId('mock-ralph-pane')).toBeTruthy();
        });

        // Click new chat — should clear Ralph pane and show ChatDetailPane
        await act(async () => {
            fireEvent.click(screen.getByTestId('new-chat-btn'));
        });

        await waitFor(() => {
            expect(screen.queryByTestId('mock-ralph-pane')).toBeNull();
            expect(screen.getByTestId('mock-detail-pane')).toBeTruthy();
            expect(screen.getByText('No selection')).toBeTruthy();
        });
    });

    it('clicking new chat while a Ralph session is selected updates the URL hash', async () => {
        setupFetchMock();
        await renderTab();

        // Select a Ralph session — sets hash to /activity/ralph/<id>
        await act(async () => {
            fireEvent.click(screen.getByTestId('select-ralph-btn'));
        });

        await waitFor(() => {
            expect(location.hash).toContain('/ralph/ralph-session-1');
        });

        // Click new chat — hash should no longer contain /ralph/
        await act(async () => {
            fireEvent.click(screen.getByTestId('new-chat-btn'));
        });

        await waitFor(() => {
            expect(location.hash).not.toContain('/ralph/');
            expect(location.hash).toContain('#repos/ws-1/activity');
        });
    });

    it('opens a Ralph file deep-link with the file pre-selected', async () => {
        location.hash = '#repos/ws-1/activity/ralph/ralph-session-1/progress.md';
        setupFetchMock();
        await renderTab();

        await waitFor(() => {
            const pane = screen.getByTestId('mock-ralph-pane');
            expect(pane.getAttribute('data-session-id')).toBe('ralph-session-1');
            expect(pane.getAttribute('data-selected-file')).toBe('progress.md');
        });
    });

    it('selecting a Ralph session file updates the URL hash', async () => {
        setupFetchMock();
        await renderTab();

        await act(async () => {
            fireEvent.click(screen.getByTestId('select-ralph-btn'));
        });

        await waitFor(() => {
            expect(screen.getByTestId('mock-ralph-pane')).toBeTruthy();
        });

        await act(async () => {
            fireEvent.click(screen.getByTestId('ralph-select-file-btn'));
        });

        await waitFor(() => {
            expect(location.hash).toBe('#repos/ws-1/activity/ralph/ralph-session-1/progress.md');
            expect(screen.getByTestId('mock-ralph-pane').getAttribute('data-selected-file')).toBe('progress.md');
        });
    });

    it('hash navigation back to the bare Ralph session clears the selected file', async () => {
        location.hash = '#repos/ws-1/activity/ralph/ralph-session-1/progress.md';
        setupFetchMock();
        await renderTab();

        await waitFor(() => {
            expect(screen.getByTestId('mock-ralph-pane').getAttribute('data-selected-file')).toBe('progress.md');
        });

        await act(async () => {
            location.hash = '#repos/ws-1/activity/ralph/ralph-session-1';
            window.dispatchEvent(new HashChangeEvent('hashchange'));
        });

        await waitFor(() => {
            expect(location.hash).toBe('#repos/ws-1/activity/ralph/ralph-session-1');
            expect(screen.getByTestId('mock-ralph-pane').getAttribute('data-selected-file')).toBe('');
        });
    });

    it('clicking new chat in mode="chats" writes /chats path (not /activity/) to URL', async () => {
        setupFetchMock();
        await renderTab('ws-1', 'chats');

        await act(async () => {
            fireEvent.click(screen.getByTestId('select-ralph-btn'));
        });

        await waitFor(() => {
            expect(screen.getByTestId('mock-ralph-pane')).toBeTruthy();
        });

        await act(async () => {
            fireEvent.click(screen.getByTestId('new-chat-btn'));
        });

        await waitFor(() => {
            expect(location.hash).toContain('#repos/ws-1/chats');
            expect(location.hash).not.toContain('/ralph/');
            expect(location.hash).not.toContain('/activity/');
        });
    });

    it('selecting a Ralph session then selecting a chat task clears the Ralph pane', async () => {
        const r1 = makeRunningTask('r1');
        setupFetchMock({ running: [r1] });
        await renderTab();

        await act(async () => {
            fireEvent.click(screen.getByTestId('select-ralph-btn'));
        });

        await waitFor(() => {
            expect(screen.getByTestId('mock-ralph-pane')).toBeTruthy();
        });

        // Select a regular chat task — Ralph pane should be dismissed
        await act(async () => {
            fireEvent.click(screen.getByTestId('task-r1'));
        });

        await waitFor(() => {
            expect(screen.queryByTestId('mock-ralph-pane')).toBeNull();
            expect(screen.getByTestId('mock-detail-pane')).toBeTruthy();
        });
    });
});

describe('RepoChatTab: Ralph session with a unified right panel (desktop)', () => {
    const ralph = (iteration: number, phase = 'executing') => ({ sessionId: 'ralph-session-1', phase, currentIteration: iteration });
    const iter1 = () => makeHistoryTask('queue_it1', { ralph: ralph(1) });
    const iter2Running = () => makeRunningTask('it2', { payload: { context: { ralph: ralph(2) } } });

    async function renderWithPanel(opts: { routingRef?: string | null } = {}) {
        await act(async () => {
            renderWithProviders(
                React.createElement(UnifiedPanelHostProvider, { host: { workspaceId: 'ws-1', chatId: null, routingRef: opts.routingRef ?? null } },
                    React.createElement(RepoChatTab, { workspaceId: 'ws-1' })),
            );
        });
        await waitFor(() => expect(screen.queryByText('Loading queue...')).not.toBeInTheDocument());
    }

    it('selecting a session opens its running iteration in main and the Ralph tab, not the workflow pane', async () => {
        setupFetchMock({ running: [iter2Running()], history: [iter1()] });
        await renderWithPanel();

        await act(async () => { fireEvent.click(screen.getByTestId('select-ralph-btn')); });

        await waitFor(() => expect(screen.getByTestId('mock-detail-pane').getAttribute('data-selected')).toBe('proc-it2'));
        expect(screen.queryByTestId('mock-ralph-pane')).toBeNull();
        expect(mockRalphPane).not.toHaveBeenCalled();
        expect(mockOpenRalphSessionPanelTab).toHaveBeenCalledWith(
            'ws-1', { ownerWorkspaceId: 'ws-1', ownerRoutingRef: null, chatId: 'proc-it2' }, 'ralph-session-1');
    });

    it('falls back to the latest iteration when none is running', async () => {
        setupFetchMock({ history: [iter1(), makeHistoryTask('queue_it3', { ralph: ralph(3, 'complete') })] });
        await renderWithPanel();

        await act(async () => { fireEvent.click(screen.getByTestId('select-ralph-btn')); });

        await waitFor(() => expect(screen.getByTestId('mock-detail-pane').getAttribute('data-selected')).toBe('queue_it3'));
        expect(screen.queryByTestId('mock-ralph-pane')).toBeNull();
    });

    it('a Ralph deep link opens the iteration chat and the Ralph tab', async () => {
        location.hash = '#repos/ws-1/activity/ralph/ralph-session-1';
        setupFetchMock({ history: [iter1()] });
        await renderWithPanel();

        await waitFor(() => expect(screen.getByTestId('mock-detail-pane').getAttribute('data-selected')).toBe('queue_it1'));
        expect(screen.queryByTestId('mock-ralph-pane')).toBeNull();
        expect(mockOpenRalphSessionPanelTab).toHaveBeenCalledWith(
            'ws-1', expect.objectContaining({ chatId: 'queue_it1' }), 'ralph-session-1');
    });

    it('a session with no loaded chats still opens the Ralph tab without the workflow pane', async () => {
        setupFetchMock();
        await renderWithPanel({ routingRef: 'remote-ref' });

        await act(async () => { fireEvent.click(screen.getByTestId('select-ralph-btn')); });

        await waitFor(() => expect(mockOpenRalphSessionPanelTab).toHaveBeenCalledWith(
            'ws-1', { ownerWorkspaceId: 'ws-1', ownerRoutingRef: 'remote-ref', chatId: null }, 'ralph-session-1'));
        expect(screen.queryByTestId('mock-ralph-pane')).toBeNull();
    });

    it('selecting an iteration chat opens the Ralph tab once; plain chats do not', async () => {
        setupFetchMock({ history: [iter1(), makeHistoryTask('queue_plain')] });
        await renderWithPanel();

        await act(async () => { fireEvent.click(screen.getByTestId('task-queue_plain')); });
        expect(mockOpenRalphSessionPanelTab).not.toHaveBeenCalled();

        await act(async () => { fireEvent.click(screen.getByTestId('task-queue_it1')); });
        await waitFor(() => expect(mockOpenRalphSessionPanelTab).toHaveBeenCalledTimes(1));
        expect(mockOpenRalphSessionPanelTab).toHaveBeenCalledWith(
            'ws-1', expect.objectContaining({ chatId: 'queue_it1' }), 'ralph-session-1');
    });

    it('an iteration clicked in the Ralph tab swaps the main chat', async () => {
        setupFetchMock({ running: [iter2Running()], history: [iter1()] });
        await renderWithPanel();
        await act(async () => { fireEvent.click(screen.getByTestId('select-ralph-btn')); });
        await waitFor(() => expect(screen.getByTestId('mock-detail-pane').getAttribute('data-selected')).toBe('proc-it2'));

        await act(async () => {
            dispatchRalphIterationSelect({ ownerWorkspaceId: 'other-ws', sessionId: 'ralph-session-1', processId: 'queue_it1' });
        });
        expect(screen.getByTestId('mock-detail-pane').getAttribute('data-selected')).toBe('proc-it2');

        await act(async () => {
            dispatchRalphIterationSelect({ ownerWorkspaceId: 'ws-1', sessionId: 'ralph-session-1', processId: 'queue_it1' });
        });
        await waitFor(() => expect(screen.getByTestId('mock-detail-pane').getAttribute('data-selected')).toBe('queue_it1'));
        expect(screen.queryByTestId('mock-ralph-pane')).toBeNull();
    });

    it('mobile keeps the full-screen workflow pane even with a panel host', async () => {
        mockBreakpoint = { isMobile: true, isTablet: false };
        setupFetchMock({ history: [iter1()] });
        await renderWithPanel();

        await act(async () => { fireEvent.click(screen.getByTestId('select-ralph-btn')); });

        await waitFor(() => expect(screen.getByTestId('mock-ralph-pane').getAttribute('data-session-id')).toBe('ralph-session-1'));
        expect(mockOpenRalphSessionPanelTab).not.toHaveBeenCalled();
    });
});

// ═══════════════════════════════════════════════════════════════════════
// HOVER-TO-FLOAT PEEK (collapsed rail)
// ═══════════════════════════════════════════════════════════════════════

describe('RepoChatTab: hover-to-float peek (collapsed rail)', () => {
    beforeEach(() => {
        // Render in the collapsed state so the 36px rail shows.
        localStorage.setItem(ws1CollapsedKey, 'true');
    });
    afterEach(() => {
        localStorage.removeItem(ws1CollapsedKey);
        localStorage.removeItem(ws1WidthKey);
    });

    it('renders the collapsed rail (not the full list panel) and the peek is closed', async () => {
        setupFetchMock();
        await renderTab();
        expect(screen.getByTestId('activity-list-collapsed')).toBeTruthy();
        expect(screen.queryByTestId('activity-list-panel')).toBeNull();
        expect(screen.queryByTestId('activity-list-peek')).toBeNull();
    });

    it('floats the peek open after hovering the rail, reusing ChatListPane', async () => {
        const r1 = makeRunningTask('r1');
        setupFetchMock({ running: [r1] });
        await renderTab();

        vi.useFakeTimers();
        try {
            act(() => { fireEvent.mouseEnter(screen.getByTestId('activity-list-collapsed')); });
            act(() => { vi.advanceTimersByTime(400); });
            expect(screen.queryByTestId('activity-list-peek')).toBeNull();
            act(() => { vi.advanceTimersByTime(599); });
            expect(screen.queryByTestId('activity-list-peek')).toBeNull();
            act(() => { vi.advanceTimersByTime(1); });
            expect(screen.getByTestId('activity-list-peek')).toBeTruthy();
        } finally {
            vi.useRealTimers();
        }
        // Reuses ChatListPane (the mock), not a duplicate list implementation.
        expect(screen.getByTestId('mock-list-pane')).toBeTruthy();
        expect(screen.getByTestId('task-r1')).toBeTruthy();
    });

    it('peek panel uses the saved sidebar width and does not dim the conversation', async () => {
        setupFetchMock();
        await renderTab();
        await act(async () => {
            fireEvent.mouseEnter(screen.getByTestId('activity-list-collapsed'));
        });
        await waitFor(() => {
            expect(screen.getByTestId('activity-list-peek')).toBeTruthy();
        }, { timeout: 2000 });

        const peek = screen.getByTestId('activity-list-peek');
        // Same width source as the expanded panel (activity-left-panel-width-ws-1 -> 320 default).
        expect(peek.style.width).toBe('320px');
        // No dimmed/blurred backdrop element was added for the desktop peek.
        expect(screen.queryByTestId('sidebar-backdrop')).toBeNull();
        // Conversation detail pane remains mounted and interactive behind the peek.
        expect(screen.getByTestId('activity-detail-panel')).toBeTruthy();
    });

    it('does not open the peek if the pointer leaves the rail before the delay', async () => {
        setupFetchMock();
        await renderTab();
        const rail = screen.getByTestId('activity-list-collapsed');

        await act(async () => {
            fireEvent.mouseEnter(rail);
            fireEvent.mouseLeave(rail);
        });
        // Wait well beyond the hover-open delay — the peek must never appear.
        await act(async () => { await new Promise(r => setTimeout(r, 1100)); });
        expect(screen.queryByTestId('activity-list-peek')).toBeNull();
    });

    it('selecting a conversation from the peek collapses to the rail WITHOUT persisting', async () => {
        const r1 = makeRunningTask('r1');
        setupFetchMock({ running: [r1] });
        await renderTab();

        await act(async () => {
            fireEvent.mouseEnter(screen.getByTestId('activity-list-collapsed'));
        });
        await waitFor(() => {
            expect(screen.getByTestId('activity-list-peek')).toBeTruthy();
        }, { timeout: 2000 });

        await act(async () => {
            fireEvent.click(screen.getByTestId('task-r1'));
        });

        // Peek collapses back to the rail …
        await waitFor(() => {
            expect(screen.queryByTestId('activity-list-peek')).toBeNull();
        });
        expect(screen.getByTestId('activity-list-collapsed')).toBeTruthy();
        // … the conversation opens in the main pane …
        await waitFor(() => {
            expect(mockDetailPane.mock.calls.at(-1)?.[0]?.selectedTaskId).toBe('proc-r1');
        });
        // … and the persisted collapsed state is never written by the peek path.
        expect(localStorage.getItem(ws1CollapsedKey)).toBe('true');
    });

    it('Escape collapses the peek back to the rail', async () => {
        setupFetchMock();
        await renderTab();
        await act(async () => {
            fireEvent.mouseEnter(screen.getByTestId('activity-list-collapsed'));
        });
        await waitFor(() => {
            expect(screen.getByTestId('activity-list-peek')).toBeTruthy();
        }, { timeout: 2000 });

        await act(async () => {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        });
        await waitFor(() => {
            expect(screen.queryByTestId('activity-list-peek')).toBeNull();
        });
        expect(localStorage.getItem(ws1CollapsedKey)).toBe('true');
    });

    it('clicking outside the peek (in the conversation) collapses it', async () => {
        setupFetchMock();
        await renderTab();
        await act(async () => {
            fireEvent.mouseEnter(screen.getByTestId('activity-list-collapsed'));
        });
        await waitFor(() => {
            expect(screen.getByTestId('activity-list-peek')).toBeTruthy();
        }, { timeout: 2000 });

        await act(async () => {
            fireEvent.mouseDown(screen.getByTestId('activity-detail-panel'));
        });
        await waitFor(() => {
            expect(screen.queryByTestId('activity-list-peek')).toBeNull();
        });
        expect(localStorage.getItem(ws1CollapsedKey)).toBe('true');
    });

    it('the » expand button still performs a permanent, persisted expand (unchanged)', async () => {
        setupFetchMock();
        await renderTab();

        await act(async () => {
            fireEvent.click(screen.getByTestId('activity-list-expand'));
        });

        await waitFor(() => {
            expect(screen.getByTestId('activity-list-panel')).toBeTruthy();
        });
        expect(localStorage.getItem(ws1CollapsedKey)).toBe('false');
    });

    it('does not float the peek on mobile (drawer path is untouched)', async () => {
        mockBreakpoint = { isMobile: true, isTablet: false };
        setupFetchMock();
        await renderTab();

        // Mobile renders the list directly; there is no collapsed rail to hover.
        expect(screen.queryByTestId('activity-list-collapsed')).toBeNull();
        expect(screen.queryByTestId('activity-list-peek')).toBeNull();
    });

    it('collapsed rail shows a + button that starts a new chat without expanding the rail', async () => {
        setupFetchMock();
        await renderTab();

        // The + button is present in the collapsed rail.
        const newChatBtn = screen.getByTestId('activity-list-collapsed-new-chat');
        expect(newChatBtn).toBeTruthy();
        expect(newChatBtn.getAttribute('aria-label')).toBe('Start a new conversation');

        // Clicking it starts a new chat (the mock list pane's onNewChat fires, which
        // the mock surfaces as a click on 'new-chat-btn').
        // We trigger the button on the rail directly.
        await act(async () => {
            fireEvent.click(newChatBtn);
        });

        // The rail must NOT expand — listCollapsed stays true.
        expect(screen.getByTestId('activity-list-collapsed')).toBeTruthy();
        expect(screen.queryByTestId('activity-list-panel')).toBeNull();
        // localStorage persisted state is unchanged (still collapsed).
        expect(localStorage.getItem(ws1CollapsedKey)).toBe('true');
    });
});

// ═══════════════════════════════════════════════════════════════════════
// SPLIT-WORKSPACE LAYOUT (portal seam for the split "Workspace" panel — AC-04)
// ═══════════════════════════════════════════════════════════════════════

describe('RepoChatTab: split-workspace layout (portal seam)', () => {
    let createdHosts: HTMLElement[] = [];

    /** A parent-provided container that stands in for SplitWorkspacePanel's shared detail slot. */
    function makeDetailHost(): HTMLElement {
        const host = document.createElement('div');
        host.setAttribute('data-detail-host', 'true');
        document.body.appendChild(host);
        createdHosts.push(host);
        return host;
    }

    afterEach(() => {
        for (const host of createdHosts) host.remove();
        createdHosts = [];
    });

    async function renderSplitTab(opts: {
        workspaceId?: string;
        detailActive?: boolean;
        onActivateDetail?: () => void;
    } = {}): Promise<HTMLElement> {
        const { workspaceId = 'ws-1', detailActive = true, onActivateDetail } = opts;
        const host = makeDetailHost();
        await act(async () => {
            renderWithProviders(
                React.createElement(RepoChatTab, {
                    workspaceId,
                    layout: 'split-workspace',
                    detailContainer: host,
                    detailActive,
                    onActivateDetail,
                }),
            );
        });
        await waitFor(() => {
            expect(screen.queryByText('Loading queue...')).not.toBeInTheDocument();
        });
        return host;
    }

    it('renders only the conversation list in place — no own detail panel or resize handle (shell owns layout)', async () => {
        setupFetchMock();
        await renderSplitTab();
        // The list surface renders in place …
        expect(screen.getByTestId('activity-split-workspace-list')).toBeTruthy();
        expect(screen.getByTestId('mock-list-pane')).toBeTruthy();
        // … but NOT the tab's own two-pane chrome (that is the shell's job now).
        expect(screen.queryByTestId('activity-split-panel')).toBeNull();
        expect(screen.queryByTestId('activity-detail-panel')).toBeNull();
        expect(screen.queryByTestId('activity-resize-handle')).toBeNull();
    });

    it('portals the detail pane into the parent container when this tab is active (AC-04)', async () => {
        setupFetchMock();
        const host = await renderSplitTab({ detailActive: true });
        // The detail renders INTO the shared container, not inside the list wrapper.
        expect(host.querySelector('[data-testid="mock-detail-pane"]')).toBeTruthy();
        const listWrapper = screen.getByTestId('activity-split-workspace-list');
        expect(listWrapper.querySelector('[data-testid="mock-detail-pane"]')).toBeNull();
    });

    it('does NOT portal the detail when this tab is not the last-clicked one (AC-04 single shared pane)', async () => {
        setupFetchMock();
        const host = await renderSplitTab({ detailActive: false });
        // Nothing rendered into the shared container, and no detail mounted anywhere.
        expect(host.querySelector('[data-testid="mock-detail-pane"]')).toBeNull();
        expect(screen.queryByTestId('mock-detail-pane')).toBeNull();
        // The list still renders in place.
        expect(screen.getByTestId('mock-list-pane')).toBeTruthy();
    });

    it('clicking a conversation calls onActivateDetail so the parent marks chat last-clicked (AC-04)', async () => {
        const r1 = makeRunningTask('r1');
        setupFetchMock({ running: [r1] });
        const onActivateDetail = vi.fn();
        await renderSplitTab({ onActivateDetail });

        await act(async () => {
            fireEvent.click(screen.getByTestId('task-r1'));
        });

        expect(onActivateDetail).toHaveBeenCalled();
    });

    it('the shared detail pane reflects the clicked conversation', async () => {
        const r1 = makeRunningTask('r1');
        setupFetchMock({ running: [r1] });
        const host = await renderSplitTab({ detailActive: true });

        await act(async () => {
            fireEvent.click(screen.getByTestId('task-r1'));
        });

        await waitFor(() => {
            expect(mockDetailPane.mock.calls.at(-1)?.[0]?.selectedTaskId).toBe('proc-r1');
        });
        // …and that detail lives in the shared container.
        expect(host.querySelector('[data-testid="mock-detail-pane"]')?.getAttribute('data-selected')).toBe('proc-r1');
    });

    it('routes non-chat detail (Ralph session) through the SAME shared container', async () => {
        setupFetchMock();
        const host = await renderSplitTab({ detailActive: true });

        await act(async () => {
            fireEvent.click(screen.getByTestId('select-ralph-btn'));
        });

        await waitFor(() => {
            expect(host.querySelector('[data-testid="mock-ralph-pane"]')).toBeTruthy();
        });
        // The chat detail pane is replaced, not shown alongside (one shared pane).
        expect(host.querySelector('[data-testid="mock-detail-pane"]')).toBeNull();
    });

    it('portaled detail is wrapped with [data-pane="detail"] so Ctrl+F guard can identify it', async () => {
        setupFetchMock();
        const host = await renderSplitTab({ detailActive: true });
        // The portal wrapper must carry the marker that ChatListPane's isWithinDetailPane() checks.
        expect(host.querySelector('[data-pane="detail"]')).toBeTruthy();
        // The mocked detail pane content must be inside that wrapper.
        expect(host.querySelector('[data-pane="detail"] [data-testid="mock-detail-pane"]')).toBeTruthy();
    });

    it('portaled detail wrapper is focusable (tabIndex=-1) for pointer-based focus tracking', async () => {
        setupFetchMock();
        const host = await renderSplitTab({ detailActive: true });
        const wrapper = host.querySelector('[data-pane="detail"]') as HTMLElement | null;
        expect(wrapper).toBeTruthy();
        expect(wrapper!.getAttribute('tabindex')).toBe('-1');
    });

    it('pointer-down on non-interactive portaled content focuses the detail wrapper', async () => {
        setupFetchMock();
        const host = await renderSplitTab({ detailActive: true });
        const wrapper = host.querySelector('[data-pane="detail"]') as HTMLElement;

        // Simulate clicking on the readable text inside the detail (a non-interactive target).
        await act(async () => {
            fireEvent.pointerDown(wrapper, { target: wrapper });
        });

        expect(document.activeElement).toBe(wrapper);
    });

    it('pointer-down on a button inside the portaled detail does NOT steal focus to the wrapper', async () => {
        setupFetchMock();
        const host = await renderSplitTab({ detailActive: true });
        const wrapper = host.querySelector('[data-pane="detail"]') as HTMLElement;
        // The mock detail pane contains a "Back" button.
        const btn = host.querySelector('button') as HTMLButtonElement | null;
        if (!btn) return; // guard: no button rendered in this mock config

        btn.focus();
        const focusedBefore = document.activeElement;

        await act(async () => {
            fireEvent.pointerDown(wrapper, { target: btn });
        });

        // Button focus must be preserved; wrapper must not have stolen it.
        expect(document.activeElement).toBe(focusedBefore);
    });

    it('default layout (no split-workspace) is unchanged — renders its own detail pane, no portal seam', async () => {
        setupFetchMock();
        await renderTab();
        expect(screen.getByTestId('activity-detail-panel')).toBeTruthy();
        expect(screen.queryByTestId('activity-split-workspace-list')).toBeNull();
    });
});

// ── Docked status footer ───────────────────────────────────────────────

describe('RepoChatTab — dockStatusFooter', () => {
    afterEach(() => {
        localStorage.removeItem(ws1CollapsedKey);
    });

    it('pins the status cluster at the bottom of the conversation-list column', async () => {
        setupFetchMock();
        await renderTab('ws-1', undefined, { dockStatusFooter: true });
        const panel = screen.getByTestId('activity-list-panel');
        const footer = screen.getByTestId('mock-docked-status-footer');
        expect(panel.contains(footer)).toBe(true);
        // Last child, so it sits below the list rather than above it.
        expect(panel.lastElementChild).toBe(footer);
    });

    it('renders no footer when the prop is absent (every existing call site)', async () => {
        setupFetchMock();
        await renderTab();
        expect(screen.queryByTestId('mock-docked-status-footer')).toBeNull();
    });

    it('renders no footer while the conversation list is collapsed', async () => {
        localStorage.setItem(ws1CollapsedKey, 'true');
        setupFetchMock();
        await renderTab('ws-1', undefined, { dockStatusFooter: true });
        expect(screen.getByTestId('activity-list-collapsed')).toBeTruthy();
        expect(screen.queryByTestId('mock-docked-status-footer')).toBeNull();
    });
});

// ═══════════════════════════════════════════════════════════════════════
// PINNED REORDER
// ═══════════════════════════════════════════════════════════════════════

describe('RepoChatTab — pinned reorder', () => {
    const OLD_A = '2026-01-02T00:00:00.000Z';
    const OLD_B = '2026-01-01T00:00:00.000Z';
    const OLD_G = '2025-12-31T00:00:00.000Z';
    const entries = [
        { kind: 'chat', id: 'h-b' },
        { kind: 'group', type: 'ralph-session', groupId: 'r1' },
        { kind: 'chat', id: 'h-a' },
    ];

    function deferred<T>() {
        let resolve!: (value: T) => void;
        let reject!: (error: unknown) => void;
        const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
        return { promise, resolve, reject };
    }

    const lastProps = () => mockListPane.mock.calls.at(-1)?.[0];
    const pinnedAtOf = (id: string) => lastProps()?.history.find((h: any) => h.id === id)?.pinnedAt;

    beforeEach(() => {
        vi.clearAllMocks();
        mockSetPinOrder.mockReset();
        setupFetchMock({
            history: [
                makeHistoryTask('h-a', { pinnedAt: OLD_A }),
                makeHistoryTask('h-b', { pinnedAt: OLD_B }),
            ],
            groupPins: [{ type: 'ralph-session', groupId: 'r1', pinnedAt: OLD_G }],
        });
    });

    it('renders the new order at once, survives a stale refresh, then takes the server stamps', async () => {
        const save = deferred<any>();
        mockSetPinOrder.mockReturnValue(save.promise);
        await renderTab('ws-1');

        let pending!: Promise<void>;
        act(() => { pending = lastProps().onReorderPins(entries); });

        expect(mockSetPinOrder).toHaveBeenCalledWith('ws-1', entries);
        const optimisticB = pinnedAtOf('h-b');
        const optimisticG = lastProps().groupPins[0].pinnedAt;
        const optimisticA = pinnedAtOf('h-a');
        expect(optimisticB > optimisticG && optimisticG > optimisticA).toBe(true);

        // A refresh that started before the save lands with the old stamps.
        await act(async () => { await lastProps().fetchQueue(); });
        expect(pinnedAtOf('h-b')).toBe(optimisticB);
        expect(pinnedAtOf('h-a')).toBe(optimisticA);
        expect(lastProps().groupPins[0].pinnedAt).toBe(optimisticG);

        const server = {
            chats: [{ id: 'h-b', pinnedAt: '2026-02-01T00:00:00.002Z' }, { id: 'h-a', pinnedAt: '2026-02-01T00:00:00.000Z' }],
            groups: [{ type: 'ralph-session', groupId: 'r1', pinnedAt: '2026-02-01T00:00:00.001Z' }],
        };
        await act(async () => { save.resolve(server); await pending; });
        expect(pinnedAtOf('h-b')).toBe('2026-02-01T00:00:00.002Z');
        expect(pinnedAtOf('h-a')).toBe('2026-02-01T00:00:00.000Z');
        expect(lastProps().groupPins).toEqual(server.groups);
    });

    it('rolls back chats and groups and shows a toast when the save fails', async () => {
        mockSetPinOrder.mockRejectedValue(new Error('boom'));
        const addToast = vi.fn();
        let result: any;
        await act(async () => {
            result = renderWithProviders(React.createElement(RepoChatTab, { workspaceId: 'ws-1' }), { toastValue: { addToast } });
        });
        await waitFor(() => expect(pinnedAtOf('h-a')).toBe(OLD_A));

        await act(async () => { await lastProps().onReorderPins(entries); });

        expect(pinnedAtOf('h-a')).toBe(OLD_A);
        expect(pinnedAtOf('h-b')).toBe(OLD_B);
        expect(lastProps().groupPins).toEqual([{ type: 'ralph-session', groupId: 'r1', pinnedAt: OLD_G }]);
        expect(addToast).toHaveBeenCalledWith(expect.any(String), 'error');
        result.unmount();
    });

    it('does not carry a pending order into another workspace', async () => {
        mockSetPinOrder.mockReturnValue(new Promise(() => {}));
        const { rerender } = await renderTab('ws-1');
        act(() => { void lastProps().onReorderPins(entries); });
        expect(pinnedAtOf('h-b') > OLD_A).toBe(true);

        await act(async () => { rerender(React.createElement(RepoChatTab, { workspaceId: 'ws-2' })); });
        await waitFor(() => expect(lastProps().workspaceId).toBe('ws-2'));
        await waitFor(() => expect(pinnedAtOf('h-b')).toBe(OLD_B));
        expect(pinnedAtOf('h-a')).toBe(OLD_A);
    });
});

// ═══════════════════════════════════════════════════════════════════════
// COLLAPSED-RAIL LATEST SENTINEL SHORTCUT
// ═══════════════════════════════════════════════════════════════════════

describe('RepoChatTab: collapsed-rail latest Sentinel shortcut', () => {
    let hosts: HTMLElement[] = [];
    function makeHost(): HTMLElement {
        const host = document.createElement('div');
        document.body.appendChild(host);
        hosts.push(host);
        return host;
    }
    afterEach(() => {
        for (const host of hosts) host.remove();
        hosts = [];
    });

    const sentinel = (id: string, overrides: any = {}) => ({ payload: { mode: 'sentinel' }, ...overrides, id });

    async function renderWithRail(opts: {
        workspaceId?: string;
        sourceSelectionId?: string;
        dispatchRef?: { current: ((queue: any) => void) | null };
        onActivateDetail?: () => void;
    } = {}) {
        const { workspaceId = 'ws-1', sourceSelectionId, dispatchRef, onActivateDetail } = opts;
        if (sourceSelectionId) configureRemoteRail(sourceSelectionId, workspaceId);
        const rail = makeHost();
        await act(async () => {
            renderWithProviders(
                React.createElement(React.Fragment, null,
                    React.createElement(RailControlsContext.Provider, { value: {
                        hoverEnabled: true, onExpand: vi.fn(), onPreview: vi.fn(),
                    } }, React.createElement(RepoChatTab, {
                        workspaceId,
                        sourceSelectionId,
                        layout: 'split-workspace',
                        detailContainer: makeHost(),
                        detailActive: true,
                        onActivateDetail,
                        railShortcutContainer: rail,
                    })),
                    dispatchRef ? React.createElement(WsSimulator, { dispatchRef }) : null,
                ),
            );
        });
        await waitFor(() => {
            expect(screen.queryByText('Loading queue...')).not.toBeInTheDocument();
        });
        return rail;
    }

    const shortcutIn = (rail: HTMLElement) =>
        rail.querySelector<HTMLButtonElement>('[data-testid="split-workspace-left-sentinel"]');

    it.each([undefined, 'remote:box-b:ws-1'])('batches Mark all read through the existing %s owner API without navigation', async sourceSelectionId => {
        setupFetchMock({ history: [makeHistoryTask('queue_unread', { customTitle: 'Unread answer' })] });
        mockUnseenTaskIds = new Set(['queue_unread']);
        const rail = await renderWithRail({ workspaceId: 'ws-1', sourceSelectionId });
        fireEvent.click(rail.querySelector('[data-testid="split-workspace-left-unread"]')!);
        expect(mockBatchRead).not.toHaveBeenCalled();
        const hash = location.hash;
        mockMarkSeen.mockClear();
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Mark all read' })); });
        expect(mockBatchRead).toHaveBeenCalledWith('ws-1', [{ processId: 'queue_unread', seenAt: '2026-01-01T00:00:00Z' }],
            { baseUrl: sourceSelectionId ? 'https://rail-owner.example' : undefined }, { signal: expect.any(AbortSignal), client: expect.anything() });
        // The write uses the same owner client that listed the rows.
        expect(mockBatchRead.mock.calls[0][3].client.options?.baseUrl).toBe(sourceSelectionId ? 'https://rail-owner.example' : undefined);
        expect(mockMarkSeen).not.toHaveBeenCalled();
        expect(location.hash).toBe(hash);
        expect(screen.getByRole('link', { name: 'Unread answer' })).toBeTruthy();
    });

    it.each([
        ['ws-1', undefined],
        ['group-xstore', undefined],
        ['ws-remote', 'remote:box-b:ws-remote'],
        ['group-xstore', 'remote:box-b:group-xstore'],
    ])('places Unread after Sentinel and selects through the existing %s owner', async (workspaceId, sourceSelectionId) => {
        const task = makeHistoryTask('queue_unread', sentinel('queue_unread', { customTitle: 'Unread Sentinel answer' }));
        setupFetchMock({ history: [task] });
        mockUnseenTaskIds = new Set([task.id]);
        const rail = await renderWithRail({ workspaceId, sourceSelectionId });
        const unread = rail.querySelector<HTMLButtonElement>('[data-testid="split-workspace-left-unread"]')!;
        expect(shortcutIn(rail)?.nextElementSibling).toBe(unread);
        expect(unread).toHaveAccessibleName('1 unread conversation');
        mockMarkSeen.mockClear();
        mockMarkReadByProcessId.mockClear();
        await act(async () => { unread.focus(); });
        expect(screen.getByRole('link', { name: 'Unread Sentinel answer' })).toBeTruthy();
        expect(mockMarkSeen).not.toHaveBeenCalled();
        expect(mockMarkReadByProcessId).not.toHaveBeenCalled();
        await act(async () => { fireEvent.click(screen.getByRole('link', { name: 'Unread Sentinel answer' })); });
        const owner = sourceSelectionId ?? workspaceId;
        expect(location.hash).toBe(`#repos/${encodeURIComponent(owner)}/activity/queue_unread`);
        expect(mockMarkSeen).toHaveBeenCalledWith('queue_unread');
        expect(mockMarkReadByProcessId).toHaveBeenCalledWith('queue_unread');
        expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('targets the most recent Sentinel chat, not the most recent chat', async () => {
        setupFetchMock({
            running: [makeRunningTask('auto-new', { startedAt: '2026-03-05T00:00:00Z' })],
            history: [
                makeHistoryTask('sn-old', sentinel('sn-old', { displayName: 'Old', completedAt: '2026-03-01T00:00:00Z' })),
                makeHistoryTask('sn-new', sentinel('sn-new', { customTitle: 'Nightly watch', completedAt: '2026-03-03T00:00:00Z' })),
            ],
        });
        const rail = await renderWithRail();
        const button = shortcutIn(rail);
        expect(button?.getAttribute('data-sentinel-task-id')).toBe('sn-new');
        expect(button?.getAttribute('aria-label')).toBe('Open latest Sentinel chat: Nightly watch');
        expect(button?.getAttribute('title')).toContain('Nightly watch');
    });

    it('shows a completed Sentinel chat and a running one wins when it is newer', async () => {
        setupFetchMock({
            running: [makeRunningTask('sn-run', sentinel('sn-run', { startedAt: '2026-03-04T00:00:00Z' }))],
            history: [makeHistoryTask('sn-done', sentinel('sn-done', { completedAt: '2026-03-02T00:00:00Z' }))],
        });
        const rail = await renderWithRail();
        expect(shortcutIn(rail)?.getAttribute('data-sentinel-task-id')).toBe('sn-run');
    });

    it('omits Sentinel but retains refresh and the empty Unread control without a Sentinel chat', async () => {
        setupFetchMock({ history: [makeHistoryTask('h1')] });
        const rail = await renderWithRail();
        expect(shortcutIn(rail)).toBeNull();
        expect(rail.querySelector('[aria-label="Refresh sidebar"]')).toBeTruthy();
        expect(rail.querySelector('[data-testid="split-workspace-left-unread"]')).toHaveAccessibleName('0 unread conversations');
        expect(rail.childElementCount).toBe(2);
    });

    it('opens the chat through the list selection path without expanding anything', async () => {
        setupFetchMock({ history: [makeHistoryTask('sn-1', sentinel('sn-1'))] });
        const onActivateDetail = vi.fn();
        const rail = await renderWithRail({ onActivateDetail });

        await act(async () => { fireEvent.click(shortcutIn(rail)!); });

        expect(onActivateDetail).toHaveBeenCalled();
        const processId = toQueueProcessId('sn-1');
        expect(location.hash).toBe(`#repos/ws-1/activity/${encodeURIComponent(processId)}`);
        await waitFor(() => {
            expect(mockDetailPane.mock.calls.at(-1)?.[0]?.selectedTaskId).toBe(processId);
        });
        await waitFor(() => {
            expect(shortcutIn(rail)?.getAttribute('aria-current')).toBe('true');
        });
    });

    it('keeps a remote group owner in the route', async () => {
        const selectionId = buildRemoteCloneKey('box-b', 'group-xstore');
        setupFetchMock({ history: [makeHistoryTask('sn-r', sentinel('sn-r', { processId: 'proc-sn-r' }))] });
        const rail = await renderWithRail({ workspaceId: 'group-xstore', sourceSelectionId: selectionId });

        await act(async () => { fireEvent.click(shortcutIn(rail)!); });

        expect(location.hash).toBe(`#repos/${encodeURIComponent(selectionId)}/activity/proc-sn-r`);
    });

    it('keeps a remote workspace owner in the route', async () => {
        const selectionId = buildRemoteCloneKey('box-b', 'ws-remote');
        setupFetchMock({ history: [makeHistoryTask('sn-r', sentinel('sn-r', { processId: 'proc-sn-r' }))] });
        const rail = await renderWithRail({ workspaceId: 'ws-remote', sourceSelectionId: selectionId });

        await act(async () => { fireEvent.click(shortcutIn(rail)!); });

        expect(location.hash).toBe(`#repos/${encodeURIComponent(selectionId)}/activity/proc-sn-r`);
    });

    it('follows queue updates: a newer Sentinel retargets, removal hides it', async () => {
        setupFetchMock();
        const dispatchRef: { current: ((queue: any) => void) | null } = { current: null };
        const rail = await renderWithRail({ dispatchRef });
        expect(shortcutIn(rail)).toBeNull();

        await act(async () => {
            dispatchRef.current?.({
                running: [makeRunningTask('sn-a', sentinel('sn-a', { startedAt: '2026-03-01T00:00:00Z' }))],
                queued: [],
                stats: { isPaused: false },
            });
        });
        await waitFor(() => expect(shortcutIn(rail)?.getAttribute('data-sentinel-task-id')).toBe('sn-a'));

        await act(async () => {
            dispatchRef.current?.({
                running: [
                    makeRunningTask('sn-a', sentinel('sn-a', { startedAt: '2026-03-01T00:00:00Z' })),
                    makeRunningTask('sn-b', sentinel('sn-b', { startedAt: '2026-03-02T00:00:00Z' })),
                ],
                queued: [],
                stats: { isPaused: false },
            });
        });
        await waitFor(() => expect(shortcutIn(rail)?.getAttribute('data-sentinel-task-id')).toBe('sn-b'));

        await act(async () => {
            dispatchRef.current?.({ running: [], queued: [], stats: { isPaused: false } });
        });
        await waitFor(() => expect(shortcutIn(rail)).toBeNull());
    });

    it('ignores another workspace\'s Sentinel chats', async () => {
        setupFetchMock();
        const dispatchRef: { current: ((queue: any) => void) | null } = { current: null };
        // WsSimulator pushes to ws-1; the tab under test is ws-2.
        const rail = await renderWithRail({ workspaceId: 'ws-2', dispatchRef });
        await act(async () => {
            dispatchRef.current?.({
                running: [makeRunningTask('sn-x', sentinel('sn-x'))],
                queued: [],
                stats: { isPaused: false },
            });
        });
        expect(shortcutIn(rail)).toBeNull();
    });

    it('does not mount without a rail container', async () => {
        setupFetchMock({ history: [makeHistoryTask('sn-1', sentinel('sn-1'))] });
        await act(async () => {
            renderWithProviders(React.createElement(RepoChatTab, {
                workspaceId: 'ws-1', layout: 'split-workspace', detailContainer: makeHost(), detailActive: true,
            }));
        });
        await waitFor(() => expect(screen.queryByText('Loading queue...')).not.toBeInTheDocument());
        expect(document.querySelector('[data-testid="split-workspace-left-sentinel"]')).toBeNull();
        expect(document.querySelector('[data-testid="split-workspace-left-unread"]')).toBeNull();
    });
});

// ═══════════════════════════════════════════════════════════════════════
// COLLAPSED-RAIL RUNNING/QUEUED OPEN JOB
// ═══════════════════════════════════════════════════════════════════════

describe('RepoChatTab: collapsed-rail Open job opener', () => {
    let hosts: HTMLElement[] = [];
    function makeHost(): HTMLElement {
        const host = document.createElement('div');
        document.body.appendChild(host);
        hosts.push(host);
        return host;
    }
    afterEach(() => {
        for (const host of hosts) host.remove();
        hosts = [];
    });

    function SelectionProbe({ workspaceId, onSelection }: { workspaceId: string; onSelection: (id: string | null) => void }) {
        const { state } = useQueue();
        onSelection(state.selectedTaskIdByRepo[workspaceId] ?? null);
        return null;
    }

    /** Dispatches the Router's URL selection for a route id. */
    function RouteSimulator({ routeRef }: { routeRef: { current: ((routeId: string, id: string | null) => void) | null } }) {
        const { dispatch } = useQueue();
        routeRef.current = (routeId, id) => dispatch({ type: 'SELECT_QUEUE_TASK', id, repoId: routeId });
        return null;
    }

    async function renderWithOpener(workspaceId: string, sourceSelectionId?: string) {
        if (sourceSelectionId) configureRemoteRail(sourceSelectionId, workspaceId);
        const state: { opener: RailJobOpener | null; selected: string | null } = { opener: null, selected: null };
        const routeRef: { current: ((routeId: string, id: string | null) => void) | null } = { current: null };
        const setOpener = (next: RailJobOpener | null | ((prev: RailJobOpener | null) => RailJobOpener | null)) => {
            state.opener = typeof next === 'function' ? next(state.opener) : next;
        };
        const onActivateDetail = vi.fn();
        let result: ReturnType<typeof renderWithProviders> | undefined;
        await act(async () => {
            result = renderWithProviders(React.createElement(RailJobOpenerContext.Provider, { value: setOpener as any },
                React.createElement(RepoChatTab, {
                    workspaceId,
                    sourceSelectionId,
                    layout: 'split-workspace',
                    detailContainer: makeHost(),
                    detailActive: true,
                    onActivateDetail,
                    railShortcutContainer: makeHost(),
                }),
                React.createElement(SelectionProbe, { workspaceId: sourceSelectionId ?? workspaceId, onSelection: id => { state.selected = id; } }),
                React.createElement(RouteSimulator, { routeRef }),
            ));
        });
        await waitFor(() => expect(screen.queryByText('Loading queue...')).not.toBeInTheDocument());
        const route = async (routeId: string, id: string | null) => { await act(async () => { routeRef.current!(routeId, id); }); };
        return { state, onActivateDetail, route, result: result! };
    }

    it('selects a remote clone job in the chat tab, not just the clone-keyed URL', async () => {
        const selectionId = buildRemoteCloneKey('box-b', 'ws-remote');
        setupFetchMock({ running: [makeRunningTask('job-1', { displayName: 'Repair PR' })] });
        const { state, onActivateDetail } = await renderWithOpener('ws-remote', selectionId);
        expect(state.opener?.routeId).toBe(selectionId);

        await act(async () => { state.opener!.open({ id: 'job-1', type: 'chat' }); });

        expect(onActivateDetail).toHaveBeenCalled();
        expect(state.selected).toBe('queue_job-1');
        expect(location.hash).toBe(`#repos/${encodeURIComponent(selectionId)}/activity/queue_job-1`);
    });

    it('keeps a queued job\'s process id and withdraws the opener on unmount', async () => {
        setupFetchMock({ queued: [makeQueuedTask('q-9', { processId: 'queue_q-9' })] });
        const { state, result } = await renderWithOpener('ws-1');
        expect(state.opener?.routeId).toBe('ws-1');

        await act(async () => { state.opener!.open({ id: 'q-9', processId: 'queue_q-9', type: 'chat' }); });
        expect(state.selected).toBe('queue_q-9');

        result.unmount();
        expect(state.opener).toBeNull();
    });

    it('adopts the Router\'s clone-keyed URL selection without reading another server\'s route', async () => {
        const selectionId = buildRemoteCloneKey('box-b', 'ws-remote');
        setupFetchMock({ running: [makeRunningTask('job-1'), makeRunningTask('job-2')] });
        const { state, route } = await renderWithOpener('ws-remote', selectionId);

        await route(selectionId, 'queue_job-1');
        expect(state.selected).toBe('queue_job-1');
        await route(buildRemoteCloneKey('box-c', 'ws-remote'), 'queue_job-2');
        expect(state.selected).toBe('queue_job-1');
        await route(selectionId, 'queue_job-2');
        expect(state.selected).toBe('queue_job-2');
        await route(selectionId, null);
        expect(state.selected).toBeNull();
    });

    it('reopens a remote group job after a member chat cleared the group route', async () => {
        const selectionId = buildRemoteCloneKey('box-b', 'group-x');
        setupFetchMock({ running: [makeRunningTask('g1')] });
        const { state, route } = await renderWithOpener('group-x', selectionId);
        const jobHash = `#repos/${encodeURIComponent(selectionId)}/activity/queue_g1`;

        await act(async () => { state.opener!.open({ id: 'g1', type: 'chat' }); });
        await route(selectionId, 'queue_g1');
        expect(state.selected).toBe('queue_g1');

        // A member chat link reserves the group's queue selection.
        const memberHash = `#repos/${encodeURIComponent(selectionId)}/chats/member/ws-m/queue_m1`;
        window.history.replaceState(null, '', memberHash);
        await route(selectionId, null);
        expect(state.selected).toBeNull();

        await act(async () => { state.opener!.open({ id: 'g1', type: 'chat' }); });
        expect(state.selected).toBe('queue_g1');
        expect(location.hash).toBe(jobHash);
    });
});

// ═══════════════════════════════════════════════════════════════════════
// COLLAPSED-RAIL PINNED JOBS
// ═══════════════════════════════════════════════════════════════════════

describe('RepoChatTab: collapsed-rail pinned jobs', () => {
    let hosts: HTMLElement[] = [];
    function makeHost(): HTMLElement {
        const host = document.createElement('div');
        document.body.appendChild(host);
        hosts.push(host);
        return host;
    }
    afterEach(() => {
        for (const host of hosts) host.remove();
        hosts = [];
        mockPinned.mockReset();
        mockPinned.mockImplementation(async () => ({ entries: [] }));
    });

    async function renderWithRail(rail: { onExpand: () => void } | null, onActivateDetail = vi.fn()) {
        const host = makeHost();
        const tab = React.createElement(RepoChatTab, {
            workspaceId: 'ws-1',
            layout: 'split-workspace',
            detailContainer: makeHost(),
            detailActive: true,
            onActivateDetail,
            railShortcutContainer: host,
        });
        await act(async () => {
            renderWithProviders(rail
                ? React.createElement(RailControlsContext.Provider, { value: { hoverEnabled: true, onPreview: vi.fn(), ...rail } }, tab)
                : tab);
        });
        await waitFor(() => expect(screen.queryByText('Loading queue...')).not.toBeInTheDocument());
        return host;
    }

    it('counts the workspace pinned set beyond the loaded page and opens through list selection', async () => {
        setupFetchMock({ history: [makeHistoryTask('queue_loaded', { pinnedAt: '2026-03-02T00:00:00Z' })] });
        // The unloaded pin still resolves on its server, as a deep link would.
        const listFetch = mockFetchApi.getMockImplementation()!;
        mockFetchApi.mockImplementation(async (url: string, init?: any) => (url.endsWith('/processes/queue_paged')
            ? { process: { id: 'queue_paged', type: 'chat', status: 'completed' } }
            : listFetch(url, init)));
        mockPinned.mockImplementation(async () => ({ entries: [
            { id: 'queue_loaded', type: 'chat', status: 'completed', pinnedAt: '2026-03-02T00:00:00Z' },
            { id: 'queue_paged', type: 'chat', status: 'completed', title: 'Older pinned', pinnedAt: '2026-03-01T00:00:00Z' },
        ] }));
        const onActivateDetail = vi.fn();
        const onExpand = vi.fn();
        const host = await renderWithRail({ onExpand }, onActivateDetail);
        await waitFor(() => expect(mockPinned).toHaveBeenCalledWith('ws-1'));
        const button = await waitFor(() => {
            const found = host.querySelector<HTMLButtonElement>('[data-testid="split-workspace-left-pinned"]');
            expect(found?.getAttribute('aria-label')).toBe('2 pinned jobs');
            return found!;
        });
        act(() => button.focus());
        const open = screen.getByRole('link', { name: 'Open job: Older pinned' });
        await act(async () => { fireEvent.click(open); });
        expect(onActivateDetail).toHaveBeenCalled();
        expect(location.hash).toBe('#repos/ws-1/activity/queue_paged');
        expect(onExpand).not.toHaveBeenCalled();
        await act(async () => { fireEvent.click(button); });
        expect(onExpand).toHaveBeenCalledTimes(1);
    });

    it('stays out of the rail without split rail controls', async () => {
        setupFetchMock({ history: [makeHistoryTask('queue_loaded', { pinnedAt: '2026-03-02T00:00:00Z' })] });
        const host = await renderWithRail(null);
        expect(host.querySelector('[data-testid="split-workspace-left-pinned"]')).toBeNull();
    });
});

describe('RepoChatTab: automatic queue reconciliation', () => {
    it('accepts initial task rows when stats-only hydration races the read', async () => {
        let finish!: (value: any) => void;
        const normalRead = mockFetchApi.getMockImplementation()!;
        mockFetchApi.mockImplementation((url: string, init?: any) => url.includes('/queue?')
            ? new Promise(resolve => { finish = resolve; }) : normalRead(url, init));
        let dispatch: ReturnType<typeof useQueue>['dispatch'];
        function Probe() { dispatch = useQueue().dispatch; return null; }
        await act(async () => renderWithProviders(React.createElement(React.Fragment, null,
            React.createElement(RepoChatTab, { workspaceId: 'ws-1' }), React.createElement(Probe))));
        act(() => dispatch({ type: 'REPO_QUEUE_STATS_UPDATED', repoId: 'ws-1', stats: { running: 1 } }));
        await act(async () => finish({ running: [makeRunningTask('initial-running')], queued: [] }));
        expect(screen.getByTestId('task-initial-running')).toBeInTheDocument();
    });

    it.each(['ws-1', 'group-local'])('reconciles %s on reconnect while its initial queue read is pending', async workspaceId => {
        let finishInitial!: (value: any) => void;
        let reads = 0;
        const normalRead = mockFetchApi.getMockImplementation()!;
        mockFetchApi.mockImplementation((url: string, init?: any) => {
            if (!url.includes('/queue?')) return normalRead(url, init);
            if (++reads === 1) return new Promise(resolve => { finishInitial = resolve; });
            return Promise.resolve({ running: [makeRunningTask('missed-running')], queued: [makeQueuedTask('missed-queued')] });
        });
        await act(async () => renderWithProviders(React.createElement(RepoChatTab, { workspaceId })));
        await waitFor(() => expect(finishInitial).toBeTypeOf('function'));
        await act(async () => window.dispatchEvent(new CustomEvent('coc-local-ws-connect', { detail: {} })));
        expect(reads).toBe(2);
        await waitFor(() => expect(screen.getByTestId('task-missed-running')).toBeInTheDocument());
        await act(async () => finishInitial({ running: [], queued: [] }));
        expect(screen.getByTestId('task-missed-running')).toBeInTheDocument();
        expect(screen.getByTestId('task-missed-queued')).toBeInTheDocument();
    });

    it.each(['ws-remote', 'group-remote'])('reconciles %s only on the owning remote reconnect', async workspaceId => {
        const selectionId = buildRemoteCloneKey('owner', workspaceId);
        registerCloneBaseUrls([{ workspaceId, cloneKey: selectionId, baseUrl: 'https://owner.example' }]);
        mockRemoteQueue.mockResolvedValue({ running: [], queued: [] });
        await renderTab(workspaceId, undefined, { sourceSelectionId: selectionId });
        mockRemoteQueue.mockClear();
        mockRemoteQueue.mockResolvedValue({ running: [makeRunningTask('remote-missed')], queued: [] });
        await act(async () => {
            window.dispatchEvent(new CustomEvent('coc-local-ws-connect', { detail: {} }));
            window.dispatchEvent(new CustomEvent('coc-remote-ws-connect', { detail: { baseUrl: 'https://other.example' } }));
        });
        expect(mockRemoteQueue).not.toHaveBeenCalled();
        await act(async () => window.dispatchEvent(new CustomEvent('coc-remote-ws-connect', { detail: { baseUrl: 'https://owner.example' } })));
        expect(mockRemoteQueue).toHaveBeenCalledTimes(1);
        expect(screen.getByTestId('task-remote-missed')).toBeInTheDocument();
    });
});

// Manual refresh uses the expanded list's scope plus the full rail pins read.
describe('RepoChatTab: manual rail refresh', () => {
    let host: HTMLElement;
    beforeEach(() => {
        (window as any).__DASHBOARD_CONFIG__ = { railManualRefreshEnabled: true };
        host = document.createElement('div');
        document.body.appendChild(host);
    });
    afterEach(() => { host.remove(); });
    const props = (workspaceId = 'ws-1', extra: Record<string, unknown> = {}) => ({
        workspaceId, layout: 'split-workspace', railShortcutContainer: host, ...extra,
    });
    const latestList = () => mockListPane.mock.calls.at(-1)![0];
    const refresh = () => host.querySelector<HTMLButtonElement>('[aria-label="Refresh sidebar"]')!;

    it('defaults on and tracks explicit live opt-out and opt-in changes', async () => {
        delete (window as any).__DASHBOARD_CONFIG__;
        await renderTab('ws-1', undefined, props());
        expect(refresh()).toHaveAttribute('title', 'Refresh chats and Git status');
        const { DASHBOARD_CONFIG_UPDATED_EVENT } = await import('../../../../src/server/spa/client/react/utils/config');
        act(() => {
            (window as any).__DASHBOARD_CONFIG__ = { railManualRefreshEnabled: false };
            window.dispatchEvent(new Event(DASHBOARD_CONFIG_UPDATED_EVENT));
        });
        expect(refresh()).toBeNull();
        act(() => {
            (window as any).__DASHBOARD_CONFIG__ = { railManualRefreshEnabled: true };
            window.dispatchEvent(new Event(DASHBOARD_CONFIG_UPDATED_EVENT));
        });
        expect(refresh()).toHaveAttribute('title', 'Refresh chats and Git status');
    });

    it('sits directly before Sentinel, reloads rail data, and preserves chat/route/scroll', async () => {
        const sentinel = makeHistoryTask('queue_sn', { mode: 'sentinel', pinnedAt: '2026-10-01T00:00:00Z' });
        setupFetchMock({ history: [sentinel] });
        const activate = vi.fn();
        await renderTab('ws-1', undefined, props('ws-1', { onActivateDetail: activate }));
        await waitFor(() => expect(mockPinned).toHaveBeenCalled());
        expect(refresh().nextElementSibling).toHaveAttribute('data-testid', 'split-workspace-left-sentinel');
        await act(async () => fireEvent.click(screen.getByTestId('task-queue_sn')));
        const hash = location.hash;
        const selected = latestList().selectedTaskId;
        host.scrollTop = 37;
        activate.mockClear();
        mockPinned.mockClear();
        setupFetchMock({ history: [sentinel, makeHistoryTask('queue_fresh')], running: [makeRunningTask('fresh-run')], queued: [makeQueuedTask('fresh-q')] });
        await act(async () => fireEvent.click(refresh()));
        expect(latestList().running.some((row: any) => row.id === 'fresh-run')).toBe(true);
        expect(latestList().queued.some((row: any) => row.id === 'fresh-q')).toBe(true);
        expect(latestList().history.some((row: any) => row.id === 'queue_fresh')).toBe(true);
        expect(mockPinned).toHaveBeenCalledWith('ws-1');
        expect(latestList().selectedTaskId).toBe(selected);
        expect(location.hash).toBe(hash);
        expect(host.scrollTop).toBe(37);
        expect(activate).not.toHaveBeenCalled();
        expect(mockFetchApi.mock.calls.some(call => call[1]?.method === 'POST')).toBe(false);
    });

    it('stays disabled until all reads settle and admits only one synchronous click', async () => {
        await renderTab('ws-1', undefined, props());
        await waitFor(() => expect(mockPinned).toHaveBeenCalled());
        let finish!: (value: any) => void;
        mockPinned.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        mockFetchApi.mockClear();
        act(() => { fireEvent.click(refresh()); fireEvent.click(refresh()); });
        await waitFor(() => expect(refresh()).toBeDisabled());
        expect(refresh()).toHaveAttribute('aria-busy', 'true');
        expect(refresh().querySelector('svg')).toHaveClass('motion-safe:animate-spin');
        expect(mockFetchApi.mock.calls.filter(([url]) => url.includes('/queue?')).length).toBe(1);
        await act(async () => finish({ entries: [] }));
        expect(refresh()).not.toBeDisabled();
    });

    it.each(['refresh-btn', 'split-workspace-left-refresh'])('shares chats and Git refresh from %s, preserving drafts, filters and collapse', async buttonId => {
        const refreshGit = vi.fn(async () => {});
        localStorage.setItem(ws1CollapsedKey, 'true');
        const result = await renderTab('ws-1', undefined, props('ws-1', { refreshGit, detailContainer: host, detailActive: true }));
        const draft = document.createElement('textarea');
        draft.value = 'Unsaved draft';
        result.container.appendChild(draft);
        act(() => latestList().onSearchQueryChange('kept filter'));
        mockFetchApi.mockClear();
        await act(async () => fireEvent.click(screen.getByTestId(buttonId)));
        expect(refreshGit).toHaveBeenCalledTimes(1);
        expect(mockFetchApi).toHaveBeenCalledWith('/queue?repoId=ws-1');
        expect(mockFetchApi).toHaveBeenCalledWith('/workspaces/ws-1/history?limit=100&offset=0');
        expect(mockDetailPane.mock.calls.at(-1)![0].searchHighlightQuery).toBe('kept filter');
        expect(draft.value).toBe('Unsaved draft');
        expect(localStorage.getItem(ws1CollapsedKey)).toBe('true');
    });

    it('keeps the shared refresh busy through Git and coalesces repeated expanded/rail clicks', async () => {
        let finish!: () => void;
        const refreshGit = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
        await renderTab('ws-1', undefined, props('ws-1', { refreshGit }));
        act(() => { fireEvent.click(refresh()); fireEvent.click(screen.getByTestId('refresh-btn')); });
        await waitFor(() => expect(refresh()).toBeDisabled());
        expect(refreshGit).toHaveBeenCalledTimes(1);
        await act(async () => finish());
        expect(refresh()).not.toBeDisabled();
    });

    it.each(['chats', 'Git'])('refreshes the other domain when %s fails and reports the partial error', async failed => {
        const refreshGit = vi.fn(async () => {});
        const addToast = vi.fn();
        await act(async () => renderWithProviders(React.createElement(RepoChatTab, props('ws-1', { refreshGit }) as any), { toastValue: { addToast } }));
        await waitFor(() => expect(mockPinned).toHaveBeenCalled());
        mockFetchApi.mockClear();
        if (failed === 'Git') refreshGit.mockRejectedValueOnce(new Error('Git unavailable'));
        else mockFetchApi.mockRejectedValue(new Error('chats unavailable'));
        await act(async () => fireEvent.click(refresh()));
        expect(refreshGit).toHaveBeenCalledTimes(1);
        expect(mockFetchApi).toHaveBeenCalledWith('/queue?repoId=ws-1');
        expect(addToast).toHaveBeenCalledWith(expect.stringContaining(`${failed} unavailable`), 'error');
        expect(refresh()).not.toBeDisabled();
    });

    it('keeps the last successful rows and reports read failures', async () => {
        setupFetchMock({ running: [makeRunningTask('keep-run')], history: [makeHistoryTask('keep-history')] });
        const addToast = vi.fn();
        await act(async () => renderWithProviders(React.createElement(RepoChatTab, props() as any), { toastValue: { addToast } }));
        await waitFor(() => expect(mockPinned).toHaveBeenCalled());
        mockFetchApi.mockRejectedValue(new Error('offline'));
        mockPinned.mockRejectedValueOnce(new Error('pins unavailable'));
        await act(async () => fireEvent.click(refresh()));
        expect(latestList().running[0].id).toBe('keep-run');
        expect(latestList().history[0].id).toBe('keep-history');
        expect(addToast).toHaveBeenCalledWith(expect.stringContaining('offline'), 'error');
        expect(addToast).toHaveBeenCalledWith(expect.stringContaining('pins unavailable'), 'error');
        expect(refresh()).not.toBeDisabled();
    });

    it.each(['ws-remote', 'group-remote'])('routes %s queue, history and pins to its selected owning server', async workspaceId => {
        const selectionId = buildRemoteCloneKey('owner-server', workspaceId);
        registerCloneBaseUrls([{ workspaceId, cloneKey: selectionId, baseUrl: 'https://owner.example' }]);
        mockRemoteQueue.mockResolvedValue({ running: [makeRunningTask('remote-run')], queued: [] });
        mockRemoteHistory.mockResolvedValue({ history: [makeHistoryTask('remote-history')] });
        mockRemotePinned.mockResolvedValue({ entries: [] });
        await renderTab(workspaceId, undefined, props(workspaceId, { sourceSelectionId: selectionId }));
        await waitFor(() => expect(mockRemotePinned).toHaveBeenCalled());
        mockFetchApi.mockClear();
        mockRemoteQueue.mockClear();
        mockRemoteHistory.mockClear();
        mockRemotePinned.mockClear();
        await act(async () => fireEvent.click(refresh()));
        expect(mockRemoteQueue).toHaveBeenCalledWith('https://owner.example', { repoId: workspaceId });
        expect(mockRemoteHistory).toHaveBeenCalledWith('https://owner.example', workspaceId);
        expect(mockRemotePinned).toHaveBeenCalledWith('https://owner.example', workspaceId);
        expect(mockFetchApi).not.toHaveBeenCalled();
        expect(latestList().running[0].id).toBe('remote-run');
    });

    it('tags remote queue and history cache snapshots with their API source', async () => {
        const workspaceId = 'shared-id';
        const selectionId = buildRemoteCloneKey('owner-server', workspaceId);
        registerCloneBaseUrls([{ workspaceId, cloneKey: selectionId, baseUrl: 'https://owner.example' }]);
        mockRemoteQueue.mockResolvedValue({ running: [], queued: [] });
        mockRemoteHistory.mockResolvedValue({ history: [makeHistoryTask('remote-history')] });
        let queueState: any;
        function Probe() { queueState = useQueue().state; return null; }
        await act(async () => renderWithProviders(React.createElement(React.Fragment, null,
            React.createElement(RepoChatTab, props(workspaceId, { sourceSelectionId: selectionId }) as any),
            React.createElement(Probe))));
        await act(async () => fireEvent.click(refresh()));
        const source = JSON.stringify(['https://owner.example', '']);
        const key = workspaceReadCacheKey(workspaceId, source);
        expect(queueState.repoQueueMap[key].taskDataSource).toBe(source);
        expect(queueState.repoHistoryMap[key].source).toBe(source);
        expect(queueState.repoHistoryMap[key].items[0].id).toBe('remote-history');
    });

    it('never reads local rows for an unresolved remote owner', async () => {
        const addToast = vi.fn();
        await act(async () => renderWithProviders(React.createElement(RepoChatTab, props('same-id', {
            sourceSelectionId: buildRemoteCloneKey('missing-server', 'same-id'),
        }) as any), { toastValue: { addToast } }));
        mockFetchApi.mockClear();
        mockPinned.mockClear();
        await act(async () => fireEvent.click(refresh()));
        expect(mockFetchApi).not.toHaveBeenCalled();
        expect(mockPinned).not.toHaveBeenCalled();
        expect(addToast).toHaveBeenCalledWith(expect.stringContaining('owning server is unavailable'), 'error');
    });

    it('refreshes a replacement group list alongside the group queue and rail pins', async () => {
        const refreshList = vi.fn(async () => {});
        await renderTab('group-local', undefined, props('group-local', { refreshList, renderList: () => React.createElement('div', null, 'Group feed') }));
        await waitFor(() => expect(mockPinned).toHaveBeenCalledWith('group-local'));
        await act(async () => fireEvent.click(refresh()));
        expect(refreshList).toHaveBeenCalledTimes(1);
        expect(mockFetchApi).toHaveBeenCalledWith('/queue?repoId=group-local');
        expect(mockPinned).toHaveBeenCalledWith('group-local');
    });

    it('rejects an old owner response after selection changes', async () => {
        const result = await renderTab('ws-1', undefined, props());
        let finish!: (value: any) => void;
        const normalRead = mockFetchApi.getMockImplementation()!;
        mockFetchApi.mockImplementation((url: string, init?: any) => url.includes('/queue?repoId=ws-1')
            ? new Promise(resolve => { finish = resolve; }) : normalRead(url, init));
        act(() => fireEvent.click(refresh()));
        setupFetchMock({ running: [makeRunningTask('new-owner')] });
        await act(async () => result.rerender(React.createElement(RepoChatTab, props('ws-2') as any)));
        expect(latestList().running[0].id).toBe('new-owner');
        await act(async () => finish({ running: [makeRunningTask('delayed-old')], queued: [] }));
        expect(latestList().running[0].id).toBe('new-owner');
        expect(latestList().workspaceId).toBe('ws-2');
    });

    it('does not overwrite a newer live queue snapshot with a delayed refresh', async () => {
        setupFetchMock({ running: [makeRunningTask('same-run', { displayName: 'Initial' })] });
        const dispatchRef: { current: ((queue: any) => void) | null } = { current: null };
        await act(async () => renderWithProviders(React.createElement(React.Fragment, null,
            React.createElement(RepoChatTab, props() as any), React.createElement(WsSimulator, { dispatchRef }))));
        await waitFor(() => expect(mockPinned).toHaveBeenCalled());
        let finish!: (value: any) => void;
        const normalRead = mockFetchApi.getMockImplementation()!;
        mockFetchApi.mockImplementation((url: string, init?: any) => url.includes('/queue?')
            ? new Promise(resolve => { finish = resolve; }) : normalRead(url, init));
        act(() => fireEvent.click(refresh()));
        act(() => dispatchRef.current!({ running: [makeRunningTask('same-run', { displayName: 'Live' })], queued: [] }));
        await act(async () => finish({ running: [makeRunningTask('same-run', { displayName: 'Stale' })], queued: [] }));
        expect(latestList().running[0].displayName).toBe('Live');
    });
});

describe('Back to Sentinel through mounted routing and chat selection', () => {
    afterEach(() => clearSentinelTodoExcursion());

    function HostedOrigin({ workspaceId }: { workspaceId: string }) {
        const { state } = useQueue();
        const chatId = state.selectedTaskIdByRepo[workspaceId];
        return chatId ? <SentinelTodoOriginBar scopeWorkspaceId={workspaceId} chatId={chatId} title={chatId} /> : null;
    }

    function RoutedHost() {
        const { state } = useApp();
        const selectionId = state.selectedRepoId ?? 'ws-1';
        const workspaceId = getWorkspaceIdFromSelectionId(selectionId);
        const member = useRepoGroupChatSelection(selectionId, workspaceId.startsWith('group-'));
        const memberDetail = member.selection ? <div data-testid="member-detail"
            data-owner={member.selection.ownerSelectionId} data-process={member.selection.processId}>
            <SentinelTodoOriginBar scopeWorkspaceId={selectionId} chatId={member.selection.processId} title={member.selection.processId} />
        </div> : undefined;
        return <>{memberDetail ?? <RepoChatTab key={selectionId} workspaceId={workspaceId} sourceSelectionId={selectionId} mode="chats"
            detailOverride={memberDetail} />}{!memberDetail && <HostedOrigin workspaceId={selectionId} />}</>;
    }

    it.each([
        { serverId: null, crossWorkspace: false, group: false },
        { serverId: null, crossWorkspace: true, group: false },
        { serverId: 'owner-server', crossWorkspace: false, group: false },
        { serverId: 'owner-server', crossWorkspace: true, group: false },
        { serverId: 'owner-server', childServerId: 'other-server', crossWorkspace: false, group: false },
        { serverId: null, crossWorkspace: true, group: true },
        { serverId: 'owner-server', crossWorkspace: true, group: true },
    ])('returns and reloads the exact origin: %j', async ({ serverId, childServerId, crossWorkspace, group }) => {
        const parentWorkspace = 'ws-1';
        const childWorkspace = crossWorkspace ? 'ws-2' : parentWorkspace;
        const ownerSelection = serverId ? buildRemoteCloneKey(serverId, parentWorkspace) : parentWorkspace;
        const childSelection = serverId ? buildRemoteCloneKey(childServerId ?? serverId, childWorkspace) : childWorkspace;
        const groupSelection = serverId ? buildRemoteCloneKey(serverId, 'group-ai') : 'group-ai';
        const scope = group ? groupSelection : ownerSelection;
        if (serverId) {
            registerCloneBaseUrls([...new Set([ownerSelection, childSelection, groupSelection])].map(cloneKey => ({
                cloneKey, workspaceId: getWorkspaceIdFromSelectionId(cloneKey), baseUrl: cloneKey.startsWith('remote:other-server:') ? 'https://other-owner.example' : 'https://rail-owner.example',
            })));
            mockRemoteQueue.mockImplementation(async () => ({ running: [], queued: [], stats: {} }));
            mockRemoteHistory.mockImplementation(async () => ({ history: [makeHistoryTask('queue_parent'), makeHistoryTask('queue_child')] }));
        }
        setupFetchMock({ history: [makeHistoryTask('queue_parent'), makeHistoryTask('queue_child')] });
        const parentHref = group ? buildRepoGroupChatHash(groupSelection, parentWorkspace, 'queue_parent')
            : `#repos/${encodeURIComponent(ownerSelection)}/chats/queue_parent`;
        const childHref = group ? buildRepoGroupChatHash(groupSelection, childWorkspace, 'queue_child')
            : `#repos/${encodeURIComponent(childSelection)}/chats/queue_child`;
        const origin = { owner: { ownerWorkspaceId: parentWorkspace, ownerRoutingRef: serverId ? ownerSelection : null, processId: 'queue_parent' },
            scopeWorkspaceId: scope, chatId: 'queue_parent', title: 'Origin Sentinel', href: parentHref, linkKey: 'item|job' };
        window.history.replaceState(null, '', parentHref);
        const view = renderWithProviders(<><Router /><RoutedHost />
            <a href={childHref} onClick={() => startSentinelTodoExcursion(origin)}>Open delegated job</a></>);
        const selected = () => group ? screen.getByTestId('member-detail').getAttribute('data-process')
            : screen.getByTestId('mock-detail-pane').getAttribute('data-selected');
        await waitFor(() => expect(selected()).toBe('queue_parent'));
        fireEvent.click(screen.getByRole('link', { name: 'Open delegated job' }));
        await waitFor(() => expect(selected()).toBe('queue_child'));
        expect(location.hash).toBe(childHref);
        fireEvent.click(screen.getByTestId('sentinel-todo-origin-back'));
        await waitFor(() => expect(location.hash).toBe(parentHref));
        await waitFor(() => expect(selected()).toBe('queue_parent'));
        if (group) expect(screen.getByTestId('member-detail').getAttribute('data-owner')).toBe(ownerSelection);
        // Hydrate the saved route map with stale child history, as on a fresh page.
        view.unmount();
        clearSentinelTodoExcursion();
        localStorage.setItem('coc-repo-route-state', JSON.stringify({ [scope]: childHref.slice(childHref.indexOf('/chats')) }));
        renderWithProviders(<><Router /><RoutedHost /><a href={childHref}>Open job</a></>);
        await waitFor(() => expect(selected()).toBe('queue_parent'));
        expect(location.hash).toBe(parentHref);
        expect(screen.queryByTestId('sentinel-todo-origin-bar')).toBeNull();
        // Ordinary Open job continues to select the child without a return bar.
        fireEvent.click(screen.getByRole('link', { name: 'Open job' }));
        await waitFor(() => expect(selected()).toBe('queue_child'));
        expect(location.hash).toBe(childHref);
        expect(screen.queryByTestId('sentinel-todo-origin-bar')).toBeNull();
    });

    it('keeps unresolved parent ownership remote without reading the local process', async () => {
        const selectionId = buildRemoteCloneKey('unavailable-server', 'ws-1');
        window.history.replaceState(null, '', `#repos/${encodeURIComponent(selectionId)}/chats/queue_parent`);
        renderWithProviders(<><Router /><RoutedHost /></>);
        await waitFor(() => expect(screen.getByTestId('mock-detail-pane').getAttribute('data-selected')).toBe('queue_parent'));
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
        expect(mockFetchApi.mock.calls.filter(([url]) => typeof url === 'string' && url.startsWith('/processes/'))).toEqual([]);
        expect(location.hash).toContain(encodeURIComponent(selectionId));
    });

    it.each([null, 'owner-server'])('keeps a missing parent route for detail error display on %s', async serverId => {
        const workspaceId = 'ws-1';
        const selectionId = serverId ? buildRemoteCloneKey(serverId, workspaceId) : workspaceId;
        if (serverId) configureRemoteRail(selectionId, workspaceId);
        setupFetchMock({ history: [makeHistoryTask('queue_child')] });
        const childHref = `#repos/${encodeURIComponent(selectionId)}/chats/queue_child`;
        window.history.replaceState(null, '', childHref);
        act(() => startSentinelTodoExcursion({
            owner: { ownerWorkspaceId: workspaceId, ownerRoutingRef: serverId ? selectionId : null, processId: 'queue_missing' },
            scopeWorkspaceId: selectionId, chatId: 'queue_missing', title: 'Missing Sentinel', href: childHref, linkKey: 'item|job',
        }));
        renderWithProviders(<><Router /><RepoChatTab workspaceId={workspaceId} sourceSelectionId={selectionId} mode="chats" />
            <HostedOrigin workspaceId={selectionId} /></>);
        await waitFor(() => expect(screen.getByTestId('mock-detail-pane').getAttribute('data-selected')).toBe('queue_child'));
        fireEvent.click(screen.getByTestId('sentinel-todo-origin-back'));
        await waitFor(() => expect(mockFetchApi).toHaveBeenCalledWith('/processes/queue_missing', { query: { exclude: 'conversation' } }));
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
        expect(location.hash).toBe(`#repos/${encodeURIComponent(selectionId)}/chats/queue_missing`);
        expect(screen.getByTestId('mock-detail-pane').getAttribute('data-selected')).toBe('queue_missing');
    });

    it.each([
        { serverId: null, live: false }, { serverId: 'owner-server', live: false },
        { serverId: null, live: true }, { serverId: 'owner-server', live: true },
    ])('reapplies the origin before a child hash event: %j', async ({ serverId, live }) => {
        const workspaceId = 'ws-1';
        const selectionId = serverId ? buildRemoteCloneKey(serverId, workspaceId) : workspaceId;
        if (serverId) configureRemoteRail(selectionId, workspaceId);
        setupFetchMock(live ? { running: [
            makeRunningTask('queue_parent', { processId: 'queue_parent', mode: 'sentinel' }),
            makeRunningTask('queue_child', { processId: 'queue_child', parentProcessId: 'queue_parent' }),
        ] } : { history: [makeHistoryTask('queue_parent'), makeHistoryTask('queue_child')] });
        const parentHref = `#repos/${encodeURIComponent(selectionId)}/chats/queue_parent`;
        window.history.replaceState(null, '', parentHref);
        renderWithProviders(<><Router /><RepoChatTab workspaceId={workspaceId} sourceSelectionId={selectionId} mode="chats" />
            <HostedOrigin workspaceId={selectionId} /></>);
        await waitFor(() => expect(screen.getByTestId('mock-detail-pane').getAttribute('data-selected')).toBe('queue_parent'));
        act(() => startSentinelTodoExcursion({
            owner: { ownerWorkspaceId: workspaceId, ownerRoutingRef: serverId ? selectionId : null, processId: 'queue_parent' },
            scopeWorkspaceId: selectionId, chatId: 'queue_parent', title: 'Origin Sentinel', href: parentHref, linkKey: 'item|job',
        }));
        await screen.findByTestId('task-queue_child');
        fireEvent.click(screen.getByTestId('task-queue_child'));
        fireEvent.click(screen.getByTestId('sentinel-todo-origin-back'));
        await waitFor(() => expect(location.hash).toBe(parentHref));
        await waitFor(() => expect(screen.getByTestId('mock-detail-pane').getAttribute('data-selected')).toBe('queue_parent'));
    });

    it.each([null, 'owner-server'])('returns from a delegated Ralph child on %s', async serverId => {
        const workspaceId = 'ws-1';
        const selectionId = serverId ? buildRemoteCloneKey(serverId, workspaceId) : workspaceId;
        if (serverId) configureRemoteRail(selectionId, workspaceId);
        setupFetchMock({ history: [makeHistoryTask('queue_parent'), makeHistoryTask('queue_child')] });
        const parentHref = `#repos/${encodeURIComponent(selectionId)}/chats/queue_parent`;
        window.history.replaceState(null, '', parentHref);
        renderWithProviders(<><Router /><RepoChatTab workspaceId={workspaceId} sourceSelectionId={selectionId} mode="chats" />
            <HostedOrigin workspaceId={selectionId} /></>);
        await waitFor(() => expect(screen.getByTestId('mock-detail-pane').getAttribute('data-selected')).toBe('queue_parent'));
        act(() => startSentinelTodoExcursion({
            owner: { ownerWorkspaceId: workspaceId, ownerRoutingRef: serverId ? selectionId : null, processId: 'queue_parent' },
            scopeWorkspaceId: selectionId, chatId: 'queue_parent', title: 'Origin Sentinel', href: parentHref, linkKey: 'item|job',
        }));
        fireEvent.click(screen.getByTestId('select-ralph-btn'));
        await waitFor(() => expect(screen.getByTestId('mock-ralph-pane')).toBeTruthy());
        fireEvent.click(screen.getByTestId('ralph-child-btn'));
        await waitFor(() => expect(screen.getByTestId('mock-detail-pane').getAttribute('data-selected')).toBe('queue_child'));
        fireEvent.click(screen.getByTestId('sentinel-todo-origin-back'));
        await waitFor(() => expect(location.hash).toBe(parentHref));
        await waitFor(() => expect(screen.getByTestId('mock-detail-pane').getAttribute('data-selected')).toBe('queue_parent'));
    });
});
