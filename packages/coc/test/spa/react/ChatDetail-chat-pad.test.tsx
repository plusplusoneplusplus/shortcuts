/**
 * Chat Pad mounted in the real ChatDetail: gated by `features.chatPad`, loaded
 * from GET /pad, updated live from the chat's `pad-updated` SSE event, placed
 * clear of the minimap, and reopened from the header overflow menu.
 */
/* @vitest-environment jsdom */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import React, { type ReactNode } from 'react';
import { AppProvider } from '../../../src/server/spa/client/react/contexts/AppContext';
import { QueueProvider } from '../../../src/server/spa/client/react/contexts/QueueContext';
import { ToastProvider } from '../../../src/server/spa/client/react/contexts/ToastContext';
import { NotificationProvider } from '../../../src/server/spa/client/react/contexts/NotificationContext';
import { TaskProvider } from '../../../src/server/spa/client/react/contexts/TaskContext';

const { mockState } = vi.hoisted(() => ({
    mockState: {
        padEnabled: true,
        isMobile: false,
        sseOptions: null as any,
    },
}));

vi.mock('../../../src/server/spa/client/react/utils/config', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return { ...actual, isChatPadEnabled: () => mockState.padEnabled };
});

vi.mock('../../../src/server/spa/client/react/hooks/preferences/useDisplaySettings', () => ({
    useDisplaySettings: () => ({ showReportIntent: false, toolCompactness: 0, taskCardDensity: 'compact', groupSingleLineMessages: false }),
    invalidateDisplaySettings: vi.fn(),
}));

vi.mock('../../../src/server/spa/client/react/contexts/ChatPreferencesContext', () => ({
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

vi.mock('../../../src/server/spa/client/react/contexts/PopOutContext', () => ({
    usePopOut: () => ({
        poppedOutTasks: new Set<string>(),
        markPoppedOut: vi.fn(),
        markRestored: vi.fn(),
        postMessage: vi.fn(),
    }),
}));

vi.mock('../../../src/server/spa/client/react/contexts/FloatingChatsContext', () => ({
    useFloatingChats: () => ({
        floatingChats: new Map(),
        floatChat: vi.fn(),
        unfloatChat: vi.fn(),
        isFloating: () => false,
    }),
}));

// Capture the SSE options so a test can deliver a live `pad-updated` event.
vi.mock('../../../src/server/spa/client/react/features/chat/hooks/useChatSSE', () => ({
    useChatSSE: (opts: any) => { mockState.sseOptions = opts; return { stopStreaming: vi.fn() }; },
}));

vi.mock('../../../src/server/spa/client/react/features/chat/hooks/useSendMessage', () => ({
    useSendMessage: () => ({
        sendFollowUp: vi.fn().mockResolvedValue(undefined),
        closeFollowUpStream: vi.fn(),
        onSendComplete: vi.fn(),
    }),
}));

vi.mock('../../../src/server/spa/client/react/queue/hooks/useQueuedTaskPoll', () => ({
    useQueuedTaskPoll: () => {},
}));

vi.mock('../../../src/server/spa/client/react/features/chat/hooks/useChatWindowActions', () => ({
    useChatWindowActions: () => ({ handlePopOut: vi.fn(), handleFloat: vi.fn() }),
}));

vi.mock('../../../src/server/spa/client/react/features/chat/hooks/useFileAttachments', () => ({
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

vi.mock('../../../src/server/spa/client/react/hooks/ui/useBreakpoint', () => ({
    useBreakpoint: () => mockState.isMobile
        ? { isMobile: true, isTablet: false, isDesktop: false, breakpoint: 'mobile' as const }
        : { isMobile: false, isTablet: false, isDesktop: true, breakpoint: 'desktop' as const },
}));

vi.mock('../../../src/server/spa/client/react/hooks/useModels', () => ({
    useModels: () => ({ models: [], loading: false, error: null, reload: vi.fn() }),
}));

vi.mock('../../../src/server/spa/client/react/hooks/useProviderEffortTiers', () => ({
    useProviderEffortTiers: () => ({
        tiers: {}, loading: false, error: null, saveError: null, saving: false, dirty: false,
        setTier: vi.fn(), clearTier: vi.fn(), save: vi.fn(), cancel: vi.fn(), reload: vi.fn(),
    }),
}));

vi.mock('../../../src/server/spa/client/react/features/chat/hooks/useContainerWidth', () => ({
    useContainerWidth: () => ({ width: 800, tier: 'wide', isWide: true, isMedium: false, isNarrow: false }),
}));

vi.mock('../../../src/server/spa/client/react/features/chat/hooks/useDraftStore', () => ({
    getDraft: () => null,
    setDraft: vi.fn(),
    clearDraft: vi.fn(),
    pruneExpired: vi.fn(),
}));

vi.mock('../../../src/server/spa/client/react/features/chat/hooks/useAskUserDraftStore', () => ({
    getAskUserDraft: () => null,
    setAskUserDraft: vi.fn(),
    clearAskUserDraft: vi.fn(),
    clearOtherAskUserDraftsForProcess: vi.fn(),
    pruneExpiredAskUserDrafts: vi.fn(),
    clearAskUserDraftsForProcess: vi.fn(),
}));

vi.mock('../../../src/server/spa/client/react/features/chat/hooks/useSlashCommands', () => ({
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

vi.mock('../../../src/server/spa/client/react/shared/RichTextInput', async () => {
    const R = await import('react');
    return {
        RichTextInput: R.forwardRef((props: any, ref: any) => {
            R.useImperativeHandle(ref, () => ({ getValue: () => '', setValue: () => {}, focus: () => {} }), []);
            return R.createElement('div', { 'data-testid': props['data-testid'] ?? 'activity-chat-input' });
        }),
    };
});

vi.mock('../../../src/server/spa/client/react/features/chat/conversation/ConversationMiniMap', () => ({
    ConversationMiniMap: () => React.createElement('div', { 'data-testid': 'conversation-minimap' }),
    CONVERSATION_MINIMAP_WIDTH: 28,
}));

// Markdown rendering — kept cheap; ConversationTurnBubble itself stays REAL.
vi.mock('../../../src/server/spa/client/react/shared/MarkdownView', () => ({
    MarkdownView: ({ html }: { html: string }) =>
        React.createElement('div', { 'data-testid': 'markdown-view', dangerouslySetInnerHTML: { __html: html } }),
}));

vi.mock('../../../src/server/spa/client/diff/markdown-renderer', () => ({
    renderMarkdownToHtml: (s: string) => `<p>${s}</p>`,
}));

import { ChatDetail } from '../../../src/server/spa/client/react/features/chat/ChatDetail';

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
let padRequests: string[];

const row = (id: string, key: string, value: string) => ({ id, key, value, updatedAt: '2026-12-02T00:00:00Z', updatedBy: 'ai' });

async function renderChat(pad: { rows: unknown[]; note: string; revision: number }, props: Partial<React.ComponentProps<typeof ChatDetail>> = {}) {
    const task = {
        id: 'task-1',
        type: 'chat',
        status: 'completed',
        processId: 'proc-1',
        displayName: 'Test Chat',
        createdAt: '2025-06-01T12:00:00Z',
        payload: { kind: 'chat', mode: 'autopilot', prompt: 'Hello world', workingDirectory: '/home/user/project' },
        metadata: {},
    };
    const proc = {
        id: 'proc-1',
        status: 'completed',
        metadata: { mode: 'autopilot', sessionId: 'sess-1' },
        conversationTurns: [
            { role: 'user', content: 'Hello', turnIndex: 0, timeline: [] },
            { role: 'assistant', content: 'Hi there', turnIndex: 1, timeline: [] },
        ],
    };
    fetchMock.mockImplementation(async (url: string) => {
        const u = typeof url === 'string' ? url : '';
        if (u.includes('/pad')) padRequests.push(u);
        const body = u.includes('/pad') ? pad
            : u.includes('/skills/all') ? { merged: [] }
                : u.includes('/queue/') ? { task }
                    : u.includes('/processes/') ? { process: proc }
                        : {};
        return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    render(<Wrap><ChatDetail taskId="task-1" {...props} /></Wrap>);
    await waitFor(() => {
        expect(document.querySelector('.chat-message.user[data-turn-index="0"]')).toBeTruthy();
    });
}

function openOverflow() {
    fireEvent.click(screen.getByTestId('chat-header-overflow-btn'));
}

beforeEach(() => {
    mockState.padEnabled = true;
    mockState.isMobile = false;
    mockState.sseOptions = null;
    padRequests = [];
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    localStorage.clear();
    Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('ChatDetail Chat Pad', () => {
    it('loads the pad for the chat process and floats it clear of the minimap', async () => {
        await renderChat({ rows: [row('r1', 'Request ID', 'abc-123')], note: '', revision: 2 });
        const card = await screen.findByTestId('chat-pad-card');
        expect(card.textContent).toContain('Request ID');
        expect(card.textContent).toContain('abc-123');
        expect(padRequests.some(u => u.includes('/processes/proc-1/pad'))).toBe(true);
        expect(screen.getByTestId('conversation-minimap')).toBeTruthy();
        expect(card.style.right).toBe('44px');
    });

    it('floats at the top-right without the minimap inset in floating chats', async () => {
        await renderChat({ rows: [row('r1', 'Request ID', 'abc-123')], note: '', revision: 2 }, { variant: 'floating' });
        const card = await screen.findByTestId('chat-pad-card');
        expect(screen.queryByTestId('conversation-minimap')).toBeNull();
        expect(card.style.right).toBe('16px');
        expect(card.textContent).toContain('abc-123');
    });

    it('works in pop-out and repo-group member chats, scoped to the given workspace', async () => {
        await renderChat({ rows: [row('r1', 'Region', 'westus2')], note: '', revision: 1 }, { isPopOut: true, workspaceId: 'ws-member' });
        const card = await screen.findByTestId('chat-pad-card');
        expect(card.textContent).toContain('westus2');
        expect(padRequests.some(u => u.includes('/processes/proc-1/pad') && u.includes('workspace=ws-member'))).toBe(true);
    });

    it('on mobile shows a pill that opens the pad as a bottom sheet', async () => {
        mockState.isMobile = true;
        await renderChat({ rows: [row('r1', 'Request ID', 'abc-123')], note: '', revision: 2 });
        const pill = await screen.findByTestId('chat-pad-pill');
        expect(pill.style.right).toBe('16px');
        expect(screen.queryByTestId('chat-pad-card')).toBeNull();
        // ChatDetail can still re-render the pill after its first appearance,
        // and a click on the replaced node is lost. Click the current one.
        const sheet = await waitFor(() => {
            const open = screen.queryByTestId('bottomsheet-panel');
            if (open) return open;
            fireEvent.click(screen.getByTestId('chat-pad-pill'));
            return screen.getByTestId('bottomsheet-panel');
        });
        expect(sheet.contains(screen.getByTestId('chat-pad-card'))).toBe(true);
        expect(sheet.textContent).toContain('abc-123');
    });

    it('stays hidden while empty and appears on a live AI pad-updated event', async () => {
        await renderChat({ rows: [], note: '', revision: 0 });
        await waitFor(() => expect(padRequests.length).toBeGreaterThan(0));
        expect(screen.queryByTestId('chat-pad-card')).toBeNull();
        expect(mockState.sseOptions?.onPadUpdated).toBeTypeOf('function');

        act(() => {
            mockState.sseOptions.onPadUpdated({
                rows: [row('r1', 'Region', 'westus2')], note: '', revision: 1, editor: 'ai', changedRowIds: ['r1'],
            });
        });
        const card = await screen.findByTestId('chat-pad-card');
        expect(card.textContent).toContain('westus2');
    });

    it('reopens an empty pad from the header overflow menu', async () => {
        await renderChat({ rows: [], note: '', revision: 0 });
        await waitFor(() => expect(padRequests.length).toBeGreaterThan(0));
        openOverflow();
        fireEvent.click(await screen.findByTestId('overflow-item-show-pad'));
        expect(await screen.findByTestId('chat-pad-card')).toBeTruthy();
    });

    it('renders nothing, offers no menu item and never fetches when the setting is off', async () => {
        mockState.padEnabled = false;
        await renderChat({ rows: [row('r1', 'Request ID', 'abc-123')], note: '', revision: 2 });
        expect(screen.queryByTestId('chat-pad-card')).toBeNull();
        expect(padRequests).toEqual([]);
        openOverflow();
        expect(screen.queryByTestId('overflow-item-show-pad')).toBeNull();
    });
});
