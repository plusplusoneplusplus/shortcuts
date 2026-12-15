/**
 * Integration tests — chat changes → NotificationContext wiring in App.tsx.
 *
 * Strategy: mock context hooks, render the app shell, then hand changed chat
 * summaries to App's chat-change subscription (test/helpers/chat-changes).
 */

import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { render, act } from '@testing-library/react';
import { emitChatChange } from './helpers/chat-changes';

vi.mock('../src/react/hooks/useWebSocket', () => ({
    useWebSocket: () => ({ status: 'open', connect: vi.fn(), disconnect: vi.fn() }),
}));

// ── Mock fetchApi (bootstrap calls) ─────────────────────────────

vi.mock('../src/react/hooks/useApi', () => ({
    fetchApi: vi.fn().mockResolvedValue(null),
}));

vi.mock('../src/react/api/cocClient', () => ({
    getSpaCocClientErrorMessage: (_error: unknown, fallback: string) => fallback,
    getSpaCocClient: () => ({
        preferences: {
            getGlobal: vi.fn().mockResolvedValue({}),
        },
        workspaces: {
            reportActiveWorkspace: vi.fn().mockResolvedValue({ activeWorkspaceIds: [], clients: [] }),
        },
    }),
}));

// ── Mock contexts ───────────────────────────────────────────────

const mockAppDispatch = vi.fn();
vi.mock('../src/react/contexts/AppContext', () => ({
    AppProvider: ({ children }: any) => children,
    useApp: () => ({
        state: {
            activeTab: 'repos',
            workspaces: [],
            wsStatus: 'open',
            reposSidebarCollapsed: false,
        },
        dispatch: mockAppDispatch,
    }),
}));

const mockQueueDispatch = vi.fn();
vi.mock('../src/react/contexts/QueueContext', () => ({
    QueueProvider: ({ children }: any) => children,
    useQueue: () => ({ state: { queued: [], running: [], history: [] }, dispatch: mockQueueDispatch }),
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
    ReposProvider: ({ children }: { children: React.ReactNode }) => children,
    useRepos: () => ({ repos: [], unseenCounts: {}, fetchRepos: vi.fn(), loading: false }),
}));

vi.mock('../src/react/contexts/ToastContext', () => ({
    ToastProvider: ({ children, value }: any) => children,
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

vi.mock('../src/react/processes/MarkdownReviewDialog', () => ({
    MarkdownReviewDialog: () => null,
}));

vi.mock('../src/react/queue/EnqueueDialog', () => ({
    EnqueueDialog: () => null,
}));

vi.mock('../src/react/ui', () => ({
    ToastContainer: () => null,
    useToast: () => ({ toasts: [], addToast: vi.fn(), removeToast: vi.fn() }),
}));

// ── Import App after all mocks ──────────────────────────────────

import { App } from '../src/react/App';

// ── Helpers ─────────────────────────────────────────────────────

function makeChat(overrides: Record<string, any> = {}) {
    return {
        id: 'proc-1',
        status: 'completed',
        promptPreview: 'Summarize code',
        startTime: '2025-01-01T00:00:00.000Z',
        endTime: '2025-01-01T00:00:42.000Z',
        workspaceId: 'frontend',
        ...overrides,
    };
}

// ── Tests ───────────────────────────────────────────────────────

describe('App chat changes → Notification wiring', () => {
    beforeEach(() => {
        mockAddNotification.mockClear();
        mockAppDispatch.mockClear();
        mockQueueDispatch.mockClear();
    });

    function renderAndCapture() {
        render(<App />);
        return (chat: Record<string, any>) => emitChatChange(chat as never, '');
    }

    it('completed process triggers addNotification with success type', () => {
        const onMessage = renderAndCapture();
        act(() => onMessage(makeChat({ status: 'completed' })));

        expect(mockAddNotification).toHaveBeenCalledOnce();
        expect(mockAddNotification.mock.calls[0][0].type).toBe('success');
    });

    it('failed process triggers addNotification with error type', () => {
        const onMessage = renderAndCapture();
        act(() => onMessage(makeChat({ status: 'failed' })));

        expect(mockAddNotification).toHaveBeenCalledOnce();
        expect(mockAddNotification.mock.calls[0][0].type).toBe('error');
    });

    it('running process does NOT trigger notification', () => {
        const onMessage = renderAndCapture();
        act(() => onMessage(makeChat({ status: 'running' })));

        expect(mockAddNotification).not.toHaveBeenCalled();
    });

    it('queued process does NOT trigger notification', () => {
        const onMessage = renderAndCapture();
        act(() => onMessage(makeChat({ status: 'queued' })));

        expect(mockAddNotification).not.toHaveBeenCalled();
    });

    it('cancelled process triggers addNotification with warning type', () => {
        const onMessage = renderAndCapture();
        act(() => onMessage(makeChat({ status: 'cancelled' })));

        expect(mockAddNotification).toHaveBeenCalledOnce();
        expect(mockAddNotification.mock.calls[0][0].type).toBe('warning');
    });

    it('duplicate changes of the same chat call addNotification exactly once', () => {
        const onMessage = renderAndCapture();
        const msg = makeChat({ id: 'proc-dup', status: 'completed' });

        act(() => onMessage(msg));
        act(() => onMessage(msg));
        act(() => onMessage(msg));

        expect(mockAddNotification).toHaveBeenCalledOnce();
    });

    it('notification includes processId from process payload', () => {
        const onMessage = renderAndCapture();
        act(() => onMessage(makeChat({ id: 'proc-xyz' })));

        expect(mockAddNotification).toHaveBeenCalledOnce();
        expect(mockAddNotification.mock.calls[0][0].processId).toBe('proc-xyz');
    });
});
