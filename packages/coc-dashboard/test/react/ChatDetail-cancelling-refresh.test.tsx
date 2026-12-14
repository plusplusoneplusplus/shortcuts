/**
 * A chat read while its Stop is still settling ('cancelling') gets no more
 * stream events. ChatDetail re-reads it until the server has saved the
 * stopped turn, so the Stopped card replaces the empty reply.
 */
/* @vitest-environment jsdom */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import React, { type ReactNode } from 'react';
import { AppProvider } from '../../src/react/contexts/AppContext';
import { QueueProvider } from '../../src/react/contexts/QueueContext';
import { ToastProvider } from '../../src/react/contexts/ToastContext';
import { NotificationProvider } from '../../src/react/contexts/NotificationContext';
import { TaskProvider } from '../../src/react/contexts/TaskContext';

// ── Hoisted mock state ─────────────────────────────────────────────────────

const { mockState } = vi.hoisted(() => ({
    mockState: {
        /** The user's configured default provider — the crux of this suite. */
        defaultProvider: 'codex' as 'copilot' | 'codex' | 'claude' | 'opencode',
    },
}));

// ── Mocks ──────────────────────────────────────────────────────────────────

// Real config module, with only the default-provider accessors overridden so a
// test can put the user on a codex default.
vi.mock('../../src/react/utils/config', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return {
        ...actual,
        getConfiguredDefaultProvider: () => mockState.defaultProvider,
        getDefaultProvider: () => mockState.defaultProvider,
        getActiveProvider: () => mockState.defaultProvider,
    };
});

vi.mock('../../src/react/hooks/preferences/useDisplaySettings', () => ({
    useDisplaySettings: () => ({ showReportIntent: false, toolCompactness: 0, taskCardDensity: 'compact', groupSingleLineMessages: false }),
    invalidateDisplaySettings: vi.fn(),
}));

vi.mock('../../src/react/contexts/ChatPreferencesContext', () => ({
    ChatPrefsSync: () => null,
    useChatPrefs: () => ({
        archivedChatIds: new Set<string>(),
        pinnedChatIds: new Set<string>(),
        pinChat: vi.fn(),
        unpinChat: vi.fn(),
        archiveChat: vi.fn(),
        unarchiveChat: vi.fn(),
        archiveChats: vi.fn(),
        unarchiveChats: vi.fn(),
        loaded: true,
    }),
}));

vi.mock('../../src/react/contexts/PopOutContext', () => ({
    usePopOut: () => ({
        poppedOutTasks: new Set<string>(),
        markPoppedOut: vi.fn(),
        markRestored: vi.fn(),
        postMessage: vi.fn(),
    }),
}));

vi.mock('../../src/react/contexts/FloatingChatsContext', () => ({
    useFloatingChats: () => ({
        floatingChats: new Map(),
        floatChat: vi.fn(),
        unfloatChat: vi.fn(),
        isFloating: () => false,
    }),
}));

vi.mock('../../src/react/features/chat/hooks/useChatSSE', () => ({
    useChatSSE: () => ({ stopStreaming: vi.fn() }),
}));

vi.mock('../../src/react/features/chat/hooks/useSendMessage', () => ({
    useSendMessage: () => ({
        sendFollowUp: vi.fn().mockResolvedValue(undefined),
        closeFollowUpStream: vi.fn(),
        onSendComplete: vi.fn(),
    }),
}));

vi.mock('../../src/react/queue/hooks/useQueuedTaskPoll', () => ({
    useQueuedTaskPoll: () => {},
}));

vi.mock('../../src/react/features/chat/hooks/useChatWindowActions', () => ({
    useChatWindowActions: () => ({ handlePopOut: vi.fn(), handleFloat: vi.fn() }),
}));

vi.mock('../../src/react/features/chat/hooks/useFileAttachments', () => ({
    useFileAttachments: () => ({
        attachments: [],
        images: [],
        addFromPaste: vi.fn(),
        addFromFileInput: vi.fn(),
        removeAttachment: vi.fn(),
        clearAttachments: vi.fn(),
        error: null,
        clearError: vi.fn(),
        toPayload: () => [],
    }),
}));

vi.mock('../../src/react/hooks/ui/useBreakpoint', () => ({
    useBreakpoint: () => ({ isMobile: false, isTablet: false, isDesktop: true, breakpoint: 'desktop' as const }),
}));

vi.mock('../../src/react/hooks/useModels', () => ({
    useModels: () => ({ models: [], loading: false, error: null, reload: vi.fn() }),
}));

vi.mock('../../src/react/hooks/useProviderEffortTiers', () => ({
    useProviderEffortTiers: () => ({
        tiers: {}, loading: false, error: null, saveError: null, saving: false, dirty: false,
        setTier: vi.fn(), clearTier: vi.fn(), save: vi.fn(), cancel: vi.fn(), reload: vi.fn(),
    }),
}));

vi.mock('../../src/react/features/chat/hooks/useContainerWidth', () => ({
    useContainerWidth: () => ({ width: 800, tier: 'wide', isWide: true, isMedium: false, isNarrow: false }),
}));

vi.mock('../../src/react/features/chat/hooks/useDraftStore', () => ({
    getDraft: () => null,
    setDraft: vi.fn(),
    clearDraft: vi.fn(),
    pruneExpired: vi.fn(),
}));

vi.mock('../../src/react/features/chat/hooks/useAskUserDraftStore', () => ({
    getAskUserDraft: () => null,
    setAskUserDraft: vi.fn(),
    clearAskUserDraft: vi.fn(),
    clearOtherAskUserDraftsForProcess: vi.fn(),
    pruneExpiredAskUserDrafts: vi.fn(),
    clearAskUserDraftsForProcess: vi.fn(),
}));

vi.mock('../../src/react/features/chat/hooks/useSlashCommands', () => ({
    useSlashCommands: () => ({
        menuVisible: false,
        menuFilter: '',
        filteredSkills: [],
        highlightIndex: 0,
        handleInputChange: vi.fn(),
        handleKeyDown: vi.fn(() => false),
        selectSkill: vi.fn(),
        parseAndExtract: vi.fn((t: string) => ({ skills: [], prompt: t })),
        dismissMenu: vi.fn(),
    }),
}));

vi.mock('../../src/react/shared/RichTextInput', async () => {
    const R = await import('react');
    return {
        RichTextInput: R.forwardRef((props: any, ref: any) => {
            R.useImperativeHandle(ref, () => ({ getValue: () => '', setValue: () => {}, focus: () => {} }), []);
            return R.createElement('div', { 'data-testid': props['data-testid'] ?? 'activity-chat-input' });
        }),
    };
});

vi.mock('../../src/react/features/chat/conversation/ConversationMiniMap', () => ({
    ConversationMiniMap: () => React.createElement('div', { 'data-testid': 'conversation-minimap' }),
}));

// Markdown rendering — kept cheap; ConversationTurnBubble itself stays REAL.
vi.mock('../../src/react/shared/MarkdownView', () => ({
    MarkdownView: ({ html }: { html: string }) =>
        React.createElement('div', { 'data-testid': 'markdown-view', dangerouslySetInnerHTML: { __html: html } }),
}));

// Now import the component under test (after mocks)
import { ChatDetail } from '../../src/react/features/chat/ChatDetail';

// ── Harness ────────────────────────────────────────────────────────────────

function Wrap({ children }: { children: ReactNode }) {
    return (
        <AppProvider>
            <QueueProvider>
                <NotificationProvider>
                    <TaskProvider>
                        <ToastProvider value={{ addToast: vi.fn(), removeToast: vi.fn(), toasts: [] }}>
                            {children}
                        </ToastProvider>
                    </TaskProvider>
                </NotificationProvider>
            </QueueProvider>
        </AppProvider>
    );
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
    mockState.defaultProvider = 'copilot';
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    localStorage.clear();
    Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
    vi.unstubAllGlobals();
});

function serve(getProcess: () => unknown, taskStatus: string) {
    const task = {
        id: 'task-1', type: 'chat', status: taskStatus, processId: 'proc-1', displayName: 'Test Chat',
        createdAt: '2025-06-01T12:00:00Z',
        payload: { kind: 'chat', mode: 'ask', prompt: 'Hello', workingDirectory: '/home/user/project' },
        metadata: {},
    };
    fetchMock.mockImplementation(async (url: string) => {
        const u = typeof url === 'string' ? url : '';
        const body = u.includes('/skills/all') ? { merged: [] }
            : u.includes('/queue/') ? { task }
                : u.includes('/processes/') ? { process: getProcess() }
                    : {};
        return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    });
}

const userTurn = { role: 'user', content: 'Hello', turnIndex: 0, timeline: [] };
const settling = { id: 'proc-1', status: 'cancelling', metadata: { mode: 'ask', provider: 'copilot' },
    conversationTurns: [userTurn, { role: 'assistant', content: '', turnIndex: 1, timeline: [], streaming: true }] };
const stopped = { id: 'proc-1', status: 'cancelled', metadata: { mode: 'ask', provider: 'copilot' },
    conversationTurns: [userTurn, { role: 'assistant', content: '', turnIndex: 1, timeline: [],
        interrupted: true, interruptionReason: 'Stopped by user' }] };

describe('ChatDetail chat read while a Stop settles', () => {
    it('re-reads the chat until the stopped turn is saved, then shows the Stopped card', async () => {
        let reads = 0;
        serve(() => (++reads > 1 ? stopped : settling), 'cancelling');
        render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);

        await waitFor(() => {
            expect(document.querySelector('.chat-message.assistant[data-turn-index="1"]')).toBeTruthy();
        });
        await waitFor(() => {
            expect(screen.getByTestId('interrupted-turn-title').textContent).toBe('Stopped');
        }, { timeout: 4000 });
    });

    it('re-reads a chat already marked cancelled whose stopped reply is not saved yet', async () => {
        let reads = 0;
        const unsaved = { ...stopped, endTime: new Date().toISOString(), conversationTurns: [userTurn] };
        serve(() => (++reads > 1 ? stopped : unsaved), 'cancelled');
        render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);

        await waitFor(() => {
            expect(document.querySelector('.chat-message.user[data-turn-index="0"]')).toBeTruthy();
        });
        await waitFor(() => {
            expect(screen.getByTestId('interrupted-turn-title').textContent).toBe('Stopped');
        }, { timeout: 4000 });
    });

    it('does not re-read a chat that has already finished', async () => {
        serve(() => stopped, 'cancelled');
        render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
        await waitFor(() => expect(screen.getByTestId('interrupted-turn-banner')).toBeTruthy());
        const processReads = () => fetchMock.mock.calls.filter(([u]) => String(u).includes('/processes/')).length;
        const before = processReads();
        await new Promise(resolve => setTimeout(resolve, 1500));
        expect(processReads()).toBe(before);
    });
});
