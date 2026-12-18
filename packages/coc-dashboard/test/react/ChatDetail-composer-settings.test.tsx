/**
 * A reloaded chat shows its composer before the process record arrives. The
 * composer must not show (or send with) the default mode, provider, model or
 * effort until the record says what the chat really uses.
 */
/* @vitest-environment jsdom */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import React, { type ReactNode } from 'react';
import { AppProvider, useApp } from '../../src/react/contexts/AppContext';
import { QueueProvider } from '../../src/react/contexts/QueueContext';
import { ToastProvider } from '../../src/react/contexts/ToastContext';
import { NotificationProvider } from '../../src/react/contexts/NotificationContext';
import { TaskProvider } from '../../src/react/contexts/TaskContext';
import { REWIND_EARLIER_SEGMENT_TOOLTIP } from '../../src/react/features/chat/hooks/rewindCapability';

// ── Hoisted mock state ─────────────────────────────────────────────────────

const { mockState, sendFollowUpMock } = vi.hoisted(() => ({
    sendFollowUpMock: vi.fn(),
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
        sendFollowUp: sendFollowUpMock,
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
            return R.createElement('textarea', {
                'data-testid': props['data-testid'] ?? 'activity-chat-input',
                value: props.value ?? '',
                onChange: (e: any) => props.onChange(e.target.value, e.target.value.length),
            });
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

const KEY = 'queue_task-1';
const turns = [
    { role: 'user', content: 'Hello', turnIndex: 0, timeline: [] },
    { role: 'assistant', content: 'Hi there', turnIndex: 1, timeline: [] },
];

function Seeded() {
    const { dispatch } = useApp();
    const [ready, setReady] = React.useState(false);
    React.useLayoutEffect(() => {
        dispatch({ type: 'CACHE_CONVERSATION', processId: KEY, turns, paged: true });
        setReady(true);
    }, [dispatch]);
    return ready ? <ChatDetail taskId={KEY} /> : null;
}

describe('ChatDetail composer settings before the chat record loads', () => {
    let release: () => void;
    let processBody: unknown;
    beforeEach(() => {
        sendFollowUpMock.mockReset();
        sendFollowUpMock.mockResolvedValue(undefined);
        fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);
        localStorage.clear();
        Element.prototype.scrollIntoView = vi.fn();
        const gate = new Promise<void>(resolve => { release = resolve; });
        const proc = {
            id: KEY,
            status: 'completed',
            sdkSessionId: 'sess-1',
            metadata: { mode: 'autopilot', sessionId: 'sess-1', provider: 'claude' },
            conversationTurns: turns,
        };
        processBody = { process: proc };
        fetchMock.mockImplementation(async (url: string) => {
            const u = typeof url === 'string' ? url : '';
            if (u.includes('/processes/')) await gate;
            const body = u.includes('/skills/all') ? { merged: [] }
                : u.includes('/processes/') ? processBody

                    : {};
            return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
        });
    });
    afterEach(() => { vi.unstubAllGlobals(); });

    it('shows no mode or provider and cannot send until the record arrives, then shows the real mode', async () => {
        render(<Wrap><Seeded /></Wrap>);
        await screen.findByTestId('chat-input-toolbar');

        expect(screen.queryByTestId('mode-selector')).toBeNull();
        expect(screen.queryByTestId('mode-cycle-btn-compact')).toBeNull();
        expect(screen.queryByTestId('agent-selector-chip-btn')).toBeNull();

        release();
        const cycle = await screen.findByTestId('mode-cycle-btn-compact');
        expect(cycle.getAttribute('aria-label')).toContain('autopilot');
        expect(screen.getByTestId('agent-selector-chip-btn')).toBeTruthy();
    });

    it('keeps Send off while the settings are unknown, keeps the typed text, and sends afterwards', async () => {
        render(<Wrap><Seeded /></Wrap>);
        await screen.findByTestId('chat-input-toolbar');
        const input = screen.getByTestId('activity-chat-input') as HTMLTextAreaElement;
        fireEvent.change(input, { target: { value: 'my draft' } });
        const send = screen.getByTestId('activity-chat-send-btn') as HTMLButtonElement;
        expect(send.disabled).toBe(true);
        fireEvent.click(send);
        expect(sendFollowUpMock).not.toHaveBeenCalled();

        release();
        await screen.findByTestId('mode-cycle-btn-compact');
        expect((screen.getByTestId('activity-chat-input') as HTMLTextAreaElement).value).toBe('my draft');
        await waitFor(() => expect((screen.getByTestId('activity-chat-send-btn') as HTMLButtonElement).disabled).toBe(false));
        fireEvent.click(screen.getByTestId('activity-chat-send-btn'));
        expect(sendFollowUpMock).toHaveBeenCalledTimes(1);
    });

    it('unlocks the composer when the chat has no process record', async () => {
        processBody = { process: null };
        render(<Wrap><Seeded /></Wrap>);
        await screen.findByTestId('chat-input-toolbar');
        release();
        await waitFor(() => expect((screen.getByTestId('activity-chat-send-btn') as HTMLButtonElement).disabled).toBe(false));
        expect(screen.getByTestId('mode-cycle-btn-compact')).toBeTruthy();
    });
});
