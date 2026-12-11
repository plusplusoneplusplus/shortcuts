/**
 * Render tests for ChatDetail — the right-pane chat orchestrator.
 *
 * Covers: container rendering, loading/error states, pending task display,
 * mode selector, follow-up send, cancel/move-to-top, back navigation,
 * copy conversation, streaming turns, draft restore, session management,
 * skills, image paste, and workspace ID propagation.
 *
 * Heavy mocking of hooks keeps tests focused on orchestrator behaviour;
 * sub-component wiring (FollowUpInputArea, ChatHeader, ConversationArea)
 * is verified via prop-forwarding and data-testid assertions.
 */
/* @vitest-environment jsdom */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import React, { useEffect, type ReactNode, createRef } from 'react';
import { AppProvider, useApp } from '../../../src/react/contexts/AppContext';
import { QueueProvider, useQueue } from '../../../src/react/contexts/QueueContext';
import { ToastProvider } from '../../../src/react/contexts/ToastContext';
import { NotificationProvider } from '../../../src/react/contexts/NotificationContext';
import { TaskProvider } from '../../../src/react/contexts/TaskContext';
import {
    STOPPED_CHAT_STRICT_RESUME_FAILED_MESSAGE,
    STOPPED_CHAT_STRICT_RESUME_FAILED_REASON,
} from '@plusplusoneplusplus/coc-client';

import { attachSelectionToChat, hasActiveChatAttachSubscriber, resetActiveChatAttach } from '../../../src/react/features/chat/activeChatAttach';
import { createFileSelectionContextPayload } from '../../../src/react/features/chat/sessionContextDrag';
import { resetNewChatSeedContext, drainNewChatSeedContext } from '../../../src/react/features/chat/newChatSeedContext';
import type { PrStatusCardItem } from '../../../src/react/features/chat/conversation/PrStatusCard';
import { UnifiedPanelHostProvider } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelHost';
import { useCurrentChatSend } from '../../../src/react/features/repo-detail/unified-right-panel/currentChatSend';
import { CommentSidebar } from '../../../src/react/tasks/comments/CommentSidebar';
import { getBrowserControlScope } from '../../../src/react/shared/file-path/browser-control-scope';
import { clearSentinelTodoExcursion, startSentinelTodoExcursion, getSentinelTodoExcursion } from '../../../src/react/features/repo-detail/unified-right-panel/sentinelTodoExcursion';

// ── Module mocks (hoisted before imports) ──────────────────────────────────

// Hoisted tracker for mock state
const { mockState } = vi.hoisted(() => ({
    mockState: {
        responseLinkHref: null as string | null,
        defaultChatStyle: 'default' as string,
        prItems: [] as PrStatusCardItem[],
        sessionContextAttachmentsEnabled: false,
        compactNow: vi.fn().mockResolvedValue(undefined),
        sendFollowUp: vi.fn().mockResolvedValue(undefined),
        modelLookups: vi.fn(),
        closeFollowUpStream: vi.fn(),
        onSendComplete: vi.fn(),
        stopStreaming: vi.fn(),
        handlePopOut: vi.fn(),
        handleFloat: vi.fn(),
        windowActionsOptions: undefined as undefined | {
            workspaceId?: string;
            sourceSelectionId?: string;
            sourceBaseUrl?: string;
        },
        getDraft: vi.fn().mockReturnValue(null) as ReturnType<typeof vi.fn>,
        setDraft: vi.fn(),
        pruneExpired: vi.fn(),
        clearDraft: vi.fn(),
        clearAskUserDraftsForProcess: vi.fn(),
        addFromPaste: vi.fn(),
        removeAttachment: vi.fn(),
        clearAttachments: vi.fn(),
        richTextValue: '',
        richTextSetValueCalls: [] as Array<[string, number?]>,
        // Per-test toggles for the follow-up effort-tier selector (AC-02/AC-03).
        // Default off / empty so existing tests keep the legacy model+effort UI.
        effortLevelsEnabled: false,
        effortTiers: {} as Record<string, { model: string; reasoningEffort: string }>,
        models: [] as Array<Record<string, unknown>>,
        // Per-test toggle for the follow-up Style chip. Off by default so existing
        // tests keep the pre-experiment toolbar.
        chatStyleSelectorEnabled: false,
        realMinimap: false,
        sseOptions: undefined as any,
    },
}));

// Config
vi.mock('../../../src/react/utils/config', () => ({
    isSchedulerDelayHintEnabled: () => false,
    isChatPadEnabled: () => false,
    isFeatureEnabled: () => false,
    getFeatureValue: () => undefined,
    isComposerWordHintEnabled: () => false,
    isVoiceDictationEnabled: () => false,
    isContainerMode: () => false,
    getApiBase: () => '/api',
    getWsPath: () => '/ws',
    getWsUrl: () => 'ws://localhost/ws',
    isRalphEnabled: () => true,
    isRalphMultiAgentGrillEnabled: () => false,
    isCronEnabled: () => false,
    isForEachEnabled: () => false,
    isSentinelEnabled: () => false,
    getDefaultProvider: () => 'copilot' as const,
    getActiveProvider: () => 'copilot' as const,
    isEffortLevelsEnabled: () => mockState.effortLevelsEnabled,
    isChatStyleSelectorEnabled: () => mockState.chatStyleSelectorEnabled,
    isChatProviderSwitchingEnabled: () => false,
    getDefaultChatStyle: () => mockState.defaultChatStyle,
    isSessionContextAttachmentsEnabled: () => mockState.sessionContextAttachmentsEnabled,
    getPrewarmDebounceMs: () => 500,
    getWarmClientTtlMs: () => 300000,
    isCanvasEnabled: () => false,
    isQuickAskSidenotesEnabled: () => false,
    DASHBOARD_CONFIG_UPDATED_EVENT: 'coc-dashboard-config-updated',
}));

// Keep the shared PR renderer real; isolate provider reads from chat orchestration.
vi.mock('../../../src/react/features/chat/conversation/usePrChatStatusItems', () => ({
    usePrChatStatusItems: () => ({ items: mockState.prItems, retry: vi.fn(), refresh: vi.fn(), refreshingKeys: new Set() }),
}));

// Display settings
vi.mock('../../../src/react/hooks/preferences/useDisplaySettings', () => ({
    useDisplaySettings: () => ({ showReportIntent: false, toolCompactness: 0, taskCardDensity: 'compact', groupSingleLineMessages: false }),
    invalidateDisplaySettings: vi.fn(),
}));

// Chat preferences
vi.mock('../../../src/react/contexts/ChatPreferencesContext', () => ({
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

// Pop-out context
vi.mock('../../../src/react/contexts/PopOutContext', () => ({
    usePopOut: () => ({
        poppedOutTasks: new Set<string>(),
        markPoppedOut: vi.fn(),
        markRestored: vi.fn(),
        postMessage: vi.fn(),
    }),
}));

// Floating chats context
vi.mock('../../../src/react/contexts/FloatingChatsContext', () => ({
    useFloatingChats: () => ({
        floatingChats: new Map(),
        floatChat: vi.fn(),
        unfloatChat: vi.fn(),
        isFloating: () => false,
    }),
}));

// useChatSSE
vi.mock('../../../src/react/features/chat/hooks/useChatSSE', () => ({
    useChatSSE: (options: any) => { mockState.sseOptions = options; return { stopStreaming: mockState.stopStreaming }; },
}));

// useSendMessage
vi.mock('../../../src/react/features/chat/hooks/useSendMessage', () => ({
    useSendMessage: (opts: any) => {
        // Capture setSessionExpired for session expiry tests
        (globalThis as any).__useSendMessage_opts = opts;
        return {
            compactNow: mockState.compactNow,
            sendFollowUp: mockState.sendFollowUp,
            closeFollowUpStream: mockState.closeFollowUpStream,
            onSendComplete: mockState.onSendComplete,
        };
    },
}));

// useQueuedTaskPoll
vi.mock('../../../src/react/queue/hooks/useQueuedTaskPoll', () => ({
    useQueuedTaskPoll: () => {},
}));

// useChatWindowActions
vi.mock('../../../src/react/features/chat/hooks/useChatWindowActions', () => ({
    useChatWindowActions: (options: typeof mockState.windowActionsOptions) => {
        mockState.windowActionsOptions = options;
        return {
            handlePopOut: mockState.handlePopOut,
            handleFloat: mockState.handleFloat,
        };
    },
}));

// useFileAttachments
vi.mock('../../../src/react/features/chat/hooks/useFileAttachments', () => ({
    useFileAttachments: () => ({
        attachments: [],
        images: [],
        addFromPaste: mockState.addFromPaste,
        addFromFileInput: vi.fn(),
        removeAttachment: mockState.removeAttachment,
        clearAttachments: mockState.clearAttachments,
        error: null,
        clearError: vi.fn(),
        toPayload: () => [],
    }),
}));

// useBreakpoint
vi.mock('../../../src/react/hooks/ui/useBreakpoint', () => ({
    useBreakpoint: () => ({ isMobile: false, isTablet: false, isDesktop: true, breakpoint: 'desktop' as const }),
}));

// useModels — return empty list so ChatDetail renders without a real API
vi.mock('../../../src/react/hooks/useModels', () => ({
    useModels: (...args: unknown[]) => {
        mockState.modelLookups(...args);
        return { models: mockState.models, loading: false, error: null, reload: vi.fn() };
    },
}));

// useProviderEffortTiers — return empty tier map so ChatDetail renders without a real API
vi.mock('../../../src/react/hooks/useProviderEffortTiers', () => ({
    useProviderEffortTiers: () => ({
        tiers: mockState.effortTiers,
        loading: false,
        error: null,
        saveError: null,
        saving: false,
        dirty: false,
        setTier: vi.fn(),
        clearTier: vi.fn(),
        save: vi.fn(),
        cancel: vi.fn(),
        reload: vi.fn(),
    }),
}));

vi.mock('../../../src/react/features/chat/hooks/useContainerWidth', () => ({
    useContainerWidth: () => ({ width: 800, tier: 'wide', isWide: true, isMedium: false, isNarrow: false }),
}));

// useDraftStore
vi.mock('../../../src/react/features/chat/hooks/useDraftStore', () => ({
    getDraft: (...args: any[]) => mockState.getDraft(...args),
    setDraft: (...args: any[]) => mockState.setDraft(...args),
    clearDraft: (...args: any[]) => mockState.clearDraft(...args),
    pruneExpired: () => mockState.pruneExpired(),
}));

vi.mock('../../../src/react/features/chat/hooks/useAskUserDraftStore', () => ({
    getAskUserDraft: () => null,
    setAskUserDraft: vi.fn(),
    clearAskUserDraft: vi.fn(),
    clearOtherAskUserDraftsForProcess: vi.fn(),
    pruneExpiredAskUserDrafts: vi.fn(),
    clearAskUserDraftsForProcess: (...args: any[]) => mockState.clearAskUserDraftsForProcess(...args),
}));

// useSlashCommands
vi.mock('../../../src/react/features/chat/hooks/useSlashCommands', () => ({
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

// RichTextInput — lightweight test double
vi.mock('../../../src/react/shared/RichTextInput', async () => {
    const R = await import('react');
    return {
        RichTextInput: R.forwardRef((props: any, ref: any) => {
            R.useImperativeHandle(ref, () => ({
                getValue: () => mockState.richTextValue,
                setValue: (text: string, cursorPos?: number) => {
                    mockState.richTextSetValueCalls.push([text, cursorPos]);
                    mockState.richTextValue = text;
                },
                focus: () => {},
            }), []);
            return R.createElement('div', {
                'data-testid': props['data-testid'] ?? 'activity-chat-input',
                'data-placeholder': props.placeholder,
                contentEditable: !props.disabled,
                onKeyDown: props.onKeyDown,
                onInput: (e: any) => props.onChange?.(e.currentTarget?.textContent ?? ''),
                onPaste: props.onPaste,
            });
        }),
    };
});

// Keep the real minimap available for mode/visibility regressions.
vi.mock('../../../src/react/features/chat/conversation/ConversationMiniMap', async importOriginal => {
    const actual = await importOriginal<typeof import('../../../src/react/features/chat/conversation/ConversationMiniMap')>();
    return {
        ...actual,
        ConversationMiniMap: (props: React.ComponentProps<typeof actual.ConversationMiniMap>) => mockState.realMinimap
            ? <actual.ConversationMiniMap {...props} />
            : React.createElement('div', { 'data-testid': 'conversation-minimap' }),
    };
});

// ConversationTurnBubble — stub that renders turn content
vi.mock('../../../src/react/features/chat/conversation/ConversationTurnBubble', () => ({
    chatMarkdownToHtml: (content: string) => content,
    ConversationTurnBubble: (props: any) => {
        const turnIndex = props.turn?.turnIndex;
        const children: React.ReactNode[] = [props.turn?.content ?? ''];
        if (mockState.responseLinkHref && props.turn?.role === 'assistant') children.push(
            React.createElement('div', { key: 'response-link', className: 'markdown-body' },
                React.createElement('a', { href: mockState.responseLinkHref }, 'Open response chat')));

        if (props.onPinTurn && turnIndex != null) {
            children.push(React.createElement('button', {
                key: 'pin',
                'data-testid': `pin-turn-${turnIndex}`,
                onClick: () => props.onPinTurn(turnIndex, !props.turn?.pinnedAt),
            }, props.turn?.pinnedAt ? 'Unpin' : 'Pin'));
        }
        if (props.onArchiveTurn && turnIndex != null) {
            children.push(React.createElement('button', {
                key: 'archive',
                'data-testid': `archive-turn-${turnIndex}`,
                onClick: () => props.onArchiveTurn(turnIndex, !props.turn?.archived),
            }, props.turn?.archived ? 'Unarchive' : 'Archive'));
        }
        if (props.turn?.interrupted && props.onContinueInterrupted && turnIndex != null) {
            children.push(React.createElement('button', {
                key: 'continue-interrupted',
                'data-testid': `continue-interrupted-${turnIndex}`,
                onClick: props.onContinueInterrupted,
            }, 'Continue / retry'));
        }
        return React.createElement('div', {
            className: `chat-message ${props.turn?.role}`,
            'data-chat-id': props.taskId,
            'data-testid': `turn-${props.turn?.role}`,
            'data-turn-index': turnIndex,
            'data-conversation-mode': props.conversationMode,
            'data-conversation-owner': props.conversationOwnerKey,
            'data-pinned': props.turn?.pinnedAt ? 'true' : 'false',
            'data-archived': props.turn?.archived ? 'true' : 'false',
        }, ...children);
    },
}));

// QueuedBubble — stub
vi.mock('../../../src/react/features/chat/QueuedBubble', () => ({
    QueuedBubble: (props: any) => React.createElement('div', { 'data-testid': 'queued-bubble' }, props.msg?.content ?? ''),
    QueuedFollowUps: (props: any) =>
        React.createElement('div', { 'data-testid': 'queued-followups', 'data-count': props.queue?.length ?? 0 },
            ...(props.queue ?? []).map((message: any) => React.createElement('button', {
                key: message.id, 'data-testid': `remove-pending-${message.id}`,
                onClick: () => props.onCancel?.(message.id),
            }, 'Remove queued follow-up'))),
}));

// BackgroundTasksIndicator — stub
vi.mock('../../../src/react/features/chat/BackgroundTasksIndicator', () => ({
    BackgroundTasksIndicator: () => React.createElement('div', { 'data-testid': 'bg-tasks-indicator' }),
}));

// PendingTaskInfoPanel — stub that exposes props
vi.mock('../../../src/react/queue/PendingTaskInfoPanel', () => ({
    PendingTaskInfoPanel: (props: any) =>
        React.createElement('div', { 'data-testid': 'pending-task-info-panel' },
            React.createElement('button', { 'data-testid': 'cancel-task-btn', onClick: props.onCancel }, 'Cancel Task'),
            React.createElement('button', { 'data-testid': 'move-to-top-btn', onClick: props.onMoveToTop }, 'Move to Top'),
            props.task?.payload?.prompt && React.createElement('span', { 'data-testid': 'pending-prompt' }, props.task.payload.prompt),
        ),
}));

// ConversationMetadataPopover — getSessionIdFromProcess + stub component
vi.mock('../../../src/react/features/chat/conversation/ConversationMetadataPopover', () => ({
    getSessionIdFromProcess: (proc: any) => proc?.sdkSessionId ?? proc?.sessionId ?? proc?.metadata?.sessionId ?? null,
    ConversationMetadataPopover: (props: any) => React.createElement('div', { 'data-testid': 'metadata-popover' },
        props.toolInventoryTarget && React.createElement('button', {
            'data-testid': 'inspect-tools',
            onClick: () => {
                const { client, workspaceId, processId } = props.toolInventoryTarget;
                void client.processes.getToolInventory(processId, { workspace: workspaceId });
            },
        }, 'Tools'),
    ),
}));

// shared — use real module (Badge, Button, Spinner, etc.)
vi.mock('../../../src/react/ui', async (importOriginal) => {
    const actual = await importOriginal<Record<string, any>>();
    return {
        ...actual,
    };
});

// Now import the component under test (after mocks)
vi.mock('../../../src/react/features/chat/RalphStartPanel', () => ({
    RalphStartPanel: (props: any) => React.createElement('div', {
        'data-testid': 'ralph-start-banner',
        'data-goal-path': props.goalFilePath,
        'data-direct-launch': String(!!props.useLaunchEndpoint),
    }),
}));
vi.mock('../../../src/react/features/chat/ImplementPlanCard', () => ({
    ImplementPlanCard: (props: any) => React.createElement('div', {
        'data-testid': 'implementation-banner',
        'data-plan-path': props.planFilePath,
        'data-canvas-id': props.planCanvasId,
    }),
}));

import { ChatDetail } from '../../../src/react/features/chat/ChatDetail';
import { registerCloneBaseUrls, resetCloneRegistryForTests, setActiveCloneForRouting } from '../../../src/react/repos/cloneRegistry';
import { getCocClientFor } from '../../../src/react/api/cocClient';
import { WorkspaceOwnerContext } from '../../../src/react/repos/workspaceOwnerContext';

// ── Provider wrapper ───────────────────────────────────────────────────────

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

/**
 * Seeds a pending (queued) task into queue state and renders ChatDetail.
 */
function SeededChatDetail({ task, ...rest }: { task: any } & Partial<React.ComponentProps<typeof ChatDetail>>) {
    const { dispatch: queueDispatch } = useQueue();
    useEffect(() => {
        queueDispatch({ type: 'QUEUE_UPDATED', queue: { queued: [task], running: [], stats: {} } });
        queueDispatch({ type: 'SELECT_QUEUE_TASK', id: task.id });
    }, []);
    return <ChatDetail taskId={task.id} {...rest} />;
}

function ProcessStateChatDetail({ processes, ...rest }: {
    processes: any[];
} & React.ComponentProps<typeof ChatDetail>) {
    const { dispatch: appDispatch } = useApp();
    useEffect(() => {
        appDispatch({ type: 'SET_PROCESSES', processes });
    }, [appDispatch, processes]);
    return <ChatDetail {...rest} />;
}

// ── Factories ──────────────────────────────────────────────────────────────

function makeTask(overrides?: Partial<any>): any {
    return {
        id: 'task-1',
        type: 'chat',
        status: 'completed',
        processId: 'proc-1',
        displayName: 'Test Chat',
        createdAt: '2025-06-01T12:00:00Z',
        payload: {
            kind: 'chat',
            mode: 'autopilot',
            prompt: 'Hello world',
            workingDirectory: '/home/user/project',
        },
        metadata: {},
        ...overrides,
    };
}

function makePendingTask(overrides?: Partial<any>): any {
    return makeTask({
        type: 'workflow',
        status: 'queued',
        processId: undefined,
        ...overrides,
    });
}

function makeProcess(overrides?: Partial<any>): any {
    return {
        id: 'proc-1',
        status: 'completed',
        metadata: { mode: 'autopilot', sessionId: 'sess-default' },
        conversationTurns: [
            { role: 'user', content: 'Hello', turnIndex: 0, timeline: [] },
            { role: 'assistant', content: 'Hi there', turnIndex: 1, timeline: [] },
        ],
        ...overrides,
    };
}

// ── Fetch helpers ──────────────────────────────────────────────────────────

let fetchMock: ReturnType<typeof vi.fn>;

function setupFetch(handlers: Record<string, any>) {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        const urlStr = typeof url === 'string' ? url : '';
        for (const [pattern, response] of Object.entries(handlers)) {
            if (urlStr.includes(pattern)) {
                if (typeof response === 'function') return response(urlStr, init);
                const status = response?.status ?? 200;
                const body = response?.body !== undefined ? response.body : response;
                return new Response(JSON.stringify(body), {
                    status,
                    headers: { 'content-type': 'application/json' },
                });
            }
        }
        return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
    });
}

function setupStandardFetch(task?: any, process?: any) {
    const t = task ?? makeTask();
    const p = process ?? makeProcess();
    setupFetch({
        '/skills/all': { body: { merged: [] } },
        '/queue/': { body: { task: t } },
        '/processes/': { body: { process: p, conversation: p.conversation } },
        '/models': { body: [] },
    });
}

// ── Setup / teardown ───────────────────────────────────────────────────────

beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    resetCloneRegistryForTests();
    mockState.responseLinkHref = null;
    mockState.defaultChatStyle = 'default';
    mockState.prItems = [];
    mockState.sessionContextAttachmentsEnabled = false;
    mockState.realMinimap = false;
    mockState.sseOptions = undefined;
    resetActiveChatAttach();
    // Reset mock state
    mockState.compactNow.mockReset().mockResolvedValue(undefined);
    mockState.sendFollowUp.mockReset().mockResolvedValue(undefined);
    mockState.modelLookups.mockReset();
    mockState.closeFollowUpStream.mockReset();
    mockState.onSendComplete.mockReset();
    mockState.stopStreaming.mockReset();
    mockState.handlePopOut.mockReset();
    mockState.handleFloat.mockReset();
    mockState.getDraft.mockReset().mockReturnValue(null);
    mockState.setDraft.mockReset();
    mockState.pruneExpired.mockReset();
    mockState.clearDraft.mockReset();
    mockState.clearAskUserDraftsForProcess.mockReset();
    mockState.addFromPaste.mockReset();
    mockState.removeAttachment.mockReset();
    mockState.clearAttachments.mockReset();
    mockState.richTextValue = '';
    mockState.richTextSetValueCalls = [];
    mockState.effortLevelsEnabled = false;
    mockState.effortTiers = {};
    mockState.models = [];
    localStorage.clear();
    // JSDOM polyfills
    Element.prototype.scrollIntoView = vi.fn();
    // navigator.clipboard
    Object.assign(navigator, {
        clipboard: {
            writeText: vi.fn().mockResolvedValue(undefined),
            write: vi.fn().mockResolvedValue(undefined),
        },
    });
});

afterEach(() => {
    vi.restoreAllMocks();
    resetCloneRegistryForTests();
    clearSentinelTodoExcursion();
    delete (globalThis as any).__useSendMessage_opts;
});

// ── Tests ──────────────────────────────────────────────────────────────────

describe('ChatDetail current-chat review send', () => {
    function SendProbe() {
        const sender = useCurrentChatSend();
        return <button data-testid="review-send" disabled={!!sender.disabledReason}
            data-requires-autopilot-confirmation={String(!!sender.requiresAutopilotConfirmation)}
            title={sender.disabledReason} onClick={() => { void sender.send('Review comments prompt'); }}>Send</button>;
    }
    function ReviewPanel() {
        const sender = useCurrentChatSend();
        return <CommentSidebar
            comments={[{ id: 'review-comment', taskId: 'review', comment: 'Fix this issue', status: 'open',
                selectedText: 'code', selection: { startLine: 1, endLine: 1, startColumn: 1, endColumn: 2 },
                createdAt: '', updatedAt: '' }]}
            loading={false}
            onResolve={() => {}} onUnresolve={() => {}} onDelete={() => {}} onEdit={() => {}}
            onAskAI={() => {}} onCommentClick={() => {}}
            onSendPrompt={(confirmed) => sender.send('Review comments prompt', confirmed)}
            confirmAutopilotBeforeSend={sender.requiresAutopilotConfirmation}
            sendDisabledReason={sender.disabledReason}
        />;
    }

    it.each([false, true])('publishes the actual follow-up handler with draft isolation (remote group=%s)', async remote => {
        const baseUrl = remote ? 'https://owner.example.test' : undefined;
        const owner = {
            workspaceId: 'ws-member',
            selectionId: remote ? 'remote:server-a:ws-member' : 'ws-member',
            baseUrl,
        };
        if (remote) registerCloneBaseUrls([
            { workspaceId: 'group-review', serverId: 'server-a', baseUrl: baseUrl! },
            { workspaceId: 'ws-member', serverId: 'server-a', baseUrl: baseUrl! },
            { workspaceId: 'ws-member', serverId: 'server-b', baseUrl: 'https://other.example.test' },
        ]);
        setupStandardFetch(makeTask(), makeProcess({ metadata: { workspaceId: 'ws-member', mode: 'autopilot', sessionId: 'session' } }));
        render(<Wrap><UnifiedPanelHostProvider host={{
            workspaceId: remote ? 'group-review' : 'ws-member', chatId: 'task-1',
            routingRef: remote ? 'remote:server-a:group-review' : null,
        }}>
            <WorkspaceOwnerContext.Provider value={owner}>
                <ChatDetail taskId="task-1" workspaceId="ws-member" sourceSelectionId={owner.selectionId} />
            </WorkspaceOwnerContext.Provider>
            <SendProbe />
        </UnifiedPanelHostProvider></Wrap>);
        const button = screen.getByTestId('review-send');
        await waitFor(() => {
            expect(button).not.toBeDisabled();
            expect(button).toHaveAttribute('data-requires-autopilot-confirmation', 'false');
        });
        const attachmentClears = mockState.clearAttachments.mock.calls.length;
        const draftClears = mockState.clearDraft.mock.calls.length;
        const composerWrites = [...mockState.richTextSetValueCalls];
        await act(async () => { fireEvent.click(button); });
        expect(mockState.sendFollowUp).toHaveBeenCalledExactlyOnceWith('Review comments prompt', 'enqueue', {
            includeComposerContext: false, throwOnError: true, waitForCompletion: false,
        });
        expect(mockState.clearAttachments).toHaveBeenCalledTimes(attachmentClears);
        expect(mockState.clearDraft).toHaveBeenCalledTimes(draftClears);
        expect(mockState.richTextSetValueCalls).toEqual(composerWrites);
        const sendOptions = (globalThis as any).__useSendMessage_opts;
        expect(sendOptions.selectedMode).toBe('autopilot');
        expect(sendOptions.messageClient).toBe(sendOptions.compactClient);
    });

    it('publishes an explanatory disabled state for read-only chats', async () => {
        setupStandardFetch();
        render(<Wrap><UnifiedPanelHostProvider host={{ workspaceId: 'ws-member', chatId: 'task-1' }}>
            <ChatDetail taskId="task-1" workspaceId="ws-member" readOnly /><SendProbe />
        </UnifiedPanelHostProvider></Wrap>);
        await waitFor(() => expect(screen.queryByTestId('activity-chat-loading')).toBeNull());
        expect(screen.getByTestId('review-send')).toBeDisabled();
        expect(screen.getByTestId('review-send')).toHaveAttribute('title', 'This chat is read-only.');
        expect(mockState.sendFollowUp).not.toHaveBeenCalled();
    });

    it('does not bypass missing-session composer restrictions', async () => {
        setupStandardFetch(makeTask(), makeProcess({ metadata: { workspaceId: 'ws-member' } }));
        render(<Wrap><UnifiedPanelHostProvider host={{ workspaceId: 'ws-member', chatId: 'task-1' }}>
            <ChatDetail taskId="task-1" workspaceId="ws-member" /><SendProbe />
        </UnifiedPanelHostProvider></Wrap>);
        await waitFor(() => expect(screen.queryByTestId('activity-chat-loading')).toBeNull());
        expect(screen.getByTestId('review-send')).toBeDisabled();
        expect(screen.getByTestId('review-send')).toHaveAttribute('title', expect.stringContaining('no session'));
        expect(mockState.sendFollowUp).not.toHaveBeenCalled();
    });

    it.each([false, true])('confirms Ask mode before using the supported Autopilot selector/send flow (remote=%s)', async remote => {
        const baseUrl = remote ? 'https://owner.example.test' : undefined;
        if (remote) registerCloneBaseUrls([
            { workspaceId: 'group-review', serverId: 'server-a', baseUrl: baseUrl! },
            { workspaceId: 'ws-member', serverId: 'server-a', baseUrl: baseUrl! },
        ]);
        const owner = { workspaceId: 'ws-member', selectionId: remote ? 'remote:server-a:ws-member' : 'ws-member', baseUrl };
        setupStandardFetch(makeTask({ payload: { kind: 'chat', mode: 'ask' } }),
            makeProcess({ metadata: { workspaceId: 'ws-member', mode: 'ask', sessionId: 'session' } }));
        mockState.getDraft.mockReturnValue({ text: 'Keep my draft', mode: 'ask' });
        render(<Wrap><UnifiedPanelHostProvider host={{
            workspaceId: remote ? 'group-review' : 'ws-member', chatId: 'task-1',
            routingRef: remote ? 'remote:server-a:group-review' : null,
        }}>
            <WorkspaceOwnerContext.Provider value={owner}>
                <ChatDetail taskId="task-1" workspaceId="ws-member" sourceSelectionId={owner.selectionId} />
            </WorkspaceOwnerContext.Provider><ReviewPanel />
        </UnifiedPanelHostProvider></Wrap>);
        const sendButton = screen.getByRole('button', { name: 'Send comments to current chat' });
        await waitFor(() => expect(sendButton).not.toBeDisabled());
        const before = (globalThis as any).__useSendMessage_opts;
        expect(before.selectedMode).toBe('ask');
        const draft = before.followUpInputRef.current;
        const clearCount = mockState.clearAttachments.mock.calls.length;
        fireEvent.click(sendButton);
        expect(screen.getByRole('dialog')).toHaveTextContent('can modify files');
        expect(mockState.sendFollowUp).not.toHaveBeenCalled();
        expect((globalThis as any).__useSendMessage_opts.selectedMode).toBe('ask');
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Switch to Autopilot and send' })); });
        expect(mockState.sendFollowUp).toHaveBeenCalledExactlyOnceWith('Review comments prompt', 'enqueue', {
            includeComposerContext: false, throwOnError: true, waitForCompletion: false, modeOverride: 'autopilot',
        });
        const after = (globalThis as any).__useSendMessage_opts;
        expect(after.selectedMode).toBe('autopilot');
        expect(after.followUpInputRef.current).toBe(draft);
        expect(after.messageClient).toBe(before.messageClient);
        expect(after.providerOverride).toBe(before.providerOverride);
        expect(after.activeProvider).toBe(before.activeProvider);
        expect(mockState.clearAttachments).toHaveBeenCalledTimes(clearCount);
        expect(mockState.clearDraft).not.toHaveBeenCalled();
    });

    it.each(['Cancel', 'Escape', 'Close', 'backdrop'])('leaves actual Ask mode unchanged when confirmation ends with %s', async dismiss => {
        setupStandardFetch(makeTask({ payload: { kind: 'chat', mode: 'ask' } }),
            makeProcess({ metadata: { workspaceId: 'ws-member', mode: 'ask', sessionId: 'session' } }));
        render(<Wrap><UnifiedPanelHostProvider host={{ workspaceId: 'ws-member', chatId: 'task-1' }}>
            <ChatDetail taskId="task-1" workspaceId="ws-member" /><ReviewPanel />
        </UnifiedPanelHostProvider></Wrap>);
        const sendButton = screen.getByRole('button', { name: 'Send comments to current chat' });
        await waitFor(() => expect(sendButton).not.toBeDisabled());
        fireEvent.click(sendButton);
        if (dismiss === 'Escape') fireEvent.keyDown(document, { key: 'Escape' });
        else if (dismiss === 'backdrop') fireEvent.click(screen.getByTestId('dialog-overlay'));
        else fireEvent.click(screen.getByRole('button', { name: dismiss }));
        expect(screen.queryByRole('dialog')).toBeNull();
        expect((globalThis as any).__useSendMessage_opts.selectedMode).toBe('ask');
        expect(mockState.sendFollowUp).not.toHaveBeenCalled();
    });

    it('keeps Sentinel in its terminal mode without offering Autopilot', async () => {
        setupStandardFetch(makeTask({ payload: { kind: 'chat', mode: 'sentinel' } }),
            makeProcess({ metadata: { workspaceId: 'ws-member', mode: 'sentinel', sessionId: 'session' } }));
        render(<Wrap><UnifiedPanelHostProvider host={{ workspaceId: 'ws-member', chatId: 'task-1' }}>
            <ChatDetail taskId="task-1" workspaceId="ws-member" /><ReviewPanel />
        </UnifiedPanelHostProvider></Wrap>);
        const sendButton = screen.getByRole('button', { name: 'Send comments to current chat' });
        await waitFor(() => expect(sendButton).not.toBeDisabled());
        await act(async () => { fireEvent.click(sendButton); });
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(mockState.sendFollowUp).toHaveBeenCalledExactlyOnceWith('Review comments prompt', 'enqueue', {
            includeComposerContext: false, throwOnError: true, waitForCompletion: false,
        });
        expect((globalThis as any).__useSendMessage_opts.selectedMode).toBe('sentinel');
    });

    it('does not elevate Ask chats with a pinned mode restriction', async () => {
        setupStandardFetch(makeTask({ payload: { kind: 'chat', mode: 'ask' } }),
            makeProcess({ metadata: { workspaceId: 'ws-member', mode: 'ask', sessionId: 'session' } }));
        render(<Wrap><UnifiedPanelHostProvider host={{ workspaceId: 'ws-member', chatId: 'task-1' }}>
            <ChatDetail taskId="task-1" workspaceId="ws-member" allowedModes={['ask']} /><ReviewPanel />
        </UnifiedPanelHostProvider></Wrap>);
        await waitFor(() => expect(screen.queryByTestId('activity-chat-loading')).toBeNull());
        expect(screen.getByRole('button', { name: 'Send comments to current chat' })).toBeDisabled();
        expect(screen.getByRole('status')).toHaveTextContent('does not support switching');
        expect(mockState.sendFollowUp).not.toHaveBeenCalled();
        expect((globalThis as any).__useSendMessage_opts.selectedMode).toBe('ask');
    });
});

describe('ChatDetail shared paged hydration', () => {
    function CacheProbe({ cacheKey = 'queue_paged' }: { cacheKey?: string }) {
        const { state } = useApp();
        const entry = state.conversationCache[cacheKey];
        return <div data-testid="paged-cache" data-paged={String(entry?.paged === true)}>{JSON.stringify(entry?.turns.map(turn => turn.turnIndex) ?? [])}</div>;
    }
    let intersect: (() => void) | undefined;
    let initialHash: string;
    beforeEach(() => {
        initialHash = window.location.hash;
        intersect = undefined;
        vi.stubGlobal('IntersectionObserver', class {
            constructor(callback: (entries: any[]) => void) { intersect = () => callback([{ isIntersecting: true }]); }
            observe() {}
            disconnect() {}
        });
    });
    afterEach(() => { window.location.hash = initialHash; vi.unstubAllGlobals(); });
    function pagedFetch(mode = 'ask') {
        const latest = Array.from({ length: 30 }, (_, i) => ({
            role: i % 2 ? 'assistant' : 'user', content: `latest-${170 + i}`, turnIndex: 170 + i, timeline: [],
        }));
        setupFetch({
            '/config/runtime': { body: { features: { chatHistoryPagingEnabled: true } } },
            '/turns/pinned': { body: { turns: [] } },
            '/turns?': { body: { turns: Array.from({ length: 30 }, (_, i) => ({
                role: i % 2 ? 'assistant' : 'user', content: `older-${140 + i}`, turnIndex: 140 + i, timeline: [],
            })), oldestTurnIndex: 140, hasMore: true, totalTurns: 200, historyRevision: 0 } },
            '/processes/': { body: { process: makeProcess({
                id: 'queue_paged', conversationTurns: latest, metadata: { mode, sessionId: 'session' },
            }), history: { oldestTurnIndex: 170, hasMore: true, totalTurns: 200, historyRevision: 0 } } },
        });
    }
    it.each([
        { mode: 'ask' }, { mode: 'autopilot' }, { mode: 'sentinel' }, { mode: 'ralph' },
        { mode: 'ask', hideHeader: true, hidePlanBanners: true }, { mode: 'ask', isPopOut: true },
    ])('opens latest and auto-pages older for shared mode $mode', async props => {
        pagedFetch(props.mode);
        render(<Wrap><ChatDetail taskId="queue_paged" workspaceId="ws-local" {...props} /></Wrap>);
        await waitFor(() => expect(screen.getByText('latest-199')).toBeTruthy());
        expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/processes/queue_paged?workspace=ws-local&turnsLimit=30'))).toBe(true);
        await waitFor(() => expect(intersect).toBeDefined());
        await act(async () => intersect?.());
        await waitFor(() => expect(screen.getByText('older-140')).toBeTruthy());
        expect(!!screen.queryByTestId('conversation-minimap')).toBe(props.mode !== 'sentinel');
    });
    it('routes group/remote/popout page and pin reads exclusively to the concrete owner', async () => {
        const owner = { workspaceId: 'ws-member', selectionId: 'remote:owner:ws-member', baseUrl: 'https://owner.example.test' };
        pagedFetch();
        render(<Wrap><WorkspaceOwnerContext.Provider value={owner}>
            <ChatDetail taskId="queue_paged" workspaceId="ws-member" isPopOut sourceSelectionId={owner.selectionId} sourceBaseUrl={owner.baseUrl} />
        </WorkspaceOwnerContext.Provider></Wrap>);
        await waitFor(() => expect(screen.getByText('latest-199')).toBeTruthy());
        await waitFor(() => expect(intersect).toBeDefined());
        await act(async () => intersect?.());
        await waitFor(() => expect(screen.getByText('older-140')).toBeTruthy());
        const historyReads = fetchMock.mock.calls.filter(([url]) => String(url).includes('/processes/'));
        expect(historyReads.length).toBeGreaterThan(2);
        expect(historyReads.every(([url]) => String(url).startsWith(owner.baseUrl))).toBe(true);
        expect(historyReads.some(([url]) => String(url).includes('beforeTurnIndex=170'))).toBe(true);
        expect(historyReads.some(([url]) => String(url).includes('/turns/pinned?workspace=ws-member'))).toBe(true);
    });
    it('keeps unresolved remote selections off local hydration', async () => {
        pagedFetch();
        render(<Wrap><ChatDetail taskId="queue_paged" workspaceId="ws-member" sourceSelectionId="remote:missing:ws-member" /></Wrap>);
        await act(async () => {});
        expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/processes/'))).toBe(false);
    });
    it('starts at the bottom, keeps older pages on reconnect and resets to latest/bottom on a changed revision', async () => {
        pagedFetch();
        vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(2000);
        vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
        render(<Wrap><ChatDetail taskId="queue_paged" workspaceId="ws-local" /><CacheProbe /></Wrap>);
        await waitFor(() => expect(screen.getByText('latest-199')).toBeTruthy());
        const sc = screen.getByTestId('activity-chat-conversation');
        expect(sc.scrollTop).toBe(2000);
        sc.scrollTop = 200;
        fireEvent.scroll(sc);
        await act(async () => intersect?.());
        await waitFor(() => expect(screen.getByText('older-140')).toBeTruthy());
        const latest = Array.from({ length: 30 }, (_, i) => ({
            role: i % 2 ? 'assistant' : 'user', content: `snapshot-${170 + i}`, turnIndex: 170 + i, timeline: [],
        }));
        const history = { oldestTurnIndex: 170, hasMore: true, totalTurns: 200, historyRevision: 0 };
        act(() => mockState.sseOptions.onConversationSnapshot(latest, history));
        expect(screen.getByText('older-140')).toBeTruthy();
        expect(screen.getByText('snapshot-199')).toBeTruthy();
        expect(JSON.parse(screen.getByTestId('paged-cache').textContent ?? '[]')).toEqual(Array.from({ length: 30 }, (_, i) => 170 + i));
        act(() => mockState.sseOptions.onConversationSnapshot(latest, { ...history, historyRevision: 1 }));
        expect(screen.queryByText('older-140')).toBeNull();
        expect(sc.scrollTop).toBe(2000);
    });
    it.each(['ask', 'sentinel'])('loads an unloaded search target in %s through the same navigation as deep links', async mode => {
        pagedFetch(mode);
        render(<Wrap><ChatDetail taskId="queue_paged" workspaceId="ws-local" targetTurnIndex={145} /></Wrap>);
        await waitFor(() => expect(screen.getByText('older-145')).toBeTruthy());
        expect(fetchMock.mock.calls.some(([url]) => String(url).includes('beforeTurnIndex=170'))).toBe(true);
    });
    it.each(['ask', 'sentinel'])('deep-links to turn 5 of 200 in %s by filling sequential pages before highlighting', async mode => {
        window.location.hash = '#repos/ws-local/chats/queue_paged?turn=5';
        setupFetch({
            '/turns/pinned': { body: { turns: [] } },
            '/turns?': (url: string) => {
                const before = Number(new URL(url, 'http://localhost').searchParams.get('beforeTurnIndex'));
                const start = Math.max(0, before - 30);
                return new Response(JSON.stringify({
                    turns: Array.from({ length: before - start }, (_, i) => ({
                        role: (start + i) % 2 ? 'assistant' : 'user', content: `deep-${start + i}`, turnIndex: start + i, timeline: [],
                    })), oldestTurnIndex: start, hasMore: start > 0, totalTurns: 200, historyRevision: 0,
                }), { headers: { 'content-type': 'application/json' } });
            },
            '/processes/': { body: { process: makeProcess({
                id: 'queue_paged', conversationTurns: Array.from({ length: 30 }, (_, i) => ({
                    role: i % 2 ? 'assistant' : 'user', content: `latest-${170 + i}`, turnIndex: 170 + i, timeline: [],
                })),
                metadata: { mode, sessionId: 'session' },
            }), history: { oldestTurnIndex: 170, hasMore: true, totalTurns: 200, historyRevision: 0 } } },
        });
        render(<Wrap><ChatDetail taskId="queue_paged" workspaceId="ws-local" /></Wrap>);
        await waitFor(() => expect(screen.getByText('deep-5')).toBeTruthy());
        const cursors = fetchMock.mock.calls.filter(([url]) => String(url).includes('beforeTurnIndex='))
            .map(([url]) => Number(new URL(String(url), 'http://localhost').searchParams.get('beforeTurnIndex')));
        expect(cursors).toEqual([170, 140, 110, 80, 50, 20]);
        await waitFor(() => expect(document.querySelector('[data-turn-index="5"]')?.classList.contains('minimap-highlight-pulse')).toBe(true));
    });
    it.each(['ask', 'sentinel'])('opens job-history turn links in %s when an older owner does not page', async mode => {
        registerCloneBaseUrls([{ workspaceId: 'ws-local', baseUrl: 'https://older-owner.example.test' }]);
        window.location.hash = '#repos/ws-local/chats/queue_full?turn=1';
        setupStandardFetch(undefined, makeProcess({
            id: 'queue_full', metadata: { mode, sessionId: 'session' },
            conversationTurns: [
                { role: 'user', content: 'Run job', turnIndex: 0, timeline: [] },
                { role: 'assistant', content: 'Job result', turnIndex: 1, timeline: [] },
            ],
        }));
        render(<Wrap><ChatDetail taskId="queue_full" workspaceId="ws-local" /></Wrap>);
        await screen.findByText('Job result');
        await waitFor(() => expect(document.querySelector('[data-turn-index="1"]')?.classList.contains('minimap-highlight-pulse')).toBe(true));
        expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/turns?'))).toBe(false);
    });
    it('paints a revisited paged chat from cache at once, then revalidates it from the server', async () => {
        pagedFetch();
        const { rerender } = render(<Wrap><ChatDetail key="a" taskId="queue_paged" workspaceId="ws-local" /><CacheProbe /></Wrap>);
        await waitFor(() => expect(screen.getByText('latest-199')).toBeTruthy());
        expect(JSON.parse(screen.getByTestId('paged-cache').textContent ?? '[]')).toHaveLength(30);
        // Switch away (unmount), then come back while the server read is pending.
        rerender(<Wrap><CacheProbe /></Wrap>);
        let release!: () => void;
        const fresh = Array.from({ length: 30 }, (_, i) => ({
            role: i % 2 ? 'assistant' : 'user', content: `fresh-${171 + i}`, turnIndex: 171 + i, timeline: [],
        }));
        setupFetch({
            '/turns/pinned': { body: { turns: [] } },
            '/processes/': (url: string) => !url.includes('turnsLimit=') ? new Response('{}', { headers: { 'content-type': 'application/json' } }) : new Promise<Response>(resolve => { release = () => resolve(new Response(JSON.stringify({
                process: makeProcess({ id: 'queue_paged', conversationTurns: fresh, metadata: { mode: 'ask', sessionId: 'session' } }),
                history: { oldestTurnIndex: 171, hasMore: true, totalTurns: 201, historyRevision: 0 },
            }), { headers: { 'content-type': 'application/json' } })); }),
        });
        rerender(<Wrap><ChatDetail key="b" taskId="queue_paged" workspaceId="ws-local" /><CacheProbe /></Wrap>);
        await waitFor(() => expect(screen.getByText('latest-199')).toBeTruthy());
        expect(screen.queryByTestId('activity-chat-loading')).toBeNull();
        await waitFor(() => expect(release).toBeDefined());
        await act(async () => release());
        await waitFor(() => expect(screen.getByText('fresh-200')).toBeTruthy());
        expect(screen.queryByText('latest-170')).toBeNull();
        expect(JSON.parse(screen.getByTestId('paged-cache').textContent ?? '[]')).toEqual(Array.from({ length: 30 }, (_, i) => 171 + i));
    });
    it('rejects a latest-page cache when the owner stops paging and loads full history', async () => {
        const baseUrl = 'https://older-owner.example.test';
        registerCloneBaseUrls([{ workspaceId: 'ws-local', baseUrl }]);
        pagedFetch();
        render(<Wrap><ChatDetail taskId="queue_paged" workspaceId="ws-local" /><CacheProbe cacheKey={`${baseUrl}|ws-local|queue_paged`} /></Wrap>);
        await waitFor(() => expect(screen.getByText('latest-199')).toBeTruthy());
        expect(screen.getByTestId('paged-cache').dataset.paged).toBe('true');
        setupStandardFetch(undefined, makeProcess({
            id: 'queue_paged', conversationTurns: Array.from({ length: 200 }, (_, i) => ({
                role: i % 2 ? 'assistant' : 'user', content: `full-${i}`, turnIndex: i, timeline: [],
            })),
        }));
        act(() => window.dispatchEvent(new Event('coc-dashboard-config-updated')));
        await waitFor(() => expect(screen.getByText('full-0')).toBeTruthy());
        expect(JSON.parse(screen.getByTestId('paged-cache').textContent ?? '[]')).toHaveLength(200);
        expect(screen.getByTestId('paged-cache').dataset.paged).toBe('false');
    });
});

describe('ChatDetail inline canvas defaults', () => {
    it.each([
        { mode: 'sentinel', remote: false }, { mode: 'ask', remote: false },
        { mode: 'sentinel', remote: true }, { mode: 'ask', remote: true },
    ])('uses hydrated $mode identity for embeds (remote=$remote)', async ({ mode, remote }) => {
        const baseUrl = 'https://canvas-owner.example.test';
        if (remote) registerCloneBaseUrls([{ workspaceId: 'ws-1', baseUrl }]);
        setupFetch({
            '/queue/': { body: { task: makeTask({ displayName: 'Sentinel', payload: { kind: 'chat', mode: 'ask' } }) } },
            '/processes/': { body: { process: makeProcess({ metadata: { mode, sessionId: 'session' }, conversationTurns: [
                { role: 'assistant', content: 'canvas://artifact', turnIndex: 0, timeline: [] },
            ] }) } },
        });
        render(<Wrap><ChatDetail taskId="queue_task-1" workspaceId="ws-1"
            {...(remote ? { sourceSelectionId: 'remote:owner:ws-1', sourceBaseUrl: baseUrl } : {})} />
        </Wrap>);
        const turn = await screen.findByText('canvas://artifact');
        expect(turn).toHaveAttribute('data-conversation-mode', mode);
        expect(JSON.parse(turn.getAttribute('data-conversation-owner')!)).toEqual([remote ? 'remote:owner:ws-1' : 'ws-1', remote ? baseUrl : null]);
        const reads = fetchMock.mock.calls.filter(([url]) => String(url).includes('/processes/'));
        expect(reads.length).toBeGreaterThan(0);
        expect(reads.every(([url]) => String(url).startsWith(remote ? baseUrl : '/api'))).toBe(true);
    });
});

describe('ChatDetail Sentinel minimap', () => {
    const turns = Array.from({ length: 12 }, (_, turnIndex) => ({
        role: turnIndex % 2 ? 'assistant' : 'user', content: `minimap-turn-${turnIndex}`, turnIndex, timeline: [],
    }));
    const history = { oldestTurnIndex: 0, hasMore: false, totalTurns: 12, historyRevision: 0 };
    let mediaListener: ReturnType<typeof vi.fn>;
    beforeEach(() => {
        mockState.realMinimap = true;
        mediaListener = vi.fn();
        vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({
            matches: false, addEventListener: mediaListener, removeEventListener: vi.fn(),
        }));
        vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
    });
    afterEach(() => vi.unstubAllGlobals());

    function minimapFetch(mode: string, paging: boolean, status = 'completed', id = 'proc-1') {
        fetchMock.mockClear();
        const process = makeProcess({ id, status, conversationTurns: turns, metadata: { mode, sessionId: 'session' } });
        setupFetch({
            '/config/runtime': { body: { features: { chatHistoryPagingEnabled: paging } } },
            '/turns/pinned': { body: { turns: [] } },
            '/queue/': { body: { task: makeTask({ status, payload: { kind: 'chat', mode: 'ask' } }) } },
            '/processes/': { body: { process, ...(paging ? { history } : {}) } },
        });
        return process;
    }
    function expectNoMinimap() {
        expect(document.querySelector('[class*="minimap-"]')).toBeNull();
        expect(screen.queryByLabelText('Conversation minimap')).toBeNull();
        expect(screen.getByTestId('activity-chat-conversation').classList.contains('overflow-y-auto')).toBe(true);
    }

    it.each([false, true])('omits all minimap DOM and effects for restored/running Sentinel with paging=%s', async paging => {
        for (const status of ['completed', 'running']) {
            mockState.getDraft.mockReturnValue({ text: '', mode: 'ask' });
            minimapFetch('sentinel', paging, status);
            const view = render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-1" /></Wrap>);
            await screen.findByText('minimap-turn-11');
            expectNoMinimap();
            expect(mediaListener).not.toHaveBeenCalled();
            expect(!!screen.queryByTestId('history-sentinel')).toBe(paging);
            fireEvent.keyDown(document, { key: 'm', code: 'KeyM', altKey: true });
            expectNoMinimap();
            view.unmount();
        }
    });

    it.each([
        { isPopOut: true }, { standalone: true }, { hideHeader: true, hidePlanBanners: true }, { variant: 'floating' as const },
    ])('omits Sentinel minimap on shared surface %j', async surface => {
        minimapFetch('sentinel', true, 'running');
        render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-1" {...surface} /></Wrap>);
        await screen.findByText('minimap-turn-11');
        expectNoMinimap();
        expect(mediaListener).not.toHaveBeenCalled();
    });

    it.each([false, true])('follows actual child mode while Sentinel origin remains pinned, paging=%s', async paging => {
        startSentinelTodoExcursion({
            owner: { ownerWorkspaceId: 'ws-1', ownerRoutingRef: null, processId: 'parent-sentinel' },
            scopeWorkspaceId: 'ws-1', chatId: 'parent-sentinel', title: 'Sentinel parent',
            href: '#repos/ws-1/chats/parent-sentinel', linkKey: 'todo-1|ref:task-1',
        });
        const process = minimapFetch('autopilot', paging, 'running');
        function Hosted({ process }: { process: any }) {
            return <Wrap><UnifiedPanelHostProvider host={{ workspaceId: 'ws-1', chatId: 'task-1' }}>
                <ProcessStateChatDetail taskId="task-1" workspaceId="ws-1" processes={[process]} />
            </UnifiedPanelHostProvider></Wrap>;
        }
        const view = render(<Hosted process={process} />);
        await screen.findByTestId('minimap-panel');
        fireEvent.click(screen.getByTestId('minimap-collapse-btn'));
        expect(screen.getByTestId('minimap-collapsed')).toBeTruthy();
        view.rerender(<Hosted process={{ ...process, metadata: { ...process.metadata, mode: 'sentinel' } }} />);
        await waitFor(expectNoMinimap);
        view.rerender(<Hosted process={process} />);
        await screen.findByTestId('minimap-panel');
        expect(screen.getByTestId('sentinel-todo-origin-bar')).toBeTruthy();
    });

    it.each([
        { workspaceId: 'group-local', sourceSelectionId: 'group-local', routingRef: 'ws-child' },
        { workspaceId: 'group-remote', sourceSelectionId: 'remote:server:group-remote', routingRef: 'remote:server:ws-child', baseUrl: 'https://owner.example.test' },
        { workspaceId: undefined, sourceSelectionId: undefined, routingRef: 'ws-child' },
    ])('publishes the concrete browser owner for groups and popouts: $routingRef', async scope => {
        setupStandardFetch(makeTask(), makeProcess({ metadata: { mode: 'ask', workspaceId: 'ws-child', sessionId: 'session' } }));
        const owner = scope.workspaceId ? {
            workspaceId: scope.workspaceId, selectionId: scope.sourceSelectionId!, baseUrl: scope.baseUrl,
        } : null;
        const chat = <ChatDetail taskId="task-1" workspaceId={scope.workspaceId} isPopOut={!scope.workspaceId}
            sourceSelectionId={scope.sourceSelectionId} sourceBaseUrl={scope.baseUrl} />;
        const view = render(<Wrap><WorkspaceOwnerContext.Provider value={owner}>
            {scope.workspaceId
                ? <UnifiedPanelHostProvider host={{ workspaceId: 'group-panel', chatId: 'task-1' }}>{chat}</UnifiedPanelHostProvider>
                : chat}
        </WorkspaceOwnerContext.Provider></Wrap>);
        await waitFor(() => expect(getBrowserControlScope()).toEqual({
            routingRef: scope.routingRef, ...(scope.workspaceId ? { panelScope: 'group-panel' } : {}),
        }));
        view.unmount();
        expect(getBrowserControlScope()).toBeUndefined();
    });

    it('does not let an unrelated embedded chat publish browser ownership', async () => {
        setupStandardFetch(makeTask(), makeProcess({ metadata: { mode: 'ask', workspaceId: 'ws-child', sessionId: 'session' } }));
        render(<Wrap><ChatDetail taskId="task-1" workspaceId="group-local" /></Wrap>);
        await screen.findByTestId('activity-chat-send-btn');
        expect(getBrowserControlScope()).toBeUndefined();
    });

    it.each([false, true])('resolves actual owner mode despite colliding local processes, paging=%s', async paging => {
        for (const owner of [
            { workspaceId: 'group-local', selectionId: 'group-local' },
            { workspaceId: 'group-remote', selectionId: 'remote:server:group-remote', baseUrl: 'https://owner.example.test' },
        ]) {
            for (const mode of ['sentinel', 'ask']) {
                minimapFetch(mode, paging, 'running');
                const view = render(<Wrap><WorkspaceOwnerContext.Provider value={owner}>
                    <ProcessStateChatDetail taskId="task-1" workspaceId={owner.workspaceId} isPopOut
                        sourceSelectionId={owner.selectionId} sourceBaseUrl={owner.baseUrl}
                        processes={[makeProcess({ metadata: { mode: mode === 'sentinel' ? 'ask' : 'sentinel' } })]} />
                </WorkspaceOwnerContext.Provider></Wrap>);
                await screen.findByText('minimap-turn-11');
                if (mode === 'sentinel') expectNoMinimap();
                else await screen.findByTestId('minimap-panel');
                const reads = fetchMock.mock.calls.filter(([url]) => String(url).includes('/processes/'));
                expect(reads.length).toBeGreaterThan(0);
                expect(reads.every(([url]) => String(url).startsWith(owner.baseUrl ?? '/api/'))).toBe(true);
                view.unmount();
            }
        }
    });

    it.each([
        { paging: false, scoped: true }, { paging: true, scoped: true },
        { paging: false, scoped: false }, { paging: true, scoped: false },
    ])('tracks owner mode changes without sibling notifications, paging=$paging scoped=$scoped', async ({ paging, scoped }) => {
        const owner = { workspaceId: 'group-remote', selectionId: 'remote:server:group-remote', baseUrl: 'https://owner.example.test' };
        const process = minimapFetch('ask', paging, 'running');
        render(<Wrap><WorkspaceOwnerContext.Provider value={scoped ? owner : null}>
            <ChatDetail taskId="task-1" workspaceId={owner.workspaceId} sourceSelectionId={owner.selectionId} sourceBaseUrl={owner.baseUrl} />
        </WorkspaceOwnerContext.Provider></Wrap>);
        await screen.findByTestId('minimap-panel');
        const notify = (baseUrl: string) => window.dispatchEvent(new CustomEvent('coc-remote-ws-message', {
            detail: { baseUrl, message: { type: 'process-updated', process: { id: process.id, workspaceId: owner.workspaceId } } },
        }));
        process.metadata.mode = 'sentinel';
        const previousReads = fetchMock.mock.calls.length;
        await act(async () => { notify('https://sibling.example.test'); });
        expect(fetchMock.mock.calls).toHaveLength(previousReads);
        expect(screen.getByTestId('minimap-panel')).toBeTruthy();
        await act(async () => { notify(owner.baseUrl); });
        await waitFor(expectNoMinimap);
        process.metadata.mode = 'ask';
        await act(async () => { notify(owner.baseUrl); });
        await screen.findByTestId('minimap-panel');
    });

    it('prefers the displayed persisted mode over a Sentinel queue payload and draft', async () => {
        mockState.getDraft.mockReturnValue({ text: '', mode: 'sentinel' });
        setupStandardFetch(makeTask({ payload: { kind: 'chat', mode: 'sentinel' } }),
            makeProcess({ metadata: { mode: 'ask', sessionId: 'session' }, conversationTurns: turns }));
        render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-1" /></Wrap>);
        await screen.findByTestId('minimap-panel');
    });

    it.each(['sentinel', 'ask'])('uses remote %s mode without an owner provider', async mode => {
        registerCloneBaseUrls([{ workspaceId: 'ws-remote', baseUrl: 'https://owner.example.test' }]);
        minimapFetch(mode, true);
        render(<Wrap><ProcessStateChatDetail taskId="task-1" workspaceId="ws-remote"
            processes={[makeProcess({ metadata: { mode: mode === 'sentinel' ? 'ask' : 'sentinel' } })]} /></Wrap>);
        await screen.findByText('minimap-turn-11');
        if (mode === 'sentinel') expectNoMinimap();
        else await screen.findByTestId('minimap-panel');
    });
});

describe('ChatDetail Sentinel composer PR banner', () => {
    beforeEach(() => {
        mockState.prItems = [{ key: 'gh_owner_repo:916', repoId: 'ws-1', number: 916, state: 'ready', originId: 'gh_owner_repo', prId: '916',
            pr: { number: 916, title: 'Attached PR', status: 'open', sourceBranch: 'pr/fix', targetBranch: 'main', url: 'https://github.com/owner/repo/pull/916' } }];
    });

    it.each([['completed', false], ['running', false], ['completed', true], ['running', true]] as const)(
        'suppresses the shared banner for a restored %s Sentinel chat (standalone=%s)', async (status, standalone) => {
        mockState.getDraft.mockReturnValue({ text: '', mode: 'ask' });
        setupStandardFetch(makeTask({ status, payload: { kind: 'chat', mode: 'ask' } }),
            makeProcess({ status, metadata: { mode: 'sentinel', sessionId: 'sess-default' } }));
        render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-1" standalone={standalone} /></Wrap>);
        await waitFor(() => expect(screen.getByTestId('activity-chat-send-btn')).toBeTruthy());
        expect(screen.queryByTestId('composer-pr-chips')).toBeNull();
    });

    it('uses the actual child mode through live transitions while Sentinel origin stays pinned', async () => {
        startSentinelTodoExcursion({
            owner: { ownerWorkspaceId: 'ws-1', ownerRoutingRef: null, processId: 'parent-sentinel' },
            scopeWorkspaceId: 'ws-1', chatId: 'parent-sentinel', title: 'Sentinel parent',
            href: '#repos/ws-1/chats/parent-sentinel', linkKey: 'todo-1|ref:task-1',
        });
        const process = makeProcess({ metadata: { mode: 'autopilot', sessionId: 'sess-default' } });
        setupStandardFetch(makeTask(), process);
        const props = { taskId: 'task-1', workspaceId: 'ws-1' };
        function Hosted({ process }: { process: any }) {
            return <Wrap><UnifiedPanelHostProvider host={{ workspaceId: 'ws-1', chatId: 'task-1' }}>
                <ProcessStateChatDetail {...props} processes={[process]} />
            </UnifiedPanelHostProvider></Wrap>;
        }
        const view = render(<Hosted process={process} />);
        await screen.findByTestId('composer-pr-chips');
        const sentinel = { ...process, metadata: { ...process.metadata, mode: 'sentinel' } };
        view.rerender(<Hosted process={sentinel} />);
        await waitFor(() => expect(screen.queryByTestId('composer-pr-chips')).toBeNull());
        view.rerender(<Hosted process={process} />);
        await screen.findByTestId('composer-pr-chips');
        expect(screen.getByTestId('sentinel-todo-origin-bar')).toBeTruthy();
    });

    it('uses remote conversation mode despite a colliding local Sentinel process', async () => {
        registerCloneBaseUrls([{ workspaceId: 'ws-remote', baseUrl: 'https://clone.example.test' }]);
        setupStandardFetch(makeTask(), makeProcess({ metadata: { mode: 'ask', sessionId: 'sess-default' } }));
        const owner = { workspaceId: 'ws-remote', selectionId: 'remote:server-a:ws-remote', baseUrl: 'https://clone.example.test' };
        render(<Wrap><WorkspaceOwnerContext.Provider value={owner}>
            <ProcessStateChatDetail taskId="task-1" workspaceId="ws-remote"
                processes={[makeProcess({ metadata: { mode: 'sentinel' } })]} />
        </WorkspaceOwnerContext.Provider></Wrap>);
        await screen.findByTestId('composer-pr-chips');
    });
});

describe('ChatDetail Sentinel implementation banners', () => {
    const cases = [
        { name: 'direct goal launch', metadata: { goalFilePath: '/repo/goal.md' }, ralph: true },
        { name: 'grilling launch', metadata: { goalFilePath: '/repo/goal.md', ralphGoal: { path: '/repo/goal.md' }, ralph: { phase: 'grilling' } }, ralph: true },
        { name: 'plan file implementation', metadata: { planFilePath: '/repo/work.plan.md' }, ralph: false },
        { name: 'plan canvas implementation', metadata: { planFilePath: 'Implementation plan', planCanvasId: 'canvas-plan' }, ralph: false },
    ];

    function expectBanners(testCase: typeof cases[number], visible: boolean) {
        expect(!!screen.queryByTestId('ralph-start-banner')).toBe(visible && testCase.ralph);
        expect(!!screen.queryByTestId('implementation-banner')).toBe(visible && !testCase.ralph);
    }

    it.each(cases)('hides $name on reload when persisted mode overrides an Ask payload and draft', async testCase => {
        mockState.getDraft.mockReturnValue({ text: '', mode: 'ask' });
        const process = makeProcess({
            id: 'queue_task-1',
            payload: { kind: 'chat', mode: 'ask' },
            metadata: { ...testCase.metadata, mode: 'sentinel', sessionId: 'sess-default' },
        });
        setupStandardFetch(undefined, process);
        const view = render(<Wrap><ChatDetail taskId="queue_task-1" workspaceId="ws-sentinel" /></Wrap>);
        await waitFor(() => expect(screen.getByTestId('activity-chat-send-btn')).toBeTruthy());
        expectBanners(testCase, false);
        view.unmount();

        render(<Wrap><ChatDetail taskId="queue_task-1" workspaceId="ws-sentinel" /></Wrap>);
        await waitFor(() => expect(screen.getByTestId('activity-chat-send-btn')).toBeTruthy());
        expectBanners(testCase, false);
        expect(process.metadata).toMatchObject(testCase.metadata);
    });

    it.each(cases)('updates $name across live mode transitions without losing metadata', async testCase => {
        const task = makeTask({
            payload: { kind: 'chat', mode: 'ask' },
            metadata: testCase.metadata,
        });
        const process = makeProcess({ metadata: { mode: 'ask', sessionId: 'sess-default' } });
        setupStandardFetch(task, process);
        const view = render(<Wrap><ProcessStateChatDetail taskId="task-1" workspaceId="ws-a" processes={[process]} /></Wrap>);
        await waitFor(() => expectBanners(testCase, true));

        const sentinel = { ...process, metadata: { ...process.metadata, mode: 'sentinel' } };
        view.rerender(<Wrap><ProcessStateChatDetail taskId="task-1" workspaceId="ws-a" processes={[
            sentinel,
            makeProcess({ id: 'other-workspace-process', metadata: { mode: 'ask' } }),
        ]} /></Wrap>);
        await waitFor(() => expectBanners(testCase, false));

        view.rerender(<Wrap><ProcessStateChatDetail taskId="task-1" workspaceId="ws-a" processes={[
            process,
            makeProcess({ id: 'other-workspace-process', metadata: { mode: 'sentinel' } }),
        ]} /></Wrap>);
        await waitFor(() => expectBanners(testCase, true));
        if (testCase.ralph) {
            expect(screen.getByTestId('ralph-start-banner').getAttribute('data-goal-path')).toBe('/repo/goal.md');
        } else {
            expect(screen.getByTestId('implementation-banner').getAttribute('data-plan-path')).toBe(testCase.metadata.planFilePath);
        }
    });

    it.each(['ask', 'autopilot', 'ralph'])('preserves Ralph launch in %s mode', async mode => {
        const metadata = { mode, goalFilePath: '/repo/goal.md' };
        setupStandardFetch(makeTask({ payload: { kind: 'chat', mode }, metadata }), makeProcess({ metadata }));
        render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-b" /></Wrap>);
        await waitFor(() => expect(screen.getByTestId('ralph-start-banner')).toBeTruthy());
    });

    it.each([
        { name: 'unmanaged grilling keeps the legacy Start banner', extra: {}, visible: true },
        { name: 'managed grilling hides Start until readiness is validated', extra: { ralphGoal: null }, visible: false },
        { name: 'managed grilling shows Start once readiness is validated', extra: { ralphGoal: { path: '/repo/goal.md', revision: 'r1' } }, visible: true },
    ])('$name', async ({ extra, visible }) => {
        const metadata = { mode: 'ask', goalFilePath: '/repo/goal.md', ralph: { phase: 'grilling' }, ...extra };
        setupStandardFetch(makeTask({ payload: { kind: 'chat', mode: 'ask' }, metadata }), makeProcess({ metadata }));
        render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-b" /></Wrap>);
        await waitFor(() => expect(screen.getByTestId('activity-chat-send-btn')).toBeTruthy());
        await waitFor(() => expect(!!screen.queryByTestId('ralph-start-banner')).toBe(visible));
    });

    it('still suppresses both banners in embedded Ask conversations', async () => {
        const metadata = { mode: 'ask', goalFilePath: '/repo/goal.md', planFilePath: '/repo/work.plan.md' };
        setupStandardFetch(makeTask({ payload: { kind: 'chat', mode: 'ask' }, metadata }), makeProcess({ metadata }));
        render(<Wrap><ChatDetail taskId="task-1" hidePlanBanners /></Wrap>);
        await waitFor(() => expect(screen.getByTestId('activity-chat-send-btn')).toBeTruthy());
        expect(screen.queryByTestId('ralph-start-banner')).toBeNull();
        expect(screen.queryByTestId('implementation-banner')).toBeNull();
    });
});

describe('ChatDetail owner WebSocket refresh batching', () => {
    const processId = 'queue_refresh';
    const workspaceId = 'ws-fixture';
    function ownerFixture(baseUrl?: string, mode = 'ask') {
        const owner = { workspaceId, selectionId: baseUrl ? 'remote:fixture:ws-fixture' : workspaceId, baseUrl };
        const detailUrl = `${baseUrl ?? ''}/api/processes/${processId}?workspace=${workspaceId}&turnsLimit=30`;
        const data = (content: string) => ({
            process: makeProcess({
                id: processId, workspaceId, metadata: { mode, sessionId: 'fixture-session' },
                conversationTurns: [{ role: 'assistant', content, turnIndex: 0, timeline: [] }],
            }),
            history: { oldestTurnIndex: 0, hasMore: false, totalTurns: 1, historyRevision: 0 },
        });
        setupFetch({
            '/config/runtime': { body: { features: { chatHistoryPagingEnabled: true } } },
            '/turns/pinned': { body: { turns: [] } },
            '/processes/': { body: data('initial history') },
        });
        const notify = (type = 'process-updated', id = processId, workspace = workspaceId, endpoint = baseUrl) => {
            const message = { type, process: { id, workspaceId: workspace } };
            window.dispatchEvent(new CustomEvent(endpoint ? 'coc-remote-ws-message' : 'coc-local-ws-message', {
                detail: endpoint ? { baseUrl: endpoint, message } : message,
            }));
        };
        const reads = () => fetchMock.mock.calls.filter(([url]) => url === detailUrl).length;
        const tree = (selection = owner) => <Wrap><WorkspaceOwnerContext.Provider value={selection}>
            <ChatDetail taskId={processId} workspaceId={workspaceId} />
        </WorkspaceOwnerContext.Provider></Wrap>;
        return { owner, data, notify, reads, tree, detailUrl };
    }

    it.each([
        { mode: 'ask' }, { mode: 'sentinel' },
        { mode: 'ask', baseUrl: 'https://owner.example.test' },
        { mode: 'sentinel', baseUrl: 'https://owner.example.test' },
    ])('coalesces same-tick updates and retains later refreshes for $mode at $baseUrl', async ({ mode, baseUrl }) => {
        const fixture = ownerFixture(baseUrl, mode);
        render(fixture.tree());
        await screen.findByText('initial history');
        const initialReads = fixture.reads();
        setupFetch({
            '/turns/pinned': { body: { turns: [] } },
            '/processes/': { body: fixture.data('refreshed history') },
        });
        await act(async () => {
            fixture.notify('process-added');
            fixture.notify();
            fixture.notify();
            expect(fixture.reads()).toBe(initialReads);
        });
        expect(fixture.reads()).toBe(initialReads + 1);
        expect(screen.getByText('refreshed history')).toBeTruthy();
        await act(async () => fixture.notify());
        expect(fixture.reads()).toBe(initialReads + 2);
    });

    it('ignores other owners, workspaces, processes and event types without scheduling reads', async () => {
        const fixture = ownerFixture('https://owner.example.test');
        render(fixture.tree());
        await screen.findByText('initial history');
        const initialReads = fixture.reads();
        await act(async () => {
            fixture.notify('process-updated', processId, workspaceId, 'https://other.example.test');
            fixture.notify('process-updated', processId, workspaceId, '');
            fixture.notify('process-updated', 'queue_other');
            fixture.notify('process-updated', processId, 'ws-other');
            fixture.notify('process-removed');
        });
        expect(fixture.reads()).toBe(initialReads);
    });

    it('preserves newer-event supersession while a prior refresh is pending', async () => {
        const fixture = ownerFixture();
        render(fixture.tree());
        await screen.findByText('initial history');
        const initialReads = fixture.reads();
        let resolveOld!: (response: Response) => void;
        let resolveNew!: (response: Response) => void;
        fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { resolveOld = resolve; }));
        await act(async () => fixture.notify());
        fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { resolveNew = resolve; }));
        await act(async () => { fixture.notify(); fixture.notify(); });
        expect(fixture.reads()).toBe(initialReads + 2);
        const response = (content: string) => new Response(JSON.stringify(fixture.data(content)), {
            headers: { 'content-type': 'application/json' },
        });
        await act(async () => resolveNew(response('newest history')));
        await act(async () => resolveOld(response('obsolete history')));
        expect(screen.getByText('newest history')).toBeTruthy();
        expect(screen.queryByText('obsolete history')).toBeNull();
    });

    it('allows another refresh after a batched request fails', async () => {
        const fixture = ownerFixture();
        render(fixture.tree());
        await screen.findByText('initial history');
        const initialReads = fixture.reads();
        fetchMock.mockImplementationOnce(() => Promise.reject(new Error('fixture network failure')));
        await act(async () => { fixture.notify(); fixture.notify(); });
        expect(fixture.reads()).toBe(initialReads + 1);
        expect(screen.getByText('CoC API request failed before receiving a response')).toBeTruthy();
        await act(async () => fixture.notify());
        expect(fixture.reads()).toBe(initialReads + 2);
        expect(screen.queryByText('CoC API request failed before receiving a response')).toBeNull();
        expect(screen.queryByTestId('retry-btn')).toBeNull();
    });

    it.each([undefined, 'https://owner.example.test'])('does not report same-owner revision cancellation as failure at %s', async baseUrl => {
        const fixture = ownerFixture(baseUrl, 'sentinel');
        render(fixture.tree());
        await screen.findByText('initial history');
        let signal!: AbortSignal;
        fetchMock.mockImplementationOnce((_url, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
            signal = init.signal!;
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }));
        await act(async () => fixture.notify());
        expect(signal.aborted).toBe(false);
        await act(async () => {
            mockState.sseOptions.onConversationSnapshot(
                [{ role: 'assistant', content: 'revision snapshot', turnIndex: 0, timeline: [] }],
                { oldestTurnIndex: 0, hasMore: false, totalTurns: 1, historyRevision: 1 },
            );
        });
        expect(signal.aborted).toBe(true);
        expect(screen.getByText('revision snapshot')).toBeTruthy();
        expect(screen.queryByText('CoC API request was aborted')).toBeNull();
        expect(screen.queryByTestId('retry-btn')).toBeNull();
        expect(mockState.sendFollowUp).not.toHaveBeenCalled();

        fetchMock.mockImplementationOnce(() => Promise.reject(new Error('real failure')));
        await act(async () => fixture.notify());
        expect(screen.getByText('CoC API request failed before receiving a response')).toBeTruthy();
        expect(screen.getByRole('button', { name: 'Refresh chat' })).toBeTruthy();
    });

    it('retries the owner read without resending a remembered failed message or clearing its error', async () => {
        const fixture = ownerFixture('https://owner.example.test', 'sentinel');
        render(fixture.tree());
        await screen.findByText('initial history');
        const options = (globalThis as any).__useSendMessage_opts;
        act(() => {
            options.setError('Message submission failed');
            options.lastFailedMessageRef.current = 'Failed message';
        });
        expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
        fetchMock.mockImplementationOnce(() => Promise.reject(new Error('read failure')));
        await act(async () => fixture.notify());
        const beforeRetry = fixture.reads();
        let resolveRead!: (response: Response) => void;
        fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { resolveRead = resolve; }));
        act(() => {
            fireEvent.click(screen.getByRole('button', { name: 'Refresh chat' }));
            fireEvent.click(screen.getByTestId('retry-btn'));
        });
        expect(fixture.reads()).toBe(beforeRetry + 1);
        expect(screen.getByTestId('retry-btn')).toBeDisabled();
        expect(mockState.sendFollowUp).not.toHaveBeenCalled();
        expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
        await act(async () => resolveRead(new Response(JSON.stringify(fixture.data('recovered history')), {
            headers: { 'content-type': 'application/json' },
        })));
        expect(screen.getByText('recovered history')).toBeTruthy();
        expect(screen.queryByText('CoC API request failed before receiving a response')).toBeNull();
        expect(screen.getByText('Message submission failed')).toBeTruthy();
        act(() => {
            fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
            fireEvent.click(screen.getByTestId('retry-btn'));
        });
        expect(mockState.sendFollowUp).toHaveBeenCalledExactlyOnceWith('Failed message', 'enqueue', expect.any(Object));
    });

    it('reloads a failed initial read without submitting any message', async () => {
        const fixture = ownerFixture();
        setupFetch({
            '/turns/pinned': { body: { turns: [] } },
            '/processes/': { status: 500, body: { error: 'History unavailable' } },
        });
        render(fixture.tree());
        await screen.findByRole('button', { name: 'Reload chat' });
        const reads = fixture.reads();
        const attachmentClears = mockState.clearAttachments.mock.calls.length;
        const options = (globalThis as any).__useSendMessage_opts;
        act(() => options.setFollowUpInput('Unsent draft'));
        setupFetch({
            '/turns/pinned': { body: { turns: [] } },
            '/processes/': { body: fixture.data('loaded history') },
        });
        await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Reload chat' })));
        expect(screen.getByText('loaded history')).toBeTruthy();
        expect(fixture.reads()).toBe(reads + 1);
        expect(mockState.clearAttachments).toHaveBeenCalledTimes(attachmentClears);
        expect((globalThis as any).__useSendMessage_opts.followUpInputRef.current).toBe('Unsent draft');
        expect(screen.queryByTestId('retry-btn')).toBeNull();
        expect(mockState.sendFollowUp).not.toHaveBeenCalled();
        expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
    });

    it('does not offer message retry for an unrelated error after a failed submission', async () => {
        const fixture = ownerFixture();
        render(fixture.tree());
        await screen.findByText('initial history');
        const options = (globalThis as any).__useSendMessage_opts;
        act(() => {
            options.setError('Send failed');
            options.lastFailedMessageRef.current = 'Failed message';
        });
        expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
        act(() => options.setSessionExpired(true));
        expect(screen.queryByTestId('retry-btn')).toBeNull();
        expect(options.lastFailedMessageRef.current).toBe('Failed message');
        act(() => options.setSessionExpired(false));
        expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
        act(() => options.setError('Target verification failed'));
        expect(screen.getByText('Target verification failed')).toBeTruthy();
        expect(screen.queryByTestId('retry-btn')).toBeNull();
        expect(mockState.sendFollowUp).not.toHaveBeenCalled();
    });

    it('retains a real refresh failure until that read succeeds', async () => {
        const fixture = ownerFixture();
        render(fixture.tree());
        await screen.findByText('initial history');
        const refresh = (globalThis as any).__useSendMessage_opts.refreshConversation;
        fetchMock.mockImplementationOnce(() => Promise.reject(new Error('unavailable')));
        await act(async () => refresh(processId));
        expect(screen.getByRole('button', { name: 'Refresh chat' })).toBeTruthy();
        fetchMock.mockImplementationOnce(() => new Response(JSON.stringify({ error: 'Still unavailable' }), {
            status: 503, headers: { 'content-type': 'application/json' },
        }));
        await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Refresh chat' })));
        expect(screen.getByText('Still unavailable')).toBeTruthy();
        await act(async () => fixture.notify());
        expect(screen.queryByTestId('retry-btn')).toBeNull();
    });

    it('ignores a late failure after a newer read succeeds', async () => {
        const fixture = ownerFixture();
        render(fixture.tree());
        await screen.findByText('initial history');
        let rejectRead!: (error: Error) => void;
        fetchMock.mockImplementationOnce(() => new Promise<Response>((_resolve, reject) => { rejectRead = reject; }));
        await act(async () => fixture.notify());
        await act(async () => fixture.notify());
        await act(async () => rejectRead(new Error('old request failed')));
        expect(screen.queryByText('CoC API request failed before receiving a response')).toBeNull();
        expect(screen.queryByTestId('retry-btn')).toBeNull();
    });

    it.each(['direct refresh', 'WebSocket notification'] as const)('does not let an older refresh overwrite a newer %s', async source => {
        const fixture = ownerFixture();
        render(fixture.tree());
        await screen.findByText('initial history');
        const refresh = (globalThis as any).__useSendMessage_opts.refreshConversation;
        let resolveOld!: (response: Response) => void;
        fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { resolveOld = resolve; }));
        let older!: Promise<void>;
        act(() => { older = refresh(processId); });
        setupFetch({
            '/turns/pinned': { body: { turns: [] } },
            '/processes/': { body: fixture.data('newest history') },
        });
        await act(async () => {
            if (source === 'direct refresh') await refresh(processId);
            else fixture.notify();
        });
        const stale = fixture.data('obsolete history');
        stale.history.historyRevision = 1;
        await act(async () => {
            resolveOld(new Response(JSON.stringify(stale), { headers: { 'content-type': 'application/json' } }));
            await older;
        });
        expect(screen.getByText('newest history')).toBeTruthy();
        expect(screen.queryByText('obsolete history')).toBeNull();
        expect(screen.queryByTestId('retry-btn')).toBeNull();
    });

    it('hydrates from a newer owner notification when the initial read becomes obsolete', async () => {
        const fixture = ownerFixture();
        let resolveInitial!: (response: Response) => void;
        let reads = 0;
        setupFetch({
            '/turns/pinned': { body: { turns: [] } },
            '/processes/': () => {
                if (++reads === 1) return new Promise<Response>(resolve => { resolveInitial = resolve; });
                return new Response(JSON.stringify(fixture.data('newest history')), {
                    headers: { 'content-type': 'application/json' },
                });
            },
        });
        await act(async () => { render(fixture.tree()); });
        await act(async () => fixture.notify());
        await act(async () => resolveInitial(new Response(JSON.stringify(fixture.data('obsolete initial history')), {
            headers: { 'content-type': 'application/json' },
        })));
        expect(screen.getByText('newest history')).toBeTruthy();
        expect(screen.queryByText('obsolete initial history')).toBeNull();
        expect((globalThis as any).__useSendMessage_opts.inputDisabled).toBe(false);
        expect(screen.queryByTestId('retry-btn')).toBeNull();
    });

    it('does not let an obsolete transport that ignores abort block read recovery', async () => {
        const fixture = ownerFixture();
        render(fixture.tree());
        await screen.findByText('initial history');
        let resolveOld!: (response: Response) => void;
        fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { resolveOld = resolve; }));
        await act(async () => fixture.notify());
        await act(async () => mockState.sseOptions.onConversationSnapshot(
            [{ role: 'assistant', content: 'revision snapshot', turnIndex: 0, timeline: [] }],
            { oldestTurnIndex: 0, hasMore: false, totalTurns: 1, historyRevision: 1 },
        ));
        fetchMock.mockImplementationOnce(() => Promise.reject(new Error('current failure')));
        await act(async () => fixture.notify());
        expect(screen.getByRole('button', { name: 'Refresh chat' })).not.toBeDisabled();
        const recovered = fixture.data('recovered history');
        recovered.history.historyRevision = 1;
        setupFetch({
            '/turns/pinned': { body: { turns: [] } },
            '/processes/': { body: recovered },
        });
        await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Refresh chat' })));
        await act(async () => resolveOld(new Response(JSON.stringify(fixture.data('obsolete history')), {
            headers: { 'content-type': 'application/json' },
        })));
        expect(screen.getByText('recovered history')).toBeTruthy();
        expect(screen.queryByText('obsolete history')).toBeNull();
        expect(screen.queryByTestId('retry-btn')).toBeNull();
        expect(mockState.sendFollowUp).not.toHaveBeenCalled();
    });

    it.each(['resolve', 'reject'] as const)('discards pending old-owner reads that %s after replacement', async outcome => {
        const fixture = ownerFixture();
        const view = render(fixture.tree());
        await screen.findByText('initial history');
        let resolveRead!: (response: Response) => void;
        let rejectRead!: (error: Error) => void;
        fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve, reject) => {
            resolveRead = resolve;
            rejectRead = reject;
        }));
        await act(async () => fixture.notify());
        setupFetch({
            '/turns/pinned': { body: { turns: [] } },
            '/processes/': { body: fixture.data('new owner history') },
        });
        view.rerender(fixture.tree({ ...fixture.owner, selectionId: 'replacement-owner' }));
        await screen.findByText('new owner history');
        await act(async () => {
            if (outcome === 'reject') rejectRead(new Error('old owner failure'));
            else resolveRead(new Response(JSON.stringify(fixture.data('old owner history')), {
                headers: { 'content-type': 'application/json' },
            }));
        });
        expect(screen.getByText('new owner history')).toBeTruthy();
        expect(screen.queryByText('old owner history')).toBeNull();
        expect(screen.queryByText('CoC API request failed before receiving a response')).toBeNull();
        expect(screen.queryByTestId('retry-btn')).toBeNull();
    });

    it.each(['unmount', 'owner-change'])('discards scheduled work on %s', async action => {
        const fixture = ownerFixture();
        const view = render(fixture.tree());
        await screen.findByText('initial history');
        const scheduled: VoidFunction[] = [];
        // Hold only the refresh that notify() schedules. Every other caller
        // must still run: Node's bundled undici reads Response bodies through
        // globalThis.queueMicrotask (Node 24.22.3+), and parking those
        // callbacks makes it pull forever until the worker runs out of heap.
        const realQueueMicrotask = globalThis.queueMicrotask.bind(globalThis);
        let capturing = false;
        vi.spyOn(globalThis, 'queueMicrotask').mockImplementation(callback => {
            if (capturing) scheduled.push(callback);
            else realQueueMicrotask(callback);
        });
        const notifyAndCapture = () => {
            capturing = true;
            try { fixture.notify(); } finally { capturing = false; }
        };
        act(() => notifyAndCapture());
        expect(scheduled).toHaveLength(1);
        if (action === 'unmount') view.unmount();
        else view.rerender(fixture.tree({ ...fixture.owner, selectionId: 'replacement-owner' }));
        const readsAfterCleanup = fixture.reads();
        await act(async () => scheduled.forEach(callback => callback()));
        expect(fixture.reads()).toBe(readsAfterCleanup);
        if (action === 'owner-change') {
            act(() => notifyAndCapture());
            expect(scheduled).toHaveLength(2);
            await act(async () => scheduled.at(-1)!());
            expect(fixture.reads()).toBe(readsAfterCleanup + 1);
        }
    });
});

describe('ChatDetail', () => {
    it('keeps persisted metadata authoritative over the queue provider when the binding is absent', async () => {
        setupStandardFetch(
            makeTask({ provider: 'codex' }),
            makeProcess({ metadata: { provider: 'copilot', mode: 'autopilot', sessionId: 'saved-session' } }),
        );
        render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);

        await waitFor(() => expect(screen.getByTestId('agent-selector-chip-btn').textContent).toContain('Copilot'));
    });

    it.each(['completed', 'running'])('shows the active provider for a %s chat with original provider metadata', async status => {
        const process = makeProcess({
            status,
            metadata: { provider: 'codex', mode: 'autopilot', sessionId: 'current-session' },
            activeProviderSession: {
                provider: 'copilot', sessionId: 'current-session', segmentId: 'current', firstTurnIndex: 2,
            },
        });
        setupStandardFetch(makeTask({ status, provider: 'codex' }), process);
        render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-1" /></Wrap>);

        await waitFor(() => expect(screen.getByTestId('agent-selector-chip-btn').textContent).toContain('Copilot'));
        expect(mockState.modelLookups.mock.calls.slice(-2)).toEqual([
            ['copilot', undefined],
            ['copilot', undefined],
        ]);
        expect((globalThis as any).__useSendMessage_opts.activeProvider).toBe('copilot');
        expect(process.metadata.provider).toBe('codex');
    });

    it('keeps remote bot presentation on its exact owner despite colliding local process IDs', async () => {
        const baseUrl = 'https://clone.example.test';
        registerCloneBaseUrls([{ workspaceId: 'ws-remote', baseUrl }]);
        const botControl = { state: 'active', source: 'teams', controllerLabel: 'Teams bridge' };
        setupStandardFetch(makeTask(), makeProcess({ botControl }));
        render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-remote" /></Wrap>);
        await waitFor(() => expect(screen.getByRole('img', { name: 'Bot-managed \u00b7 Teams' })).toBeTruthy());
        const message = { type: 'process-updated', process: { id: 'proc-1', workspaceId: 'ws-remote' } };
        act(() => window.dispatchEvent(new CustomEvent('coc-local-ws-message', { detail: message })));
        act(() => window.dispatchEvent(new CustomEvent('coc-remote-ws-message', {
            detail: { baseUrl: 'https://other.example.test', message },
        })));
        expect(screen.getByTestId('bot-management-badge')).toBeTruthy();
        act(() => window.dispatchEvent(new CustomEvent('coc-remote-ws-message', { detail: { baseUrl, message } })));
        expect(screen.queryByTestId('bot-management-badge')).toBeNull();
        expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith(`${baseUrl}/api/processes/`))).toBe(true);
    });

    it('loads a group member through its scoped server and isolates draft/cache identity from equal process ids', async () => {
        const dispatchEvent = vi.spyOn(window, 'dispatchEvent');
        const owner = {
            workspaceId: 'ws-member',
            selectionId: 'remote:server-a:ws-member',
            baseUrl: 'https://owner.example.test',
        };
        registerCloneBaseUrls([{ workspaceId: 'ws-member', serverId: 'server-b', baseUrl: 'https://other.example.test' }]);
        setupStandardFetch(undefined, makeProcess({ id: 'queue_chat', endTime: '2026-01-01T00:00:00Z', metadata: { workspaceId: 'ws-member', mode: 'ask' } }));
        const view = render(<Wrap><WorkspaceOwnerContext.Provider value={owner}>
            <ChatDetail taskId="queue_chat" workspaceId="ws-member" sourceSelectionId={owner.selectionId} />
        </WorkspaceOwnerContext.Provider></Wrap>);
        await waitFor(() => expect(screen.queryByTestId('activity-chat-loading')).toBeNull());
        await waitFor(() => expect(fetchMock.mock.calls.some(([url]) =>
            String(url) === 'https://owner.example.test/api/processes/queue_chat?workspace=ws-member')).toBe(true));
        await waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) =>
            String(url) === 'https://owner.example.test/api/workspaces/ws-member/seen-state'
            && init?.method === 'PATCH')).toBe(true));
        const seenWrite = fetchMock.mock.calls.find(([url, init]) =>
            String(url).endsWith('/workspaces/ws-member/seen-state') && init?.method === 'PATCH');
        expect(JSON.parse(String(seenWrite?.[1]?.body)).entries[0].processId).toBe('queue_chat');
        await waitFor(() => expect(dispatchEvent.mock.calls.some(([event]) => event instanceof CustomEvent
            && event.type === 'coc-group-chat-seen'
            && event.detail.workspaceId === owner.workspaceId
            && event.detail.baseUrl === owner.baseUrl
            && event.detail.entries[0].processId === 'queue_chat')).toBe(true));
        expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('https://other.example.test/'))).toBe(false);
        expect(mockState.getDraft).toHaveBeenCalledWith('remote:server-a:ws-member|queue_chat');
        expect(mockState.getDraft).not.toHaveBeenCalledWith('queue_chat');
        expect((globalThis as any).__useSendMessage_opts.workspaceId).toBe('ws-member');
        expect((globalThis as any).__useSendMessage_opts.draftKey).toBe('remote:server-a:ws-member|queue_chat');
        const reads = () => fetchMock.mock.calls.filter(([url]) =>
            String(url) === 'https://owner.example.test/api/processes/queue_chat?workspace=ws-member').length;
        const initialReads = reads();
        const message = { type: 'process-updated', process: { id: 'queue_chat', workspaceId: 'ws-member' } };
        act(() => window.dispatchEvent(new CustomEvent('coc-local-ws-message', { detail: message })));
        act(() => window.dispatchEvent(new CustomEvent('coc-remote-ws-message', {
            detail: { baseUrl: 'https://other.example.test', message },
        })));
        expect(reads()).toBe(initialReads);
        act(() => window.dispatchEvent(new CustomEvent('coc-remote-ws-message', {
            detail: { baseUrl: owner.baseUrl, message },
        })));
        await waitFor(() => expect(reads()).toBe(initialReads + 1));
        view.unmount();
        expect(mockState.setDraft).toHaveBeenCalledWith('remote:server-a:ws-member|queue_chat', expect.any(String), expect.any(String));
    });

    it.each(['teams', 'whatsapp'] as const)('shows persisted %s management and clears a live release without a reload', async source => {
        const sourceLabel = source === 'teams' ? 'Teams' : 'WhatsApp';
        const botControl = { state: 'active', source, controllerLabel: `${sourceLabel} bridge` };
        setupStandardFetch(makeTask(), makeProcess({ botControl }));
        render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-1" /></Wrap>);
        await waitFor(() => expect(screen.getByRole('img', { name: `Bot-managed \u00b7 ${sourceLabel}` })).toBeTruthy());
        act(() => window.dispatchEvent(new CustomEvent('coc-local-ws-message', {
            detail: { type: 'process-updated', process: { id: 'proc-1', workspaceId: 'ws-other' } },
        })));
        expect(screen.getByTestId('bot-management-badge')).toBeTruthy();
        act(() => window.dispatchEvent(new CustomEvent('coc-local-ws-message', {
            detail: { type: 'process-updated', process: { id: 'proc-1', workspaceId: 'ws-1' } },
        })));
        expect(screen.queryByTestId('bot-management-badge')).toBeNull();
    });

    it('does not resurrect an answered ask_user batch when a process-updated event arrives', async () => {
        const pendingAskUser = [{
            batchId: 'batch-1', questionId: 'q-1', question: 'Pick one?', type: 'select',
            options: [{ value: 'a', label: 'A' }], turnIndex: 1, index: 0, batchSize: 1,
        }];
        setupStandardFetch(makeTask({ status: 'running' }), makeProcess({ status: 'running', pendingAskUser }));
        render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-1" /></Wrap>);
        await waitFor(() => expect(screen.getByTestId('ask-user-inline')).toBeTruthy());

        fireEvent.click(screen.getByTestId('ask-user-skip-all-btn'));
        await waitFor(() => expect(screen.queryByTestId('ask-user-inline')).toBeNull());
        expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/ask-user'))).toBe(true);

        act(() => window.dispatchEvent(new CustomEvent('coc-local-ws-message', {
            detail: { type: 'process-updated', process: { id: 'proc-1', workspaceId: 'ws-1' } },
        })));
        expect(screen.queryByTestId('ask-user-inline')).toBeNull();
    });

    // ── Rendering ──────────────────────────────────────────────────────────

    describe('rendering', () => {
        it('renders container with data-testid="activity-chat-detail"', async () => {
            setupStandardFetch();
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            expect(screen.getByTestId('activity-chat-detail')).toBeTruthy();
        });

        it('renders conversation area', async () => {
            setupStandardFetch();
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            expect(screen.getByTestId('activity-chat-conversation')).toBeTruthy();
        });

        it('renders generated plan review cards inside the scrollable conversation area', async () => {
            const forEachItems = [
                { id: 'item-1', title: 'First generated item', prompt: 'Handle first item', status: 'pending' },
                { id: 'item-2', title: 'Second generated item', prompt: 'Handle second item', status: 'pending' },
            ];
            const mapReduceItems = [
                { id: 'map-1', title: 'First map item', prompt: 'Map first item', status: 'pending' },
            ];
            const proc = makeProcess({
                metadata: {
                    mode: 'ask',
                    sessionId: 'sess-1',
                    forEach: {
                        kind: 'generation',
                        workspaceId: 'ws-1',
                        generationId: 'for-each-gen-1',
                        childMode: 'ask',
                        originalRequest: 'Split this work',
                        status: 'draft',
                        latestItemCount: forEachItems.length,
                        latestPlanTurnIndex: 1,
                        latestPlan: {
                            turnIndex: 1,
                            childMode: 'ask',
                            items: forEachItems,
                            rawJson: JSON.stringify({ items: forEachItems }),
                        },
                    },
                    mapReduce: {
                        kind: 'generation',
                        workspaceId: 'ws-1',
                        generationId: 'map-reduce-gen-1',
                        childMode: 'ask',
                        originalRequest: 'Map then reduce this work',
                        status: 'draft',
                        latestItemCount: mapReduceItems.length,
                        latestPlanTurnIndex: 1,
                        latestPlan: {
                            turnIndex: 1,
                            childMode: 'ask',
                            items: mapReduceItems,
                            reduceInstructions: 'Summarize the map results.',
                            maxParallel: 2,
                            rawJson: JSON.stringify({
                                items: mapReduceItems,
                                reduceInstructions: 'Summarize the map results.',
                                maxParallel: 2,
                            }),
                        },
                    },
                },
            });
            setupStandardFetch(makeTask({ payload: { kind: 'chat', mode: 'ask', prompt: 'Split this work' } }), proc);
            render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-1" /></Wrap>);

            await waitFor(() => {
                expect(screen.getByTestId('for-each-plan-review-card')).toBeTruthy();
                expect(screen.getByTestId('map-reduce-plan-review-card')).toBeTruthy();
            });

            const conversation = screen.getByTestId('activity-chat-conversation');
            expect(conversation.contains(screen.getByTestId('for-each-plan-review-card'))).toBe(true);
            expect(conversation.contains(screen.getByTestId('map-reduce-plan-review-card'))).toBe(true);
            expect(conversation.contains(screen.getByTestId('activity-chat-send-btn'))).toBe(false);
        });

        it('renders send button', async () => {
            setupStandardFetch();
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('activity-chat-send-btn')).toBeTruthy();
            });
        });

        it('shows mode selector by default (hideModeSelector defaults to false)', async () => {
            setupStandardFetch();
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('activity-chat-send-btn')).toBeTruthy();
            });
            expect(screen.getByTestId('mode-selector')).toBeTruthy();
        });

        it('renders copy-conversation button', async () => {
            setupStandardFetch();
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('copy-conversation-btn')).toBeTruthy();
            });
        });

        it('renders copy-conversation-html button', async () => {
            setupStandardFetch();
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            // HTML copy is now inside the overflow menu
            await waitFor(() => expect(screen.getByTestId('chat-header-overflow-btn')).toBeTruthy());
            fireEvent.click(screen.getByTestId('chat-header-overflow-btn'));
            await waitFor(() => {
                expect(screen.getByTestId('overflow-item-copy-html')).toBeTruthy();
            });
        });

        it('renders back button when onBack provided', async () => {
            setupStandardFetch();
            render(<Wrap><ChatDetail taskId="task-1" onBack={() => {}} /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('activity-chat-back-btn')).toBeTruthy();
            });
        });

        it('does not render back button when onBack is undefined', async () => {
            setupStandardFetch();
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('activity-chat-send-btn')).toBeTruthy();
            });
            expect(screen.queryByTestId('activity-chat-back-btn')).toBeNull();
        });

        it('renders conversation minimap for inline variant', async () => {
            setupStandardFetch();
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('conversation-minimap')).toBeTruthy();
            });
        });

        it('does not render conversation minimap for floating variant', async () => {
            setupStandardFetch();
            render(<Wrap><ChatDetail taskId="task-1" variant="floating" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('activity-chat-send-btn')).toBeTruthy();
            });
            expect(screen.queryByTestId('conversation-minimap')).toBeNull();
        });
    });

    // ── Loading and data ───────────────────────────────────────────────────

    describe('loading and data', () => {
        it('shows loading spinner while fetch is pending', async () => {
            fetchMock.mockImplementation(() => new Promise(() => {})); // never resolves
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByText('Loading conversation...')).toBeTruthy();
            });
        });

        it('shows conversation turns after load completes', async () => {
            setupStandardFetch();
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByText('Hello')).toBeTruthy();
                expect(screen.getByText('Hi there')).toBeTruthy();
            });
        });

        it('shows error message on queue task load failure', async () => {
            setupFetch({
                '/queue/': { status: 500, body: { error: 'Server error' } },
            });
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByText(/Server error/)).toBeTruthy();
            });
        });

        it('loads queue task details on mount', async () => {
            setupStandardFetch();
            render(<Wrap><ChatDetail taskId="task-42" /></Wrap>);
            await waitFor(() => {
                const queueCalls = fetchMock.mock.calls.filter(
                    ([url]: [string]) => typeof url === 'string' && url.includes('/queue/task-42'),
                );
                expect(queueCalls.length).toBeGreaterThanOrEqual(1);
            });
        });

        it('fetches /processes/<id> for non-queued tasks', async () => {
            setupStandardFetch();
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                const processCalls = fetchMock.mock.calls.filter(
                    ([url]: [string]) => typeof url === 'string' && url.includes('/processes/proc-1'),
                );
                expect(processCalls.length).toBeGreaterThanOrEqual(1);
            });
        });

        it('reports accepted process metadata from the existing detail load', async () => {
            const onProcessLoaded = vi.fn();
            const process = makeProcess({
                metadata: {
                    mode: 'autopilot',
                    queueTaskId: 'task-1',
                    notePath: 'Travel/Baja.md',
                    noteTitle: 'Baja',
                },
            });
            setupStandardFetch(makeTask(), process);

            render(
                <Wrap>
                    <ChatDetail taskId="task-1" onProcessLoaded={onProcessLoaded} />
                </Wrap>,
            );

            await waitFor(() => {
                expect(onProcessLoaded).toHaveBeenCalledWith(process);
            });
        });

        it('reports note metadata when a restored queued chat later gains a process', async () => {
            const onProcessLoaded = vi.fn();
            const queuedTask = makePendingTask({
                id: 'task-1',
                type: 'chat',
                payload: { kind: 'chat', mode: 'ask', prompt: 'Queued note chat' },
            });
            const process = makeProcess({
                id: 'queue_task-1',
                metadata: {
                    mode: 'ask',
                    queueTaskId: 'task-1',
                    notePath: 'Travel/Baja.md',
                    noteTitle: 'Baja',
                },
            });
            setupStandardFetch(queuedTask, process);

            const view = render(
                <Wrap>
                    <ProcessStateChatDetail
                        taskId="task-1"
                        processes={[]}
                        onProcessLoaded={onProcessLoaded}
                    />
                </Wrap>,
            );
            await waitFor(() => expect(screen.getByText('Queued note chat')).toBeTruthy());
            expect(onProcessLoaded).not.toHaveBeenCalled();

            view.rerender(
                <Wrap>
                    <ProcessStateChatDetail
                        taskId="task-1"
                        processes={[{ id: 'queue_task-1', status: 'completed' }]}
                        onProcessLoaded={onProcessLoaded}
                    />
                </Wrap>,
            );

            await waitFor(() => {
                expect(onProcessLoaded).toHaveBeenCalledWith(process);
            });
        });

        it('shows "No conversation data available." when no turns exist', async () => {
            const proc = makeProcess({ conversationTurns: [] });
            setupStandardFetch(undefined, proc);
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByText('No conversation data available.')).toBeTruthy();
            });
        });

        it('prunes expired drafts on mount', async () => {
            setupStandardFetch();
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect(mockState.pruneExpired).toHaveBeenCalled();
            });
        });

        it('hydrates pinned and archived turn state from process detail data', async () => {
            const proc = makeProcess({
                conversationTurns: [
                    { role: 'user', content: 'Pinned from store', turnIndex: 0, pinnedAt: '2026-06-23T19:00:00.000Z', timeline: [] },
                    { role: 'assistant', content: 'Archived from store', turnIndex: 1, archived: true, timeline: [] },
                ],
            });
            setupStandardFetch(undefined, proc);

            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);

            await waitFor(() => {
                expect(screen.getByText('📌 Pinned Messages (1)')).toBeTruthy();
            });
            expect(screen.getByText(/Show archived messages \(1\)/)).toBeTruthy();
            expect(screen.queryByText('Archived from store')).toBeNull();

            fireEvent.click(screen.getByText(/Show archived messages \(1\)/));
            await waitFor(() => {
                expect(screen.getByText('Archived from store')).toBeTruthy();
            });
        });
    });

    describe('conversation pin (header overflow)', () => {
        function setupPinFetch(proc: any) {
            const task = makeTask();
            setupFetch({
                '/proc-1/pin': { body: { id: 'proc-1', pinnedAt: null } },
                '/skills/all': { body: { merged: [] } },
                '/queue/': { body: { task } },
                '/processes/': { body: { process: proc, conversation: proc.conversation } },
                '/models': { body: [] },
            });
        }

        async function openMenu() {
            await waitFor(() => expect(screen.getByText('Hello')).toBeTruthy());
            fireEvent.click(screen.getByTestId('chat-header-overflow-btn'));
            return waitFor(() => screen.getByTestId('overflow-item-pin-conversation'));
        }

        it('shows Unpin for a persisted pinned conversation and unpins on the owning remote clone', async () => {
            const remote = 'http://remote-pin.example';
            registerCloneBaseUrls([{ workspaceId: 'remote-ws', baseUrl: remote }]);
            setupPinFetch(makeProcess({ pinnedAt: '2026-06-23T19:01:00.000Z' }));
            render(<Wrap><ChatDetail taskId="task-1" workspaceId="remote-ws" /></Wrap>);

            const item = await openMenu();
            expect(item.textContent).toBe('Unpin conversation');
            await act(async () => { fireEvent.click(item); });

            await waitFor(() => {
                expect(fetchMock.mock.calls.some(([url, init]: [string, RequestInit | undefined]) =>
                    url.startsWith(remote)
                    && url.includes('/api/processes/proc-1/pin')
                    && init?.method === 'PATCH'
                    && JSON.parse(String(init.body)).pinned === false,
                )).toBe(true);
            });
            fireEvent.click(screen.getByTestId('chat-header-overflow-btn'));
            await waitFor(() => expect(screen.getByTestId('overflow-item-pin-conversation').textContent).toBe('Pin conversation'));
        });

        it('shows Pin for an unpinned conversation and reverts with an error when the server rejects', async () => {
            const proc = makeProcess();
            const task = makeTask();
            setupFetch({
                '/proc-1/pin': { status: 500, body: { error: 'pin store unavailable' } },
                '/skills/all': { body: { merged: [] } },
                '/queue/': { body: { task } },
                '/processes/': { body: { process: proc, conversation: proc.conversation } },
                '/models': { body: [] },
            });
            render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-1" /></Wrap>);

            const item = await openMenu();
            expect(item.textContent).toBe('Pin conversation');
            await act(async () => { fireEvent.click(item); });

            await waitFor(() => expect(screen.getByText(/pin store unavailable|Failed to pin conversation/)).toBeTruthy());
            fireEvent.click(screen.getByTestId('chat-header-overflow-btn'));
            await waitFor(() => expect(screen.getByTestId('overflow-item-pin-conversation').textContent).toBe('Pin conversation'));
        });

        it('hides the action for read-only chats', async () => {
            setupPinFetch(makeProcess());
            render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-1" readOnly /></Wrap>);
            await waitFor(() => expect(screen.getByText('Hello')).toBeTruthy());
            fireEvent.click(screen.getByTestId('chat-header-overflow-btn'));
            await waitFor(() => expect(screen.getByTestId('overflow-item-copy-html')).toBeTruthy());
            expect(screen.queryByTestId('overflow-item-pin-conversation')).toBeNull();
        });
    });

    describe('turn action routing', () => {
        it('routes pin and archive turn actions through the latest remote clone client', async () => {
            const remoteA = 'http://remote-a.example';
            const remoteB = 'http://remote-b.example';
            registerCloneBaseUrls([{ workspaceId: 'remote-ws', baseUrl: remoteA }]);
            const task = makeTask();
            const proc = makeProcess({
                conversationTurns: [
                    { role: 'user', content: 'Hello', turnIndex: 0, timeline: [] },
                    { role: 'assistant', content: 'Hi there', turnIndex: 1, timeline: [] },
                ],
            });
            setupFetch({
                '/turns/0/pin': { body: { id: 'proc-1', turnIndex: 0, pinnedAt: '2026-06-23T19:01:00.000Z', archived: false } },
                '/turns/1/archive': { body: { id: 'proc-1', turnIndex: 1, archived: true } },
                '/skills/all': { body: { merged: [] } },
                '/queue/': { body: { task } },
                '/processes/': { body: { process: proc, conversation: proc.conversation } },
                '/models': { body: [] },
            });

            const { rerender } = render(<Wrap><ChatDetail taskId="task-1" workspaceId="remote-ws" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByText('Hello')).toBeTruthy();
            });

            registerCloneBaseUrls([{ workspaceId: 'remote-ws', baseUrl: remoteB }]);
            rerender(<Wrap><ChatDetail taskId="task-1" workspaceId="remote-ws" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('pin-turn-0')).toBeTruthy();
            });

            await act(async () => {
                fireEvent.click(screen.getByTestId('pin-turn-0'));
            });
            await waitFor(() => {
                expect(fetchMock.mock.calls.some(([url]: [string]) =>
                    url.startsWith(remoteB) && url.includes('/api/processes/proc-1/turns/0/pin'),
                )).toBe(true);
            });
            expect(fetchMock.mock.calls.some(([url]: [string]) =>
                url.startsWith(remoteA) && url.includes('/api/processes/proc-1/turns/0/pin'),
            )).toBe(false);
            const pinCall = fetchMock.mock.calls.find(([url]: [string]) =>
                url.startsWith(remoteB) && url.includes('/api/processes/proc-1/turns/0/pin'),
            );
            expect(JSON.parse(String((pinCall?.[1] as RequestInit | undefined)?.body))).toEqual({ pinned: true });
            await waitFor(() => {
                expect(screen.getAllByTestId('turn-user').some(el => el.getAttribute('data-pinned') === 'true')).toBe(true);
            });

            await act(async () => {
                fireEvent.click(screen.getByTestId('archive-turn-1'));
            });
            await waitFor(() => {
                expect(fetchMock.mock.calls.some(([url]: [string]) =>
                    url.startsWith(remoteB) && url.includes('/api/processes/proc-1/turns/1/archive'),
                )).toBe(true);
            });
            const archiveCall = fetchMock.mock.calls.find(([url]: [string]) =>
                url.startsWith(remoteB) && url.includes('/api/processes/proc-1/turns/1/archive'),
            );
            expect(JSON.parse(String((archiveCall?.[1] as RequestInit | undefined)?.body))).toEqual({ archived: true });
        });

        it('keeps local turn actions on the default SPA client', async () => {
            const task = makeTask();
            const proc = makeProcess();
            setupFetch({
                '/turns/0/pin': { body: { id: 'proc-1', turnIndex: 0, pinnedAt: '2026-06-23T19:02:00.000Z', archived: false } },
                '/skills/all': { body: { merged: [] } },
                '/queue/': { body: { task } },
                '/processes/': { body: { process: proc, conversation: proc.conversation } },
                '/models': { body: [] },
            });

            render(<Wrap><ChatDetail taskId="task-1" workspaceId="local-ws" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByText('Hello')).toBeTruthy();
            });

            await act(async () => {
                fireEvent.click(screen.getByTestId('pin-turn-0'));
            });

            await waitFor(() => {
                expect(fetchMock.mock.calls.some(([url]: [string]) =>
                    url === '/api/processes/proc-1/turns/0/pin',
                )).toBe(true);
            });
        });
    });

    // ── Pending task ───────────────────────────────────────────────────────

    describe('pending task', () => {
        it('renders pending state for queued chat tasks', async () => {
            const task = makePendingTask();
            setupFetch({
                '/queue/': { body: { task } },
                '/skills/all': { body: { merged: [] } },
            });
            render(<Wrap><SeededChatDetail task={task} /></Wrap>);
            // Once loading completes, the conversation area should exist
            await waitFor(() => {
                expect(screen.getByTestId('activity-chat-conversation')).toBeTruthy();
            });
            // Follow-up input should not be shown for pending tasks
            expect(screen.queryByTestId('activity-chat-send-btn')).toBeNull();
        });

        it('shows PendingTaskInfoPanel for non-chat queued tasks', async () => {
            const task = makePendingTask({ type: 'workflow' });
            setupFetch({
                '/queue/': { body: { task } },
                '/skills/all': { body: { merged: [] } },
            });
            render(<Wrap><SeededChatDetail task={task} /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('pending-task-info-panel')).toBeTruthy();
            });
        });

        it('cancel button clears selection after cancelling non-chat tasks', async () => {
            const task = makePendingTask({ type: 'workflow' });
            setupFetch({
                '/queue/': { body: { task } },
                '/skills/all': { body: { merged: [] } },
            });
            const onBack = vi.fn();
            render(<Wrap><SeededChatDetail task={task} onBack={onBack} /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('cancel-task-btn')).toBeTruthy();
            });
            await act(async () => {
                fireEvent.click(screen.getByTestId('cancel-task-btn'));
            });
            await waitFor(() => {
                expect(onBack).toHaveBeenCalled();
            });
        });

        it('move-to-top button refreshes the selected queue task', async () => {
            const task = makePendingTask({ type: 'workflow' });
            setupFetch({
                '/queue/': { body: { task } },
                '/skills/all': { body: { merged: [] } },
            });
            render(<Wrap><SeededChatDetail task={task} /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('move-to-top-btn')).toBeTruthy();
            });
            await act(async () => {
                fireEvent.click(screen.getByTestId('move-to-top-btn'));
            });
            await waitFor(() => {
                const moveToTopCalls = fetchMock.mock.calls.filter(
                    ([url]: [string, RequestInit?]) => typeof url === 'string' && url.includes('/queue/task-1/move-to-top'),
                );
                expect(moveToTopCalls.length).toBe(1);
            });
        });
    });

    // ── Mode selector ──────────────────────────────────────────────────────

    describe('mode selector', () => {
        it('shows mode pill selector by default (hideModeSelector defaults to false)', async () => {
            setupStandardFetch();
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('activity-chat-send-btn')).toBeTruthy();
            });
            expect(screen.getByTestId('mode-selector')).toBeTruthy();
            // Mode syncs from task payload (autopilot in the default mock)
            expect(screen.getByTestId('mode-pill-autopilot').getAttribute('aria-checked')).toBe('true');
        });

        it('hides mode selector when hideModeSelector is true', async () => {
            setupStandardFetch();
            render(<Wrap><ChatDetail taskId="task-1" hideModeSelector={true} /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('activity-chat-send-btn')).toBeTruthy();
            });
            expect(screen.queryByTestId('mode-selector')).toBeNull();
            expect(screen.queryByTestId('mode-pill-ask')).toBeNull();
        });

        it('clicking a pill changes the active mode when visible', async () => {
            setupStandardFetch();
            render(<Wrap><ChatDetail taskId="task-1" hideModeSelector={false} /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('mode-pill-ask')).toBeTruthy();
            });
            expect(screen.queryByTestId('mode-pill-plan')).toBeNull();
            fireEvent.click(screen.getByTestId('mode-pill-ask'));
            expect(screen.getByTestId('mode-pill-ask').getAttribute('aria-checked')).toBe('true');
            expect(screen.getByTestId('mode-pill-autopilot').getAttribute('aria-checked')).toBe('false');
        });

        // Regression: a freshly enqueued autopilot chat's first /processes/
        // snapshot is a synthetic queued process. If that snapshot carries no
        // mode, the composer must still sync to autopilot when a later
        // snapshot (queue refresh / real process record) delivers the mode —
        // previously the sync only ran once per task id and the composer
        // stayed stuck on the default ask mode.
        it('syncs to autopilot when the mode only arrives on a later task snapshot', async () => {
            const taskId = 'queue_task-fresh';
            let processCalls = 0;
            const syntheticProcess = {
                id: taskId,
                type: 'chat',
                status: 'queued',
                metadata: { type: 'chat', queueTaskId: 'task-fresh' },
                conversationTurns: [],
            };
            const realProcess = makeProcess({
                id: taskId,
                status: 'running',
                metadata: { mode: 'autopilot', sessionId: 'sess-fresh' },
            });
            setupFetch({
                '/skills/all': { body: { merged: [] } },
                '/processes/': () => {
                    processCalls += 1;
                    const p = processCalls === 1 ? syntheticProcess : realProcess;
                    return new Response(JSON.stringify({ process: p, children: [], total: 0 }), {
                        status: 200,
                        headers: { 'content-type': 'application/json' },
                    });
                },
                '/models': { body: [] },
            });

            const refreshRef = createRef<() => void>();
            function FreshChatHarness() {
                const { dispatch } = useQueue();
                useEffect(() => {
                    (refreshRef as React.MutableRefObject<(() => void) | null>).current =
                        () => dispatch({ type: 'REFRESH_SELECTED_QUEUE_TASK' });
                }, [dispatch]);
                return <ChatDetail taskId={taskId} />;
            }
            render(<Wrap><FreshChatHarness /></Wrap>);

            // First snapshot (synthetic, no mode) loaded — chat is pending, no composer yet
            await waitFor(() => {
                expect(processCalls).toBeGreaterThanOrEqual(1);
            });

            // Second snapshot delivers the real process with metadata.mode
            await act(async () => {
                refreshRef.current?.();
            });
            await waitFor(() => {
                expect(screen.getByTestId('mode-pill-autopilot').getAttribute('aria-checked')).toBe('true');
            });
        });

        it('does not clobber a user-picked mode when a later task snapshot repeats the task mode', async () => {
            const taskId = 'queue_task-user-pick';
            const proc = makeProcess({
                id: taskId,
                metadata: { mode: 'autopilot', sessionId: 'sess-user-pick' },
            });
            setupFetch({
                '/skills/all': { body: { merged: [] } },
                '/processes/': { body: { process: proc, children: [], total: 0 } },
                '/models': { body: [] },
            });

            const refreshRef = createRef<() => void>();
            function UserPickHarness() {
                const { dispatch } = useQueue();
                useEffect(() => {
                    (refreshRef as React.MutableRefObject<(() => void) | null>).current =
                        () => dispatch({ type: 'REFRESH_SELECTED_QUEUE_TASK' });
                }, [dispatch]);
                return <ChatDetail taskId={taskId} />;
            }
            render(<Wrap><UserPickHarness /></Wrap>);

            // Initial sync lands on autopilot from the loaded process
            await waitFor(() => {
                expect(screen.getByTestId('mode-pill-autopilot').getAttribute('aria-checked')).toBe('true');
            });

            // User flips the composer to ask
            fireEvent.click(screen.getByTestId('mode-pill-ask'));
            expect(screen.getByTestId('mode-pill-ask').getAttribute('aria-checked')).toBe('true');

            // A refresh re-delivers the same autopilot task — must NOT reset the pick
            await act(async () => {
                refreshRef.current?.();
            });
            await waitFor(() => {
                expect(screen.getByTestId('mode-pill-ask').getAttribute('aria-checked')).toBe('true');
            });
        });
    });

    // ── Follow-up send ─────────────────────────────────────────────────────

    describe('follow-up send', () => {
        it('send button triggers sendFollowUp', async () => {
            setupStandardFetch();
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('activity-chat-send-btn')).toBeTruthy();
            });
            fireEvent.click(screen.getByTestId('activity-chat-send-btn'));
            expect(mockState.sendFollowUp).toHaveBeenCalled();
        });

        it('continues an interrupted turn using the live process metadata mode instead of the composer mode', async () => {
            const task = makeTask({
                payload: {
                    ...makeTask().payload,
                    mode: 'ask',
                },
            });
            const proc = makeProcess({
                metadata: { mode: 'autopilot', sessionId: 'sess-live-mode' },
                conversationTurns: [
                    { role: 'user', content: 'Start in ask', turnIndex: 0, timeline: [], mode: 'ask' },
                    {
                        role: 'assistant',
                        content: 'Partial autopilot answer',
                        turnIndex: 1,
                        timeline: [],
                        interrupted: true,
                        interruptionReason: 'Request timed out after 90000ms',
                    },
                ],
            });
            setupStandardFetch(task, proc);

            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);

            await waitFor(() => {
                expect(screen.getByTestId('continue-interrupted-1')).toBeTruthy();
                expect(screen.getByTestId('mode-pill-ask').getAttribute('aria-checked')).toBe('true');
            });

            fireEvent.click(screen.getByTestId('continue-interrupted-1'));

            expect(mockState.sendFollowUp).toHaveBeenCalledWith(
                expect.any(String),
                'enqueue',
                expect.objectContaining({
                    includeComposerContext: false,
                    modeOverride: 'autopilot',
                }),
            );
        });

        it('still coerces interrupted Ralph retries to ask follow-ups', async () => {
            const task = makeTask({
                payload: {
                    ...makeTask().payload,
                    mode: 'ask',
                },
            });
            const proc = makeProcess({
                metadata: { mode: 'ralph', sessionId: 'sess-ralph-mode' },
                conversationTurns: [
                    { role: 'user', content: 'Promote this', turnIndex: 0, timeline: [], mode: 'ask' },
                    {
                        role: 'assistant',
                        content: 'Partial Ralph answer',
                        turnIndex: 1,
                        timeline: [],
                        interrupted: true,
                        interruptionReason: 'Request timed out after 90000ms',
                    },
                ],
            });
            setupStandardFetch(task, proc);

            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);

            await waitFor(() => {
                expect(screen.getByTestId('continue-interrupted-1')).toBeTruthy();
            });

            fireEvent.click(screen.getByTestId('continue-interrupted-1'));

            expect(mockState.sendFollowUp).toHaveBeenCalledWith(
                expect.any(String),
                'enqueue',
                expect.objectContaining({
                    includeComposerContext: false,
                    modeOverride: 'ask',
                }),
            );
        });

        it('input enabled for cancelled task with a saved sdkSessionId', async () => {
            const task = makeTask({ status: 'cancelled', processId: 'proc-1' });
            const proc = makeProcess({ status: 'cancelled', sdkSessionId: 'sdk-stopped-1', metadata: { mode: 'autopilot' } });
            setupStandardFetch(task, proc);
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                const sendBtn = screen.getByTestId('activity-chat-send-btn');
                expect(sendBtn.hasAttribute('disabled')).toBe(false);
                expect(screen.getByTestId('activity-chat-input').getAttribute('data-placeholder')).not.toBe('Session expired.');
            });
        });

        it('clears ask-user drafts when the loaded process is cancelled', async () => {
            const task = makeTask({ status: 'cancelled', processId: 'proc-1' });
            const proc = makeProcess({ id: 'proc-1', status: 'cancelled' });
            setupStandardFetch(task, proc);
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);

            await waitFor(() => {
                expect(mockState.clearAskUserDraftsForProcess).toHaveBeenCalledWith('proc-1');
            });
        });

        it('shows a non-retryable inline error for cancelled task without sdkSessionId', async () => {
            const task = makeTask({ status: 'cancelled', processId: 'proc-1' });
            const proc = makeProcess({
                status: 'cancelled',
                sessionId: 'legacy-session-id',
                metadata: { mode: 'autopilot', sessionId: 'legacy-metadata-session-id' },
            });
            setupStandardFetch(task, proc);
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                const sendBtn = screen.getByTestId('activity-chat-send-btn');
                expect(sendBtn.hasAttribute('disabled')).toBe(true);
                expect(screen.getByTestId('follow-up-inline-error').textContent)
                    .toContain('no SDK session was saved');
            });
            expect(screen.getByTestId('activity-chat-input').getAttribute('data-placeholder')).toBe('Cannot continue this stopped chat.');
            expect(screen.queryByTestId('retry-btn')).toBeNull();
            expect(screen.queryByText('Follow-up chat is not available for this process type.')).toBeNull();
        });

        it('shows only the non-retryable inline error after stopped-chat strict resume failure', async () => {
            const task = makeTask({ status: 'failed', processId: 'proc-1' });
            const proc = makeProcess({
                status: 'failed',
                sdkSessionId: 'stopped-session',
                error: 'Provider did not resume the stopped SDK session.',
                metadata: {
                    mode: 'autopilot',
                    stoppedChatResume: {
                        resumable: false,
                        reason: STOPPED_CHAT_STRICT_RESUME_FAILED_REASON,
                        message: STOPPED_CHAT_STRICT_RESUME_FAILED_MESSAGE,
                        failedAt: '2026-06-23T18:53:00.000Z',
                        sdkSessionId: 'stopped-session',
                    },
                },
            });
            setupStandardFetch(task, proc);
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);

            await waitFor(() => {
                const sendBtn = screen.getByTestId('activity-chat-send-btn');
                expect(sendBtn.hasAttribute('disabled')).toBe(true);
                expect(screen.getByTestId('follow-up-inline-error').textContent)
                    .toContain('saved SDK session could not be resumed');
            });

            expect(screen.getByTestId('activity-chat-input').getAttribute('data-placeholder')).toBe('Cannot continue this stopped chat.');
            expect(screen.queryByTestId('retry-btn')).toBeNull();
            expect(screen.queryByText('This task failed before a chat session was created.')).toBeNull();
            expect(screen.queryByText('Follow-up chat is not available for this process type.')).toBeNull();
            fireEvent.click(screen.getByTestId('activity-chat-send-btn'));
            expect(mockState.sendFollowUp).not.toHaveBeenCalled();
        });

        it('shows error message when error is set', async () => {
            setupFetch({
                '/queue/': { status: 500, body: { error: 'fail' } },
            });
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByText(/fail/)).toBeTruthy();
            });
        });

        it('input disabled during loading', async () => {
            fetchMock.mockImplementation(() => new Promise(() => {}));
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            // During loading, the FollowUpInputArea may not render or input is disabled
            // ConversationArea shows loading message
            await waitFor(() => {
                expect(screen.getByText('Loading conversation...')).toBeTruthy();
            });
        });
    });

    // ── Session management ─────────────────────────────────────────────────

    describe('session management', () => {
        it('shows no-session message for terminal tasks without session', async () => {
            const task = makeTask({ status: 'completed', processId: 'proc-1' });
            const proc = makeProcess({ metadata: { mode: 'autopilot' } });
            setupStandardFetch(task, proc);
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                const msg = screen.queryByText('Follow-up chat is not available for this process type.');
                // This renders when processDetails is non-null and no sessionId is found
                // processDetails is set from the process response; sessionId comes from getSessionIdFromProcess
                // Since our mock returns null for sessionId when metadata has no sessionId, and task is terminal:
                expect(msg).toBeTruthy();
            });
        });

        it('hides follow-up input when no session available for terminal tasks', async () => {
            const task = makeTask({ status: 'completed', processId: 'proc-1' });
            const proc = makeProcess({ metadata: { mode: 'autopilot' } });
            setupStandardFetch(task, proc);
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect(screen.queryByText('Follow-up chat is not available for this process type.')).toBeTruthy();
            });
            expect(screen.queryByTestId('activity-chat-send-btn')).toBeNull();
        });

        it('shows follow-up input when session is available', async () => {
            const task = makeTask({ status: 'completed', processId: 'proc-1' });
            const proc = makeProcess({ metadata: { sessionId: 'sess-123' } });
            setupStandardFetch(task, proc);
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('activity-chat-send-btn')).toBeTruthy();
            });
        });

        it('shows follow-up input for an unbound canonical transcript fork', async () => {
            const task = makeTask({ status: 'completed', processId: 'proc-1' });
            const proc = makeProcess({
                sdkSessionId: undefined,
                activeProviderSession: undefined,
                metadata: { mode: 'autopilot', forkSourceId: 'source-process' },
            });
            setupStandardFetch(task, proc);
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);

            await waitFor(() => {
                expect(screen.getByTestId('activity-chat-send-btn')).toBeTruthy();
            });
            expect(screen.queryByText('Follow-up chat is not available for this process type.')).toBeNull();
        });

        it('shows follow-up input when task is running', async () => {
            const task = makeTask({ status: 'running', processId: 'proc-1' });
            const proc = makeProcess({ status: 'running', metadata: {} });
            setupStandardFetch(task, proc);
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('activity-chat-stop-btn')).toBeTruthy();
            });
        });

        it('shows a Restart button for a failed task with no session and restarts on the same provider after confirm', async () => {
            const task = makeTask({ status: 'failed', processId: 'proc-1' });
            const proc = makeProcess({ status: 'failed', metadata: { mode: 'autopilot' } });
            setupFetch({
                '/skills/all': { body: { merged: [] } },
                '/queue/': (url: string) => {
                    if (url.includes('/retry')) {
                        return new Response(
                            JSON.stringify({ task: { id: 'task-2', status: 'queued' } }),
                            { status: 201, headers: { 'content-type': 'application/json' } },
                        );
                    }
                    return new Response(
                        JSON.stringify({ task }),
                        { status: 200, headers: { 'content-type': 'application/json' } },
                    );
                },
                '/processes/': { body: { process: proc } },
                '/models': { body: [] },
            });
            render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-1" /></Wrap>);

            const btn = await screen.findByTestId('restart-with-provider-primary');
            expect(btn.textContent).toBe('Restart on Copilot');
            fireEvent.click(btn);
            fireEvent.click(await screen.findByTestId('restart-with-provider-confirm'));

            await waitFor(() => {
                const retryCalls = fetchMock.mock.calls.filter(
                    (c: any) => typeof c[0] === 'string' && c[0].includes('/queue/task-1/retry'),
                );
                expect(retryCalls.length).toBeGreaterThan(0);
                expect(JSON.parse(String(retryCalls[0][1]?.body))).toEqual({ provider: 'copilot' });
            });
            await waitFor(() => {
                expect(location.hash).toBe('#repos/ws-1/activity/queue_task-2');
            });
        });

        it('pre-selects another provider on a quota failure and restarts there', async () => {
            const task = makeTask({ status: 'failed', processId: 'proc-1' });
            const proc = makeProcess({
                status: 'failed',
                sdkSessionId: 'sess-codex',
                error: "You've hit your usage limit. Upgrade to Pro or try again in 2 days 3 hours.",
                metadata: { mode: 'autopilot', provider: 'codex', sessionId: 'sess-codex' },
                conversationTurns: [
                    { role: 'user', content: 'first', timestamp: new Date().toISOString(), turnIndex: 0, timeline: [] },
                    { role: 'assistant', content: 'partial', timestamp: new Date().toISOString(), turnIndex: 1, timeline: [] },
                    { role: 'user', content: 'second', timestamp: new Date().toISOString(), turnIndex: 2, timeline: [] },
                ],
            });
            setupFetch({
                '/skills/all': { body: { merged: [] } },
                '/agent-providers/quota': { body: {
                    lastUpdated: null,
                    providers: [
                        { id: 'codex', quotaTypes: [{ type: 'chat', isUnlimitedEntitlement: false, usedRequests: 10, entitlementRequests: 10, remainingPercentage: 0, usageAllowedWithExhaustedQuota: false, overage: 0, resetDate: '2026-10-01T00:00:00Z' }] },
                        { id: 'claude', quotaTypes: [{ type: 'chat', isUnlimitedEntitlement: false, usedRequests: 2, entitlementRequests: 10, remainingPercentage: 0.8, usageAllowedWithExhaustedQuota: false, overage: 0 }] },
                        { id: 'copilot', quotaTypes: [{ type: 'chat', isUnlimitedEntitlement: false, usedRequests: 7, entitlementRequests: 10, remainingPercentage: 0.3, usageAllowedWithExhaustedQuota: false, overage: 0 }] },
                    ],
                } },
                '/agent-providers': { body: { providers: [
                    { id: 'copilot', label: 'Copilot', enabled: true, available: true, locked: true },
                    { id: 'codex', label: 'Codex', enabled: true, available: true },
                    { id: 'claude', label: 'Claude', enabled: true, available: true },
                    { id: 'opencode', label: 'OpenCode', enabled: false, available: false },
                ] } },
                '/queue/': (url: string) => {
                    if (url.includes('/retry')) {
                        return new Response(
                            JSON.stringify({ task: { id: 'task-2', status: 'queued' } }),
                            { status: 201, headers: { 'content-type': 'application/json' } },
                        );
                    }
                    return new Response(JSON.stringify({ task }), { status: 200, headers: { 'content-type': 'application/json' } });
                },
                '/processes/': { body: { process: proc } },
                '/models': { body: [] },
            });
            render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-1" /></Wrap>);

            const banner = await screen.findByTestId('process-error-restart');
            await waitFor(() => {
                expect(banner.querySelector('[data-testid="restart-with-provider-primary"]')!.textContent).toBe('Restart on Claude');
            });
            fireEvent.click(banner.querySelector('[data-testid="restart-with-provider-toggle"]')!);
            const codexOption = await screen.findByTestId('restart-with-provider-option-codex') as HTMLButtonElement;
            expect(codexOption.disabled).toBe(true);
            expect(codexOption.textContent).toContain('(same)');
            expect(codexOption.textContent).toContain('No quota left');
            expect(screen.getByTestId('restart-with-provider-option-copilot').textContent).toContain('30% left');
            expect(screen.queryByTestId('restart-with-provider-option-opencode')).toBeNull();

            fireEvent.click(screen.getByTestId('restart-with-provider-option-claude'));
            expect((await screen.findByTestId('restart-with-provider-later-messages')).textContent)
                .toContain('1 later message');
            fireEvent.click(screen.getByTestId('restart-with-provider-confirm'));

            await waitFor(() => {
                const retryCalls = fetchMock.mock.calls.filter(
                    (c: any) => typeof c[0] === 'string' && c[0].includes('/queue/task-1/retry'),
                );
                expect(retryCalls.length).toBe(1);
                expect(JSON.parse(String(retryCalls[0][1]?.body))).toEqual({ provider: 'claude' });
            });
        });

        it('links a restarted chat to its replacement and back', async () => {
            const task = makeTask({ status: 'failed', processId: 'proc-1' });
            const proc = makeProcess({
                status: 'failed',
                metadata: {
                    mode: 'autopilot',
                    restartedAs: { processId: 'queue_task-2', provider: 'claude' },
                    restartedFrom: 'queue_task-0',
                },
            });
            setupStandardFetch(task, proc);
            render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-1" /></Wrap>);

            const forward = await screen.findByTestId('restarted-as-link');
            expect(forward.textContent).toBe('Restarted on Claude →');
            fireEvent.click(forward);
            expect(location.hash).toBe('#repos/ws-1/activity/queue_task-2');

            fireEvent.click(screen.getByTestId('restarted-from-link'));
            expect(location.hash).toBe('#repos/ws-1/activity/queue_task-0');
        });

        it('does not show a Retry button for a completed task with no session', async () => {
            const task = makeTask({ status: 'completed', processId: 'proc-1' });
            const proc = makeProcess({ metadata: { mode: 'autopilot' } });
            setupStandardFetch(task, proc);
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect(screen.queryByText('Follow-up chat is not available for this process type.')).toBeTruthy();
            });
            expect(screen.queryByTestId('retry-task-button')).toBeNull();
        });

        it('shows a Retry task button for a failed chat with a non-retryable resume error and calls retry', async () => {
            const task = makeTask({ status: 'failed', processId: 'proc-1' });
            const proc = makeProcess({
                status: 'failed',
                sdkSessionId: 'stopped-session',
                error: 'Provider did not resume the stopped SDK session.',
                metadata: {
                    mode: 'autopilot',
                    stoppedChatResume: {
                        resumable: false,
                        reason: STOPPED_CHAT_STRICT_RESUME_FAILED_REASON,
                        message: STOPPED_CHAT_STRICT_RESUME_FAILED_MESSAGE,
                        failedAt: '2026-06-23T18:53:00.000Z',
                        sdkSessionId: 'stopped-session',
                    },
                },
            });
            setupFetch({
                '/skills/all': { body: { merged: [] } },
                '/queue/': (url: string) => {
                    if (url.includes('/retry')) {
                        return new Response(
                            JSON.stringify({ task: { id: 'task-2', status: 'queued' } }),
                            { status: 201, headers: { 'content-type': 'application/json' } },
                        );
                    }
                    return new Response(
                        JSON.stringify({ task }),
                        { status: 200, headers: { 'content-type': 'application/json' } },
                    );
                },
                '/processes/': { body: { process: proc } },
                '/models': { body: [] },
            });
            render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-1" /></Wrap>);

            // The dead-end inline error is still shown, but now with a retry path.
            await waitFor(() => {
                expect(screen.getByTestId('follow-up-inline-error').textContent)
                    .toContain('saved SDK session could not be resumed');
            });
            const btn = await screen.findByTestId('retry-task-button');
            fireEvent.click(btn);

            await waitFor(() => {
                const retryCalls = fetchMock.mock.calls.filter(
                    (c: any) => typeof c[0] === 'string' && c[0].includes('/queue/task-1/retry'),
                );
                expect(retryCalls.length).toBeGreaterThan(0);
            });
        });

        it('does not show a Retry task button for a cancelled chat without a saved session', async () => {
            const task = makeTask({ status: 'cancelled', processId: 'proc-1' });
            const proc = makeProcess({
                status: 'cancelled',
                sessionId: 'legacy-session-id',
                metadata: { mode: 'autopilot', sessionId: 'legacy-metadata-session-id' },
            });
            setupStandardFetch(task, proc);
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('follow-up-inline-error').textContent)
                    .toContain('no SDK session was saved');
            });
            expect(screen.queryByTestId('retry-task-button')).toBeNull();
        });
    });

    // ── Task actions ───────────────────────────────────────────────────────

    describe('task actions', () => {
        it('back button calls onBack callback', async () => {
            setupStandardFetch();
            const onBack = vi.fn();
            render(<Wrap><ChatDetail taskId="task-1" onBack={onBack} /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('activity-chat-back-btn')).toBeTruthy();
            });
            fireEvent.click(screen.getByTestId('activity-chat-back-btn'));
            expect(onBack).toHaveBeenCalledTimes(1);
        });

        it('cancel calls onBack after deletion for non-chat tasks', async () => {
            const task = makePendingTask({ type: 'workflow' });
            setupFetch({
                '/queue/': { body: { task } },
                '/skills/all': { body: { merged: [] } },
            });
            const onBack = vi.fn();
            render(<Wrap><SeededChatDetail task={task} onBack={onBack} /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('cancel-task-btn')).toBeTruthy();
            });
            await act(async () => {
                fireEvent.click(screen.getByTestId('cancel-task-btn'));
            });
            await waitFor(() => {
                expect(onBack).toHaveBeenCalled();
            });
        });
    });

    // ── Copy conversation ──────────────────────────────────────────────────

    describe('copy conversation', () => {
        it('copy buttons are present', async () => {
            setupStandardFetch();
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => expect(screen.getByTestId('copy-conversation-btn')).toBeTruthy());
            // HTML copy is now inside the overflow menu
            fireEvent.click(screen.getByTestId('chat-header-overflow-btn'));
            await waitFor(() => {
                expect(screen.getByTestId('overflow-item-copy-html')).toBeTruthy();
            });
        });

        it('copy buttons disabled when loading', async () => {
            fetchMock.mockImplementation(() => new Promise(() => {}));
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                const copyBtn = screen.getByTestId('copy-conversation-btn');
                expect(copyBtn.hasAttribute('disabled')).toBe(true);
            });
        });

        it('copy buttons disabled when no turns exist', async () => {
            const proc = makeProcess({ conversationTurns: [] });
            setupStandardFetch(undefined, proc);
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByText('No conversation data available.')).toBeTruthy();
            });
            const copyBtn = screen.getByTestId('copy-conversation-btn');
            expect(copyBtn.hasAttribute('disabled')).toBe(true);
        });
    });

    // ── Streaming ──────────────────────────────────────────────────────────

    describe('streaming', () => {
        it('renders conversation turns from loaded data', async () => {
            setupStandardFetch();
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                const userTurns = screen.getAllByTestId('turn-user');
                const assistantTurns = screen.getAllByTestId('turn-assistant');
                expect(userTurns.length).toBeGreaterThanOrEqual(1);
                expect(assistantTurns.length).toBeGreaterThanOrEqual(1);
            });
        });

        it('adds streaming placeholder for running tasks without streaming turn', async () => {
            const task = makeTask({ status: 'running', processId: 'proc-1' });
            const proc = makeProcess({
                status: 'running',
                metadata: { sessionId: 'sess-1' },
                conversationTurns: [{ role: 'user', content: 'test', turnIndex: 0, timeline: [] }],
            });
            setupStandardFetch(task, proc);
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                // ConversationArea adds a streaming placeholder for running tasks
                const assistantTurns = screen.getAllByTestId('turn-assistant');
                expect(assistantTurns.length).toBeGreaterThanOrEqual(1);
            });
        });

        it('shows scroll-to-bottom button', async () => {
            setupStandardFetch();
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('scroll-to-bottom-btn')).toBeTruthy();
            });
        });
    });

    // ── Draft restore ──────────────────────────────────────────────────────

    describe('draft restore', () => {
        it('restores draft text on mount', async () => {
            mockState.getDraft.mockReturnValue({ text: 'saved draft', mode: 'autopilot', updatedAt: Date.now() });
            const task = makeTask({ status: 'completed', processId: 'proc-1' });
            const proc = makeProcess({ metadata: { sessionId: 'sess-1' } });
            setupStandardFetch(task, proc);
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect(mockState.getDraft).toHaveBeenCalledWith('task-1');
            });
        });

        it('restores draft mode on mount', async () => {
            mockState.getDraft.mockReturnValue({ text: 'draft text', mode: 'ask', updatedAt: Date.now() });
            const task = makeTask({ status: 'completed', processId: 'proc-1' });
            const proc = makeProcess({ metadata: { sessionId: 'sess-1' } });
            setupStandardFetch(task, proc);
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                // Mode should be restored to 'ask' but then overridden by process metadata
                // unless process metadata has no mode
                expect(mockState.getDraft).toHaveBeenCalledWith('task-1');
            });
        });

        it('saves draft on unmount', async () => {
            const task = makeTask({ status: 'completed', processId: 'proc-1' });
            const proc = makeProcess({ metadata: { sessionId: 'sess-1' } });
            setupStandardFetch(task, proc);
            const { unmount } = render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('activity-chat-send-btn')).toBeTruthy();
            });
            unmount();
            expect(mockState.setDraft).toHaveBeenCalled();
        });

        it('calls getDraft with taskId on each mount', async () => {
            setupStandardFetch();
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect(mockState.getDraft).toHaveBeenCalledWith('task-1');
            });
        });
    });

    // ── Workspace ID propagation ───────────────────────────────────────────

    describe('workspace id', () => {
        it('routes standalone selections by concrete owner and replaces that owner on rerender', async () => {
            mockState.sessionContextAttachmentsEnabled = true;
            resetNewChatSeedContext();
            setupStandardFetch(makeTask(), makeProcess());
            const view = render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-1"
                sourceSelectionId="remote:server-a:ws-1" isPopOut /></Wrap>);
            await waitFor(() => expect(hasActiveChatAttachSubscriber('remote:server-a:ws-1')).toBe(true));
            const payload = createFileSelectionContextPayload({
                sourceWorkspaceId: 'ws-1', filePath: 'src/example.ts',
                range: { start: 2, end: 3 }, snippet: 'selected text',
            });
            if (!payload) throw new Error('Expected a valid file selection fixture');
            act(() => {
                expect(attachSelectionToChat('remote:server-b:ws-1', payload)).toBe('new-chat');
                expect(attachSelectionToChat('remote:server-a:ws-1', payload)).toBe('active-chat');
            });
            expect(screen.getByText('src/example.ts:2-3')).toBeTruthy();
            expect(drainNewChatSeedContext('remote:server-b:ws-1')).toEqual([payload]);
            view.rerender(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-1"
                sourceSelectionId="remote:server-b:ws-1" isPopOut /></Wrap>);
            await waitFor(() => expect(hasActiveChatAttachSubscriber('remote:server-b:ws-1')).toBe(true));
            expect(hasActiveChatAttachSubscriber('remote:server-a:ws-1')).toBe(false);
            expect(hasActiveChatAttachSubscriber('ws-1')).toBe(false);
            view.unmount();
            expect(hasActiveChatAttachSubscriber('remote:server-b:ws-1')).toBe(false);
            resetNewChatSeedContext();
        });

        it('forwards the concrete owner and source endpoint into the pop-out opener', async () => {
            setupStandardFetch(makeTask(), makeProcess());
            const view = render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-1"
                sourceSelectionId="remote:server-a:ws-1" sourceBaseUrl="https://clone-a.example.test" /></Wrap>);
            await waitFor(() => expect(mockState.windowActionsOptions).toMatchObject({
                workspaceId: 'ws-1', sourceSelectionId: 'remote:server-a:ws-1',
                sourceBaseUrl: 'https://clone-a.example.test',
            }));
            view.rerender(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-1"
                sourceSelectionId="remote:server-b:ws-1" sourceBaseUrl="https://clone-b.example.test" /></Wrap>);
            await waitFor(() => expect(mockState.windowActionsOptions).toMatchObject({
                sourceSelectionId: 'remote:server-b:ws-1', sourceBaseUrl: 'https://clone-b.example.test',
            }));
        });

        it('subscribes the real follow-up composer with its concrete clone owner', async () => {
            mockState.sessionContextAttachmentsEnabled = true;
            setupStandardFetch(makeTask(), makeProcess());
            const { unmount } = render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-1" sourceSelectionId="remote:server-a:ws-1" /></Wrap>);
            await waitFor(() => {
                expect(hasActiveChatAttachSubscriber('remote:server-a:ws-1')).toBe(true);
            });
            expect(hasActiveChatAttachSubscriber('ws-1')).toBe(false);
            expect(hasActiveChatAttachSubscriber('remote:server-b:ws-1')).toBe(false);
            unmount();
            expect(hasActiveChatAttachSubscriber('remote:server-a:ws-1')).toBe(false);
        });

        it('passes data-ws-id attribute when workspaceId provided', async () => {
            setupStandardFetch();
            render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-abc" /></Wrap>);
            await waitFor(() => {
                const container = screen.getByTestId('activity-chat-detail');
                expect(container.getAttribute('data-ws-id')).toBe('ws-abc');
            });
        });

        it('does not add data-ws-id when workspaceId is absent', async () => {
            setupStandardFetch();
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                const container = screen.getByTestId('activity-chat-detail');
                expect(container.hasAttribute('data-ws-id')).toBe(false);
            });
        });

        it('fetches skills for the workspace', async () => {
            setupStandardFetch();
            render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-abc" /></Wrap>);
            await waitFor(() => {
                const skillsCalls = fetchMock.mock.calls.filter(
                    ([url]: [string]) => typeof url === 'string' && url.includes('/workspaces/ws-abc/skills/all'),
                );
                expect(skillsCalls.length).toBe(1);
            });
        });
    });

    // ── Variant behaviour ──────────────────────────────────────────────────

    describe('variant behaviour', () => {
        it('hides back button for floating variant', async () => {
            setupStandardFetch();
            const task = makeTask({ status: 'completed' });
            const proc = makeProcess({ metadata: { sessionId: 'sess-1' } });
            setupStandardFetch(task, proc);
            render(<Wrap><ChatDetail taskId="task-1" onBack={() => {}} variant="floating" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('activity-chat-send-btn')).toBeTruthy();
            });
            expect(screen.queryByTestId('activity-chat-back-btn')).toBeNull();
        });

        it('hides pop-out button when isPopOut is true', async () => {
            const task = makeTask({ status: 'completed' });
            const proc = makeProcess({ metadata: { sessionId: 'sess-1' } });
            setupStandardFetch(task, proc);
            render(<Wrap><ChatDetail taskId="task-1" isPopOut /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('activity-chat-send-btn')).toBeTruthy();
            });
            expect(screen.queryByTestId('activity-chat-popout-btn')).toBeNull();
        });
    });

    // ── SSE and hook wiring ────────────────────────────────────────────────

    describe('hook wiring', () => {
        it('calls stopStreaming on taskId change (cleanup)', async () => {
            setupStandardFetch();
            const { rerender } = render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('activity-chat-detail')).toBeTruthy();
            });
            // Change taskId triggers cleanup which calls stopStreaming
            setupStandardFetch();
            rerender(<Wrap><ChatDetail taskId="task-2" /></Wrap>);
            await waitFor(() => {
                expect(mockState.stopStreaming).toHaveBeenCalled();
            });
        });

        it('calls closeFollowUpStream on taskId change (cleanup)', async () => {
            setupStandardFetch();
            const { rerender } = render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('activity-chat-detail')).toBeTruthy();
            });
            setupStandardFetch();
            rerender(<Wrap><ChatDetail taskId="task-2" /></Wrap>);
            await waitFor(() => {
                expect(mockState.closeFollowUpStream).toHaveBeenCalled();
            });
        });

        it('clears attachments on taskId change', async () => {
            setupStandardFetch();
            const { rerender } = render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('activity-chat-detail')).toBeTruthy();
            });
            setupStandardFetch();
            rerender(<Wrap><ChatDetail taskId="task-2" /></Wrap>);
            await waitFor(() => {
                expect(mockState.clearAttachments).toHaveBeenCalled();
            });
        });
    });

    // ── Pop-out and float ──────────────────────────────────────────────────

    describe('pop-out and float', () => {
        it('renders pop-out button', async () => {
            const task = makeTask({ status: 'completed' });
            const proc = makeProcess({ metadata: { sessionId: 'sess-1' } });
            setupStandardFetch(task, proc);
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('activity-chat-popout-btn')).toBeTruthy();
            });
        });

        it('renders float button', async () => {
            const task = makeTask({ status: 'completed' });
            const proc = makeProcess({ metadata: { sessionId: 'sess-1' } });
            setupStandardFetch(task, proc);
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('activity-chat-float-btn')).toBeTruthy();
            });
        });

        it('hides float button when variant is floating', async () => {
            setupStandardFetch();
            render(<Wrap><ChatDetail taskId="task-1" variant="floating" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('activity-chat-detail')).toBeTruthy();
            });
            expect(screen.queryByTestId('activity-chat-float-btn')).toBeNull();
        });
    });

    // ── Task status display ────────────────────────────────────────────────

    describe('task status display', () => {
        it('input disabled for cancelling task', async () => {
            const task = makeTask({ status: 'cancelling', processId: 'proc-1' });
            const proc = makeProcess({ status: 'cancelling', metadata: { sessionId: 'sess-1' } });
            setupStandardFetch(task, proc);
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect((globalThis as any).__useSendMessage_opts?.inputDisabled).toBe(true);
                const stopBtn = screen.getByTestId('activity-chat-stop-btn');
                expect(stopBtn.textContent).toBe('Stopping...');
                expect(stopBtn.hasAttribute('disabled')).toBe(true);
            });
        });

        it('shows failed task with conversation still visible', async () => {
            const task = makeTask({ status: 'failed', processId: 'proc-1' });
            const proc = makeProcess({ status: 'failed', metadata: { sessionId: 'sess-1' } });
            setupStandardFetch(task, proc);
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByText('Hello')).toBeTruthy();
                expect(screen.getByText('Hi there')).toBeTruthy();
            });
        });

        it('shows running task with streaming indicator', async () => {
            const task = makeTask({ status: 'running', processId: 'proc-1' });
            const proc = makeProcess({ status: 'running', metadata: { sessionId: 'sess-1' } });
            setupStandardFetch(task, proc);
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                // Running tasks should show the conversation area
                expect(screen.getByTestId('activity-chat-conversation')).toBeTruthy();
            });
        });

        it('passes active generation state from running task status', async () => {
            const task = makeTask({ status: 'running', processId: 'proc-1' });
            const proc = makeProcess({ status: 'running', metadata: { sessionId: 'sess-1' } });
            setupStandardFetch(task, proc);
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect((globalThis as any).__useSendMessage_opts?.isActiveGeneration).toBe(true);
                expect(screen.getByTestId('activity-chat-stop-btn')).toBeTruthy();
            });
        });

        it('uses running process status when queue task status is stale', async () => {
            const task = makeTask({ status: 'completed', processId: 'proc-1' });
            const proc = makeProcess({ status: 'running', metadata: { sessionId: 'sess-1' } });
            setupStandardFetch(task, proc);
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect((globalThis as any).__useSendMessage_opts?.isActiveGeneration).toBe(true);
                expect(screen.getByTestId('activity-chat-stop-btn')).toBeTruthy();
            });
        });

        it('keeps Stop visible after switching away from and back to a running chat', async () => {
            const task1 = makeTask({ id: 'task-1', status: 'running', processId: 'proc-1', displayName: 'Running Chat' });
            const proc1 = makeProcess({ id: 'proc-1', status: 'running', metadata: { sessionId: 'sess-1' } });
            const task2 = makeTask({ id: 'task-2', status: 'completed', processId: 'proc-2', displayName: 'Idle Chat' });
            const proc2 = makeProcess({ id: 'proc-2', status: 'completed', metadata: { sessionId: 'sess-2' } });
            const jsonResponse = (body: unknown) => new Response(JSON.stringify(body), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            });
            setupFetch({
                '/skills/all': { body: { merged: [] } },
                '/models': { body: [] },
                '/queue/': (url: string) => jsonResponse({ task: url.includes('task-2') ? task2 : task1 }),
                '/processes/': (url: string) => jsonResponse({ process: url.includes('proc-2') ? proc2 : proc1 }),
            });

            const { rerender } = render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('activity-chat-stop-btn')).toBeTruthy();
            });

            rerender(<Wrap><ChatDetail taskId="task-2" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('activity-chat-send-btn')).toBeTruthy();
            });

            rerender(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('activity-chat-stop-btn')).toBeTruthy();
                expect(screen.queryByTestId('activity-chat-send-btn')).toBeNull();
            });
        });
    });

    // ── Title override ─────────────────────────────────────────────────────

    describe('title override', () => {
        it('passes custom title to ChatHeader', async () => {
            setupStandardFetch();
            render(<Wrap><ChatDetail taskId="task-1" title="Custom Title" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByText('Custom Title')).toBeTruthy();
            });
        });

        it('defaults to "Chat" title when no title provided', async () => {
            setupStandardFetch();
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByText('Chat')).toBeTruthy();
            });
        });
    });

    // ── Standalone mode ────────────────────────────────────────────────────

    describe('standalone mode', () => {
        it('renders correctly in standalone mode', async () => {
            setupStandardFetch();
            render(<Wrap><ChatDetail taskId="task-1" standalone /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('activity-chat-detail')).toBeTruthy();
                expect(screen.getByText('Hello')).toBeTruthy();
            });
        });
    });

    // ── Refresh deduplication ──────────────────────────────────────────────

    describe('refresh deduplication', () => {
        /**
         * Helper that bumps refreshVersion N times before mounting ChatDetail,
         * simulating a scenario where prior interactions already incremented it.
         */
        function PreBumpedDetail({ bumps, taskId, ...rest }: { bumps: number; taskId: string } & Partial<React.ComponentProps<typeof ChatDetail>>) {
            const { dispatch } = useQueue();
            const [ready, setReady] = React.useState(false);
            useEffect(() => {
                for (let i = 0; i < bumps; i++) {
                    dispatch({ type: 'REFRESH_SELECTED_QUEUE_TASK' });
                }
                setReady(true);
            }, []); // eslint-disable-line react-hooks/exhaustive-deps
            if (!ready) return null;
            return <ChatDetail taskId={taskId} {...rest} />;
        }

        it('does not duplicate fetches when refreshVersion > 0 on mount', async () => {
            const task = makeTask();
            const proc = makeProcess();
            setupStandardFetch(task, proc);

            await act(async () => {
                render(
                    <Wrap>
                        <PreBumpedDetail bumps={3} taskId="task-1" />
                    </Wrap>,
                );
            });

            // Wait for normal initial load to complete
            await waitFor(() => {
                expect(screen.getByTestId('activity-chat-detail')).toBeTruthy();
            });

            // Count calls to /queue/ and /processes/ — should be exactly 1 each
            // (the initial load), not 2 (initial + spurious refresh)
            const queueCalls = fetchMock.mock.calls.filter(
                ([url]: [string]) => typeof url === 'string' && url.includes('/queue/'),
            );
            const processCalls = fetchMock.mock.calls.filter(
                ([url]: [string]) => typeof url === 'string' && url.includes('/processes/'),
            );
            expect(queueCalls).toHaveLength(1);
            expect(processCalls).toHaveLength(1);
        });

        it('fires only one process fetch for a running task on mount', async () => {
            const task = makeTask({ status: 'running' });
            const proc = makeProcess({ status: 'running' });
            setupStandardFetch(task, proc);

            await act(async () => {
                render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            });

            await waitFor(() => {
                expect(screen.getByTestId('activity-chat-detail')).toBeTruthy();
            });

            const processCalls = fetchMock.mock.calls.filter(
                ([url]: [string]) => typeof url === 'string' && url.includes('/processes/'),
            );
            expect(processCalls).toHaveLength(1);
        });

        it('reconciles task status with process status when they differ', async () => {
            // Queue says 'running' but process already completed — only a user turn
            const task = makeTask({ status: 'running' });
            const proc = makeProcess({
                status: 'completed',
                conversationTurns: [
                    { role: 'user', content: 'Hello', turnIndex: 0, timeline: [] },
                ],
            });
            setupStandardFetch(task, proc);

            await act(async () => {
                render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);
            });

            await waitFor(() => {
                expect(screen.getByTestId('activity-chat-detail')).toBeTruthy();
            });

            // If status reconciliation works, effectiveTask.status === 'completed',
            // so no streaming assistant placeholder turn is appended.
            // Without reconciliation, the code would see status === 'running' and
            // add a streaming assistant turn.
            const assistantTurns = screen.queryAllByTestId('turn-assistant');
            expect(assistantTurns).toHaveLength(0);

            // Only 1 process fetch (no duplicate from SSE done→refresh)
            const processCalls = fetchMock.mock.calls.filter(
                ([url]: [string]) => typeof url === 'string' && url.includes('/processes/'),
            );
            expect(processCalls).toHaveLength(1);
        });

        it('still re-fetches on genuine re-click after mount', async () => {
            const task = makeTask();
            const proc = makeProcess();
            setupStandardFetch(task, proc);

            /**
             * Helper that renders ChatDetail then dispatches
             * REFRESH_SELECTED_QUEUE_TASK after mount to simulate a re-click.
             */
            function ReClickDetail() {
                const { dispatch } = useQueue();
                const triggerRef = createRef<() => void>();
                (triggerRef as any).current = () => {
                    dispatch({ type: 'REFRESH_SELECTED_QUEUE_TASK' });
                };
                // Expose trigger via testid button
                return (
                    <>
                        <ChatDetail taskId="task-1" />
                        <button data-testid="trigger-refresh" onClick={() => (triggerRef as any).current?.()} />
                    </>
                );
            }

            render(<Wrap><ReClickDetail /></Wrap>);

            // Wait for initial load
            await waitFor(() => {
                expect(screen.getByTestId('activity-chat-detail')).toBeTruthy();
            });

            // Clear fetch mock to isolate re-click fetches
            fetchMock.mockClear();
            setupStandardFetch(task, proc);

            // Simulate re-click
            await act(async () => {
                fireEvent.click(screen.getByTestId('trigger-refresh'));
            });

            // The refresh effect should fire and re-fetch both endpoints
            await waitFor(() => {
                const queueCalls = fetchMock.mock.calls.filter(
                    ([url]: [string]) => typeof url === 'string' && url.includes('/queue/'),
                );
                expect(queueCalls.length).toBeGreaterThanOrEqual(1);
            });
        });
    });

    // ── processId-based loading (post history refactor) ────────────────────

    describe('processId-based loading', () => {
        it('skips /queue/ fetch when taskId is a processId', async () => {
            const proc = makeProcess({ id: 'queue_abc', title: 'My Chat' });
            setupFetch({
                '/skills/all': { body: { merged: [] } },
                '/processes/queue_abc': { body: { process: proc, conversation: proc } },
                '/models': { body: [] },
            });

            render(<Wrap><ChatDetail taskId="queue_abc" /></Wrap>);

            await waitFor(() => {
                const queueCalls = fetchMock.mock.calls.filter(
                    ([url]: [string]) => typeof url === 'string' && url.includes('/queue/queue_abc'),
                );
                expect(queueCalls).toHaveLength(0);
            });

            // Should have fetched /processes/queue_abc directly
            await waitFor(() => {
                const processCalls = fetchMock.mock.calls.filter(
                    ([url]: [string]) => typeof url === 'string' && url.includes('/processes/queue_abc'),
                );
                expect(processCalls.length).toBeGreaterThanOrEqual(1);
            });
        });

        it('uses /queue/ fetch for raw (non-processId) taskId', async () => {
            setupStandardFetch();
            render(<Wrap><ChatDetail taskId="raw-task-id" /></Wrap>);

            await waitFor(() => {
                const queueCalls = fetchMock.mock.calls.filter(
                    ([url]: [string]) => typeof url === 'string' && url.includes('/queue/raw-task-id'),
                );
                expect(queueCalls.length).toBeGreaterThanOrEqual(1);
            });
        });

        it('resolves processId correctly when taskId is already a processId', async () => {
            const proc = makeProcess({
                id: 'queue_abc',
                title: 'My Chat',
                conversationTurns: [
                    { role: 'user', content: 'Hello', turnIndex: 0, timeline: [] },
                ],
            });
            setupFetch({
                '/skills/all': { body: { merged: [] } },
                '/processes/queue_abc': { body: { process: proc, conversation: proc } },
                '/models': { body: [] },
            });

            render(<Wrap><ChatDetail taskId="queue_abc" /></Wrap>);

            // Should NOT produce a double-prefixed /processes/queue_queue_abc call
            await waitFor(() => {
                const badCalls = fetchMock.mock.calls.filter(
                    ([url]: [string]) => typeof url === 'string' && url.includes('queue_queue_'),
                );
                expect(badCalls).toHaveLength(0);
            });
        });

        it('loads conversation turns from process data for processId taskId', async () => {
            const proc = makeProcess({
                id: 'queue_abc',
                title: 'History Chat',
                conversationTurns: [
                    { role: 'user', content: 'First message', turnIndex: 0, timeline: [] },
                    { role: 'assistant', content: 'Bot reply', turnIndex: 1, timeline: [] },
                ],
            });
            setupFetch({
                '/skills/all': { body: { merged: [] } },
                '/processes/queue_abc': { body: { process: proc, conversation: proc } },
                '/models': { body: [] },
            });

            render(<Wrap><ChatDetail taskId="queue_abc" /></Wrap>);

            await waitFor(() => {
                expect(screen.getByText('First message')).toBeTruthy();
                expect(screen.getByText('Bot reply')).toBeTruthy();
            });
        });

        it.each([
            { selection: undefined, owner: 'workspace-own' },
            { selection: 'workspace-own', owner: 'workspace-own' },
            { selection: 'group-view', owner: 'workspace-own' },
            { selection: 'remote:server-test:workspace-own', owner: 'workspace-own', baseUrl: 'https://mirror-clone.example' },
        ])('qualifies pending removal by owning workspace for $selection', async ({ selection, owner, baseUrl }) => {
            if (baseUrl) registerCloneBaseUrls([{ workspaceId: selection, baseUrl }]);
            const process = makeProcess({
                id: 'queue_pending-scope', status: 'running',
                metadata: { mode: 'sentinel', sessionId: 'synthetic-session', workspaceId: owner },
                pendingMessages: [{ id: 'pm-owner', content: 'queued desktop follow-up' }],
            });
            setupFetch({
                '/skills/all': { body: { merged: [] } },
                '/processes/queue_pending-scope': { body: { process } },
                '/models': { body: [] },
            });
            render(<Wrap><ChatDetail taskId="queue_pending-scope" workspaceId={selection} /></Wrap>);
            await waitFor(() => expect(screen.getByTestId('remove-pending-pm-owner')).toBeTruthy());
            expect((globalThis as any).__useSendMessage_opts.owningWorkspaceId).toBe(owner);
            expect((globalThis as any).__useSendMessage_opts.sentinelTodoOwner).toEqual({
                ownerWorkspaceId: owner,
                ownerRoutingRef: baseUrl ? selection : null,
                processId: 'queue_pending-scope',
            });
            fireEvent.click(screen.getByTestId('remove-pending-pm-owner'));
            await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(true));
            const [url] = fetchMock.mock.calls.find(([, init]) => init?.method === 'DELETE')!;
            expect(new URL(String(url), 'http://localhost').searchParams.get('workspace')).toBe(owner);
            if (baseUrl) expect(String(url).startsWith(baseUrl)).toBe(true);
        });

        it('does not issue a local pending DELETE when its remote route becomes unresolved', async () => {
            const selection = 'remote:server-test:workspace-own';
            registerCloneBaseUrls([{ workspaceId: selection, baseUrl: 'https://mirror-clone.example' }]);
            const process = makeProcess({
                id: 'queue_pending-remote', status: 'running',
                metadata: { mode: 'sentinel', sessionId: 'synthetic-session', workspaceId: 'workspace-own' },
                pendingMessages: [{ id: 'pm-remote', content: 'remote queued follow-up' }],
            });
            setupFetch({
                '/skills/all': { body: { merged: [] } },
                '/processes/queue_pending-remote': { body: { process } },
                '/models': { body: [] },
            });
            render(<Wrap><ChatDetail taskId="queue_pending-remote" workspaceId={selection} /></Wrap>);
            await waitFor(() => expect(screen.getByTestId('remove-pending-pm-remote')).toBeTruthy());
            resetCloneRegistryForTests();
            fireEvent.click(screen.getByTestId('remove-pending-pm-remote'));
            expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
        });

        // Regression: queued-message-survives-chat-switch.
        // A still-running chat's submitted follow-ups ("Queued · N") must survive
        // switching to another chat and returning. The cache-hit processId load
        // path painted turns from cache but never re-hydrated `pendingQueue`, so
        // the queued section blanked out on return even though the server still
        // held the pending messages in `process.pendingMessages`.
        it('re-hydrates the queued follow-ups from server pendingMessages on a cache-hit return', async () => {
            const runningProc = makeProcess({
                id: 'queue_running-1',
                status: 'running',
                metadata: { mode: 'autopilot', sessionId: 'sess-running' },
                pendingMessages: [
                    { id: 'pm-1', content: 'first queued follow-up' },
                    { id: 'pm-2', content: 'second queued follow-up' },
                ],
            });
            const otherProc = makeProcess({
                id: 'queue_other-1',
                status: 'running',
                metadata: { mode: 'autopilot', sessionId: 'sess-other' },
                pendingMessages: [],
            });
            setupFetch({
                '/skills/all': { body: { merged: [] } },
                '/processes/queue_running-1': { body: { process: runningProc } },
                '/processes/queue_other-1': { body: { process: otherProc } },
                '/models': { body: [] },
            });

            const { rerender } = render(<Wrap><ChatDetail key="queue_running-1" taskId="queue_running-1" /></Wrap>);

            // Cold (cache-miss) processId load hydrates the queue from the server.
            await waitFor(() => {
                expect(screen.getByTestId('queued-followups').getAttribute('data-count')).toBe('2');
            });

            // Switch away to another still-running chat with no pending follow-ups.
            rerender(<Wrap><ChatDetail key="queue_other-1" taskId="queue_other-1" /></Wrap>);
            await waitFor(() => {
                expect(screen.queryByTestId('queued-followups')).toBeNull();
            });

            // Switch back — now a cache hit. The queued section must re-appear,
            // sourced from the server's pendingMessages (the regression: the
            // cache-hit branch used to return early without re-syncing the queue).
            rerender(<Wrap><ChatDetail key="queue_running-1" taskId="queue_running-1" /></Wrap>);
            await waitFor(() => {
                expect(screen.getByTestId('queued-followups').getAttribute('data-count')).toBe('2');
            });
        });

        it('leaves the queued section empty when the server has no pending messages', async () => {
            const proc = makeProcess({
                id: 'queue_empty-1',
                status: 'running',
                metadata: { mode: 'autopilot', sessionId: 'sess-empty' },
                pendingMessages: [],
                conversationTurns: [
                    { role: 'user', content: 'Running task', turnIndex: 0, timeline: [] },
                ],
            });
            setupFetch({
                '/skills/all': { body: { merged: [] } },
                '/processes/queue_empty-1': { body: { process: proc } },
                '/models': { body: [] },
            });

            render(<Wrap><ChatDetail taskId="queue_empty-1" /></Wrap>);

            await waitFor(() => {
                expect(screen.getByText('Running task')).toBeTruthy();
            });
            expect(screen.queryByTestId('queued-followups')).toBeNull();
        });
    });

    describe('reactive title updates', () => {
        /** Helper component that dispatches PROCESS_UPDATED to AppContext. */
        function AppDispatcher({ dispatchRef }: { dispatchRef: { current: ((process: any) => void) | null } }) {
            const { dispatch } = useApp();
            dispatchRef.current = (process: any) => {
                dispatch({ type: 'PROCESS_ADDED', process });
                dispatch({ type: 'PROCESS_UPDATED', process });
            };
            return null;
        }

        it('updates ChatHeader title when process-updated WS event arrives', async () => {
            const proc = makeProcess({ title: undefined });
            setupFetch({
                '/skills/all': { body: { merged: [] } },
                '/processes/queue_proc-1': { body: { process: proc } },
                '/models': { body: [] },
            });
            const appRef: { current: ((process: any) => void) | null } = { current: null };

            render(
                <Wrap>
                    <ChatDetail taskId="queue_proc-1" />
                    <AppDispatcher dispatchRef={appRef} />
                </Wrap>,
            );

            // Initially shows "Chat" (no title)
            await waitFor(() => {
                expect(screen.getByTestId('chat-header')).toBeTruthy();
            });
            expect(screen.getByText('Chat')).toBeTruthy();

            // Simulate process-updated WS event with new title
            await act(async () => {
                appRef.current?.({ id: 'queue_proc-1', title: 'AI Generated Title' });
            });

            await waitFor(() => {
                expect(screen.getByText('AI Generated Title')).toBeTruthy();
            });
        });

        it('does not override explicit title prop', async () => {
            const proc = makeProcess({ title: undefined });
            setupFetch({
                '/skills/all': { body: { merged: [] } },
                '/processes/queue_proc-1': { body: { process: proc } },
                '/models': { body: [] },
            });
            const appRef: { current: ((process: any) => void) | null } = { current: null };

            render(
                <Wrap>
                    <ChatDetail taskId="queue_proc-1" title="Explicit Title" />
                    <AppDispatcher dispatchRef={appRef} />
                </Wrap>,
            );

            await waitFor(() => {
                expect(screen.getByText('Explicit Title')).toBeTruthy();
            });

            // Simulate process-updated — explicit title should still win
            await act(async () => {
                appRef.current?.({ id: 'queue_proc-1', title: 'AI Title' });
            });

            expect(screen.getByText('Explicit Title')).toBeTruthy();
            expect(screen.queryByText('AI Title')).not.toBeInTheDocument();
        });

        it('shows title from initial process load', async () => {
            const proc = makeProcess({ title: 'Pre-existing Title' });
            setupFetch({
                '/skills/all': { body: { merged: [] } },
                '/processes/queue_proc-1': { body: { process: proc } },
                '/models': { body: [] },
            });

            render(<Wrap><ChatDetail taskId="queue_proc-1" /></Wrap>);

            await waitFor(() => {
                expect(screen.getByText('Pre-existing Title')).toBeTruthy();
            });
        });
    });

    // ── Context-window seeding on cold load ────────────────────────────────
    // A completed chat never opens the SSE stream (useChatSSE gates on
    // status === 'running' and is mocked to a no-op here), so the only way the
    // ctx fuel gauge can show a real percentage is if ChatDetail seeds the
    // session token state from the freshly-fetched process record. useModels is
    // mocked to [] in this file, so the model-catalog tokenLimit seed cannot
    // fire — any tokenLimit/percentage shown originates from the process seed.
    describe('context-window seeding (cold load)', () => {
        it('shows real context usage immediately for a completed process (no SSE, no first message)', async () => {
            const task = makeTask({ status: 'completed', processId: 'proc-1' });
            const proc = makeProcess({
                status: 'completed',
                metadata: { sessionId: 'sess-1' },
                // Persisted token usage on the completed process record.
                tokenLimit: 200000,
                currentTokens: 50000, // → 25%
                systemTokens: 10000,
                toolDefinitionsTokens: 5000,
                conversationTokens: 35000,
            });
            setupStandardFetch(task, proc);
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);

            // The composer fuel gauge reflects the seeded usage immediately —
            // 50k / 200k = 25% — with no SSE stream and no follow-up message.
            await waitFor(() => {
                expect(screen.getByTestId('composer-ctx-pct').textContent).toBe('25%');
            });

            // All three breakdown fields were numeric → segmented bar is shown.
            expect(screen.getByTestId('composer-ctx-segment-system')).toBeTruthy();
            expect(screen.getByTestId('composer-ctx-segment-tools')).toBeTruthy();
            expect(screen.getByTestId('composer-ctx-segment-conversation')).toBeTruthy();
            // (useChatSSE is mocked to a no-op that never sets any session token
            //  state, so the 25% can only have come from the cold-load seed.)
        });

        it('seeds usage for a processId-keyed (direct) cold load', async () => {
            const proc = makeProcess({
                id: 'queue_abc',
                status: 'completed',
                metadata: { sessionId: 'sess-1' },
                tokenLimit: 100000,
                currentTokens: 80000, // → 80%
            });
            setupFetch({
                '/skills/all': { body: { merged: [] } },
                '/processes/queue_abc': { body: { process: proc, conversation: proc } },
                '/models': { body: [] },
            });
            render(<Wrap><ChatDetail taskId="queue_abc" /></Wrap>);

            await waitFor(() => {
                expect(screen.getByTestId('composer-ctx-pct').textContent).toBe('80%');
            });
            // No breakdown fields → single-fill bar, no segments.
            expect(screen.getByTestId('composer-ctx-fill')).toBeTruthy();
            expect(screen.queryByTestId('composer-ctx-segment-system')).toBeNull();
        });

        it('AC-03 non-regression: keeps the 0% fallback when the process has no persisted currentTokens', async () => {
            const task = makeTask({ status: 'completed', processId: 'proc-1' });
            const proc = makeProcess({
                status: 'completed',
                metadata: { sessionId: 'sess-1' },
                // tokenLimit present (so the gauge renders) but usage genuinely unknown.
                tokenLimit: 200000,
                // currentTokens / breakdown intentionally absent.
            });
            setupStandardFetch(task, proc);
            render(<Wrap><ChatDetail taskId="task-1" /></Wrap>);

            // The absent currentTokens is NOT clobbered into anything — the
            // numeric guard skips it and the existing 0% fallback is preserved.
            await waitFor(() => {
                expect(screen.getByTestId('composer-ctx-pct').textContent).toBe('0%');
            });
            // Bar is shown (not hidden) with the single-fill fallback.
            expect(screen.getByTestId('composer-ctx-fill')).toBeTruthy();
            expect(screen.queryByTestId('composer-ctx-segment-system')).toBeNull();
        });
    });
});

// ── Header metadata publishing (hideHeader hosts) ───────────────────────────
//
// Hosts that hide the built-in header (Notes Chat) render the shared "i" button
// themselves, so ChatDetail publishes the bundle the header would have used.
// The null emits are what stop one conversation's metadata leaking into the next.
describe('ChatDetail — onHeaderMetadataChange', () => {
    it('publishes the merged process and turn count when the header is hidden', async () => {
        const onHeaderMetadataChange = vi.fn();
        setupStandardFetch(makeTask(), makeProcess({ sdkSessionId: undefined }));

        render(
            <Wrap>
                <ChatDetail taskId="task-1" hideHeader onHeaderMetadataChange={onHeaderMetadataChange} />
            </Wrap>,
        );

        await waitFor(() => {
            const meta = onHeaderMetadataChange.mock.calls.at(-1)?.[0];
            expect(meta?.metadataProcess?.sdkSessionId).toBeUndefined();
            // Merged from the queue task, which the process record alone lacks.
            expect(meta?.metadataProcess?.metadata?.queueTaskId).toBe('task-1');
            expect(meta?.turnsCount).toBe(2);
            expect(meta?.isPending).toBe(false);
            // Forking uses the canonical transcript and does not require a native session.
            expect(typeof meta?.onFork).toBe('function');
        });
    });

    it('stays silent while the built-in header is visible', async () => {
        const onHeaderMetadataChange = vi.fn();
        setupStandardFetch();

        render(
            <Wrap>
                <ChatDetail taskId="task-1" onHeaderMetadataChange={onHeaderMetadataChange} />
            </Wrap>,
        );

        await waitFor(() => expect(screen.getByText('Hi there')).toBeTruthy());
        expect(onHeaderMetadataChange).not.toHaveBeenCalled();
    });

    it('emits null on unmount so the host clears a dead conversation', async () => {
        const onHeaderMetadataChange = vi.fn();
        setupStandardFetch();

        const view = render(
            <Wrap>
                <ChatDetail taskId="task-1" hideHeader onHeaderMetadataChange={onHeaderMetadataChange} />
            </Wrap>,
        );
        await waitFor(() => expect(onHeaderMetadataChange).toHaveBeenCalled());

        view.unmount();
        expect(onHeaderMetadataChange.mock.calls.at(-1)?.[0]).toBeNull();
    });

    it('emits null when taskId changes', async () => {
        const onHeaderMetadataChange = vi.fn();
        setupStandardFetch();

        const view = render(
            <Wrap>
                <ChatDetail taskId="task-1" hideHeader onHeaderMetadataChange={onHeaderMetadataChange} />
            </Wrap>,
        );
        await waitFor(() => expect(onHeaderMetadataChange).toHaveBeenCalled());
        onHeaderMetadataChange.mockClear();

        view.rerender(
            <Wrap>
                <ChatDetail taskId="task-2" hideHeader onHeaderMetadataChange={onHeaderMetadataChange} />
            </Wrap>,
        );

        expect(onHeaderMetadataChange).toHaveBeenCalledWith(null);
    });
});

describe('ChatDetail — Sentinel additional instructions target', () => {
    const instructionReads = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('/additional-instructions'));
    const lastTarget = (publish: ReturnType<typeof vi.fn>) => publish.mock.calls.at(-1)?.[0]?.additionalInstructionsTarget;

    it('omits the editor target for a non-Sentinel chat', async () => {
        const publish = vi.fn();
        setupStandardFetch(makeTask(), makeProcess({ metadata: { workspaceId: 'ws-owner', mode: 'ask' } }));
        render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-owner" hideHeader onHeaderMetadataChange={publish} /></Wrap>);
        await waitFor(() => expect(publish.mock.calls.at(-1)?.[0]?.toolInventoryTarget).toBeDefined());
        expect(lastTarget(publish)).toBeUndefined();
    });

    it('offers the editor target for a Sentinel chat', async () => {
        const publish = vi.fn();
        setupStandardFetch(makeTask(), makeProcess({ metadata: { workspaceId: 'ws-owner', mode: 'sentinel' } }));
        render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-owner" hideHeader onHeaderMetadataChange={publish} /></Wrap>);
        await waitFor(() => expect(lastTarget(publish)).toMatchObject({ workspaceId: 'ws-owner', processId: 'proc-1' }));
    });

    it('routes a group member Sentinel chat to its scoped owner without reading while closed', async () => {
        const publish = vi.fn();
        const owner = { workspaceId: 'ws-member', selectionId: 'remote:server-a:ws-member', baseUrl: 'https://owner.example.test' };
        setupStandardFetch(makeTask(), makeProcess({ metadata: { workspaceId: 'ws-member', mode: 'sentinel' } }));
        render(<Wrap><WorkspaceOwnerContext.Provider value={owner}>
            <ChatDetail taskId="task-1" workspaceId="ws-member" sourceSelectionId="remote:server-b:ws-member"
                sourceBaseUrl="https://other.example.test" hideHeader onHeaderMetadataChange={publish} />
        </WorkspaceOwnerContext.Provider></Wrap>);
        await waitFor(() => expect(lastTarget(publish)).toBeDefined());
        const target = lastTarget(publish);
        expect(target).toMatchObject({ workspaceId: 'ws-member', processId: 'proc-1' });
        expect(target.client).toBe(publish.mock.calls.at(-1)![0].toolInventoryTarget.client);
        expect(instructionReads()).toHaveLength(0);
        await target.client.processes.getAdditionalInstructions(target.processId, { workspace: target.workspaceId }).catch(() => undefined);
        expect(String(instructionReads()[0][0])).toBe(`${owner.baseUrl}/api/processes/proc-1/additional-instructions?workspace=ws-member`);
    });
});

describe('ChatDetail — tool inventory owner target', () => {
    const inventoryReads = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('/tool-inventory'));

    it.each([undefined, 'https://owner.example.test'])(
        'publishes inventory refreshes for actual owner turn boundaries, without fetching while closed (%s)', async baseUrl => {
            const publish = vi.fn();
            const owner = { workspaceId: 'ws-owner', selectionId: baseUrl ? 'remote:server:ws-owner' : 'ws-owner', baseUrl };
            setupStandardFetch(makeTask(), makeProcess({ metadata: { workspaceId: 'ws-owner', mode: 'ask' } }));
            render(<Wrap><WorkspaceOwnerContext.Provider value={owner}>
                <ChatDetail taskId="task-1" workspaceId="ws-owner" sourceBaseUrl="https://conflicting.example.test"
                    hideHeader onHeaderMetadataChange={publish} />
            </WorkspaceOwnerContext.Provider></Wrap>);
            await waitFor(() => expect(publish.mock.calls.at(-1)?.[0]?.toolInventoryTarget).toBeDefined());
            const initial = publish.mock.calls.at(-1)![0].toolInventoryTarget;
            const message = { type: 'tool-inventory-changed', workspaceId: 'ws-owner',
                processId: 'proc-1', turnId: 'new-turn', state: 'pending' };
            const emit = (detail: unknown) => act(() => {
                window.dispatchEvent(new CustomEvent(baseUrl ? 'coc-remote-ws-message' : 'coc-local-ws-message', { detail }));
            });
            emit(baseUrl ? { baseUrl: 'https://other.example.test', message } : { ...message, workspaceId: 'other' });
            expect(publish.mock.calls.at(-1)![0].toolInventoryTarget.refreshKey).toBe(initial.refreshKey);
            emit(baseUrl ? { baseUrl, message } : message);
            await waitFor(() => expect(publish.mock.calls.at(-1)![0].toolInventoryTarget.refreshKey).toBe(initial.refreshKey + 1));
            emit(baseUrl ? { baseUrl, message: { ...message, state: 'captured' } } : { ...message, state: 'captured' });
            await waitFor(() => expect(publish.mock.calls.at(-1)![0].toolInventoryTarget.refreshKey).toBe(initial.refreshKey + 2));
            expect(publish.mock.calls.at(-1)![0].toolInventoryTarget.client).toBe(initial.client);
            expect(inventoryReads()).toHaveLength(0);
        },
    );

    it.each([{ variant: 'inline' as const }, { variant: 'floating' as const }, { isPopOut: true }])(
        'uses persisted ownership and process ID in shared chat chrome %j', async props => {
            setupStandardFetch(makeTask(), makeProcess({ metadata: { workspaceId: 'ws-owner', mode: 'ask' } }));
            render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-page" {...props} /></Wrap>);
            await waitFor(() => expect(screen.getByTestId('inspect-tools')).toBeTruthy());
            expect(inventoryReads()).toHaveLength(0);
            fireEvent.click(screen.getByTestId('inspect-tools'));
            await waitFor(() => expect(inventoryReads()).toHaveLength(1));
            expect(String(inventoryReads()[0][0])).toContain('/processes/proc-1/tool-inventory?workspace=ws-owner');
        },
    );

    it('publishes the same lazy target to Notes without workspace props', async () => {
        const publish = vi.fn();
        setupStandardFetch(makeTask(), makeProcess({ metadata: { workspaceId: 'ws-stored', mode: 'ask' } }));
        render(<Wrap><ChatDetail taskId="task-1" hideHeader onHeaderMetadataChange={publish} /></Wrap>);
        await waitFor(() => expect(publish.mock.calls.at(-1)?.[0]?.toolInventoryTarget).toBeDefined());
        const target = publish.mock.calls.at(-1)![0].toolInventoryTarget;
        expect(target.workspaceId).toBe('ws-stored');
        expect(target.processId).toBe('proc-1');
        expect(inventoryReads()).toHaveLength(0);
        await target.client.processes.getToolInventory(target.processId, { workspace: target.workspaceId });
        expect(String(inventoryReads()[0][0])).toContain('/processes/proc-1/tool-inventory?workspace=ws-stored');
    });

    it('keeps group member reads on the scoped server despite conflicting source props', async () => {
        const owner = { workspaceId: 'ws-member', selectionId: 'remote:server-a:ws-member', baseUrl: 'https://owner.example.test' };
        setupStandardFetch(makeTask(), makeProcess({ metadata: { workspaceId: 'ws-member' } }));
        render(<Wrap><WorkspaceOwnerContext.Provider value={owner}>
            <ChatDetail taskId="task-1" workspaceId="ws-member" sourceSelectionId="remote:server-b:ws-member" sourceBaseUrl="https://other.example.test" />
        </WorkspaceOwnerContext.Provider></Wrap>);
        await waitFor(() => expect(screen.getByTestId('inspect-tools')).toBeTruthy());
        fireEvent.click(screen.getByTestId('inspect-tools'));
        await waitFor(() => expect(inventoryReads()).toHaveLength(1));
        expect(String(inventoryReads()[0][0])).toBe(`${owner.baseUrl}/api/processes/proc-1/tool-inventory?workspace=ws-member`);
    });

    it('decodes remote clone selections and refreshes the exact client after route replacement', async () => {
        const selection = 'remote:server:ws-member';
        registerCloneBaseUrls([{ cloneKey: selection, workspaceId: 'ws-member', baseUrl: 'https://first.example.test' }]);
        setupStandardFetch(makeTask(), makeProcess());
        const view = render(<Wrap><ChatDetail taskId="task-1" workspaceId={selection} /></Wrap>);
        await waitFor(() => expect(screen.getByTestId('inspect-tools')).toBeTruthy());
        fireEvent.click(screen.getByTestId('inspect-tools'));
        await waitFor(() => expect(inventoryReads()).toHaveLength(1));
        expect(String(inventoryReads()[0][0])).toBe('https://first.example.test/api/processes/proc-1/tool-inventory?workspace=ws-member');
        act(() => registerCloneBaseUrls([{ cloneKey: selection, workspaceId: 'ws-member', baseUrl: 'https://second.example.test' }]));
        view.rerender(<Wrap><ChatDetail taskId="task-1" workspaceId={selection} /></Wrap>);
        await waitFor(() => expect(screen.getByTestId('inspect-tools')).toBeTruthy());
        fireEvent.click(screen.getByTestId('inspect-tools'));
        await waitFor(() => expect(inventoryReads()).toHaveLength(2));
        expect(String(inventoryReads()[1][0])).toBe('https://second.example.test/api/processes/proc-1/tool-inventory?workspace=ws-member');
    });

    it('withdraws the loaded target while another owner with equal IDs hydrates', async () => {
        const publish = vi.fn();
        setupStandardFetch(makeTask(), makeProcess({ metadata: { workspaceId: 'ws-member' } }));
        const view = render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-member" sourceSelectionId="remote:first:ws-member"
            sourceBaseUrl="https://first.example.test" hideHeader onHeaderMetadataChange={publish} /></Wrap>);
        await waitFor(() => expect(publish.mock.calls.at(-1)?.[0]?.toolInventoryTarget).toBeDefined());
        publish.mockClear();
        const previousFetch = fetchMock.getMockImplementation()!;
        fetchMock.mockImplementation((url, init) => String(url).startsWith('https://second.example.test')
            ? new Promise(() => {}) : previousFetch(url, init));
        view.rerender(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-member" sourceSelectionId="remote:second:ws-member"
            sourceBaseUrl="https://second.example.test" hideHeader onHeaderMetadataChange={publish} /></Wrap>);
        await act(async () => {});
        expect(publish.mock.calls.length).toBeGreaterThan(0);
        expect(publish.mock.calls.some(([meta]) => meta?.toolInventoryTarget)).toBe(false);
        expect(inventoryReads()).toHaveLength(0);
    });

    it('omits targets for unresolved remote owners and unknown workspaces', async () => {
        setupStandardFetch();
        const publish = vi.fn();
        const view = render(<Wrap><ChatDetail taskId="task-1" hideHeader onHeaderMetadataChange={publish} /></Wrap>);
        await waitFor(() => expect(publish.mock.calls.at(-1)?.[0]?.turnsCount).toBe(2));
        expect(publish.mock.calls.at(-1)?.[0]?.toolInventoryTarget).toBeUndefined();
        view.rerender(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-member" sourceSelectionId="remote:missing:ws-member" hideHeader onHeaderMetadataChange={publish} /></Wrap>);
        await act(async () => {});
        expect(publish.mock.calls.filter(([meta]) => meta?.toolInventoryTarget)).toHaveLength(0);
        expect(inventoryReads()).toHaveLength(0);
    });
});

// ── Per-conversation follow-up effort tier (AC-02 read-back, AC-03 persist) ──
//
// The follow-up after-tier is remembered per conversation in
// `process.metadata.afterEffortTier` (not the workspace-global localStorage key).
// These tests drive the real EffortTierSelector inside the real FollowUpInputArea,
// so they exercise the init read-back + the PATCH-on-change end-to-end through the
// fetch mock and localStorage.
describe('ChatDetail — per-conversation after effort tier', () => {
    // All three tiers configured so a seeded selection is never coerced to the
    // first configured tier by the resolveEffectiveTier effect.
    const CONFIGURED_TIERS = {
        low: { model: 'model-low', reasoningEffort: 'low' },
        medium: { model: 'model-medium', reasoningEffort: '' },
        high: { model: 'model-high', reasoningEffort: 'high' },
    };

    function enableTierMode() {
        mockState.effortLevelsEnabled = true;
        mockState.effortTiers = { ...CONFIGURED_TIERS };
    }

    function selectorTier(): string | null {
        return screen.getByTestId('follow-up-effort-tier-selector').getAttribute('data-tier-value');
    }

    it('AC-02: initializes the selector from the conversation\'s metadata.afterEffortTier', async () => {
        enableTierMode();
        const task = makeTask({ status: 'completed', processId: 'proc-1' });
        const proc = makeProcess({ metadata: { sessionId: 'sess-1', afterEffortTier: 'high' } });
        setupStandardFetch(task, proc);

        render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-1" /></Wrap>);

        await waitFor(() => expect(selectorTier()).toBe('high'));
    });

    it('AC-02: falls back to the workspace-global localStorage value when no per-conversation seed exists', async () => {
        enableTierMode();
        localStorage.setItem('coc:effort-tier:ws-1', 'low');
        const task = makeTask({ status: 'completed', processId: 'proc-1' });
        const proc = makeProcess({ metadata: { sessionId: 'sess-1' } }); // no afterEffortTier
        setupStandardFetch(task, proc);

        render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-1" /></Wrap>);

        await waitFor(() => expect(selectorTier()).toBe('low'));
    });

    it('AC-02: falls back to medium when neither a seed nor a localStorage value exists', async () => {
        enableTierMode();
        const task = makeTask({ status: 'completed', processId: 'proc-1' });
        const proc = makeProcess({ metadata: { sessionId: 'sess-1' } });
        setupStandardFetch(task, proc);

        render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-1" /></Wrap>);

        await waitFor(() => expect(screen.getByTestId('follow-up-effort-tier-selector')).toBeTruthy());
        expect(selectorTier()).toBe('medium');
    });

    it('AC-03: persists a tier change via PATCH metadataPatch.set.afterEffortTier and does NOT write the workspace localStorage key', async () => {
        enableTierMode();
        const task = makeTask({ status: 'completed', processId: 'proc-1' });
        const proc = makeProcess({ metadata: { sessionId: 'sess-1', afterEffortTier: 'high' } });
        setupStandardFetch(task, proc);

        render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-1" /></Wrap>);
        await waitFor(() => expect(selectorTier()).toBe('high'));

        // Open the tier dropdown and pick "low".
        fireEvent.click(screen.getByTestId('effort-tier-trigger-btn'));
        fireEvent.click(screen.getByTestId('effort-tier-option-low'));

        // UI updates immediately (optimistic).
        await waitFor(() => expect(selectorTier()).toBe('low'));

        // Persisted per conversation via PATCH /api/processes/proc-1.
        await waitFor(() => {
            const patchCall = fetchMock.mock.calls.find(([url, init]: any) =>
                typeof url === 'string' && url.includes('/processes/proc-1') && init?.method === 'PATCH');
            expect(patchCall).toBeTruthy();
            const body = JSON.parse((patchCall as any[])[1].body);
            expect(body.metadataPatch.set.afterEffortTier).toBe('low');
        });

        // The workspace-global key is NOT written from ChatDetail anymore — the
        // change must not leak into other chats in the workspace.
        expect(localStorage.getItem('coc:effort-tier:ws-1')).toBeNull();
    });

    function findPatchBodies(): any[] {
        return fetchMock.mock.calls
            .filter(([url, init]: any) => typeof url === 'string' && url.includes('/processes/proc-1') && init?.method === 'PATCH')
            .map(([, init]: any) => JSON.parse(init.body));
    }

    it('restores a custom model from metadata.afterCustomModelEffort and shows it in the chip', async () => {
        enableTierMode();
        mockState.models = [{ id: 'model-x', name: 'Model X', tokenLimit: 1, enabled: true, supportedReasoningEfforts: ['low', 'high'] }];
        const task = makeTask({ status: 'completed', processId: 'proc-1' });
        const proc = makeProcess({ metadata: { sessionId: 'sess-1', afterCustomModelEffort: { model: 'model-x', reasoningEffort: 'high' } } });
        setupStandardFetch(task, proc);

        render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-1" /></Wrap>);

        await waitFor(() => expect(screen.getByTestId('effort-tier-label').textContent).toBe('✎ Model X · High'));
    });

    it('persists a custom pick per conversation and clears it when a tier is picked', async () => {
        enableTierMode();
        mockState.models = [{ id: 'model-x', name: 'Model X', tokenLimit: 1, enabled: true, supportedReasoningEfforts: ['low', 'high'] }];
        const task = makeTask({ status: 'completed', processId: 'proc-1' });
        const proc = makeProcess({ metadata: { sessionId: 'sess-1', afterEffortTier: 'high' } });
        setupStandardFetch(task, proc);

        render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-1" /></Wrap>);
        await waitFor(() => expect(selectorTier()).toBe('high'));

        fireEvent.click(screen.getByTestId('effort-tier-trigger-btn'));
        fireEvent.click(screen.getByTestId('effort-tier-custom'));
        fireEvent.click(screen.getByTestId('effort-tier-custom-effort-low'));
        fireEvent.click(screen.getByTestId('effort-tier-custom-apply'));

        expect(screen.getByTestId('effort-tier-label').textContent).toBe('✎ Model X · Low');
        await waitFor(() => expect(findPatchBodies().some(b =>
            b.metadataPatch?.set?.afterCustomModelEffort?.model === 'model-x'
            && b.metadataPatch.set.afterCustomModelEffort.reasoningEffort === 'low')).toBe(true));

        fireEvent.click(screen.getByTestId('effort-tier-trigger-btn'));
        fireEvent.click(screen.getByTestId('effort-tier-option-medium'));

        await waitFor(() => expect(selectorTier()).toBe('medium'));
        expect(screen.getByTestId('effort-tier-trigger-btn').getAttribute('data-custom')).toBeNull();
        await waitFor(() => expect(findPatchBodies().some(b =>
            b.metadataPatch?.set?.afterEffortTier === 'medium'
            && b.metadataPatch.unset?.includes('afterCustomModelEffort'))).toBe(true));
    });
});


// ── Follow-up effort restore (classic model + effort pill) ──
//
// Reopening a chat (switching away and back remounts ChatDetail) must restore
// the effort the last turn ran with, recorded in `metadata.reasoningEffort`,
// rather than resetting the pill to Auto.
describe('ChatDetail — follow-up effort restore', () => {
    it('restores the effort pill from the conversation metadata when the chat is reopened', async () => {
        mockState.models = [{ id: 'model-x', name: 'Model X', tokenLimit: 1, enabled: true, supportedReasoningEfforts: ['low', 'medium', 'high'] }];
        const task = makeTask({ status: 'completed', processId: 'proc-1' });
        const proc = makeProcess({ metadata: { sessionId: 'sess-1', model: 'model-x', reasoningEffort: 'high' } });
        setupStandardFetch(task, proc);

        const first = render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-1" /></Wrap>);
        await waitFor(() => expect(screen.getByTestId('effort-pill-selector').getAttribute('data-effort-value')).toBe('high'));
        first.unmount();

        render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-1" /></Wrap>);
        await waitFor(() => expect(screen.getByTestId('effort-pill-selector').getAttribute('data-effort-value')).toBe('high'));
    });
});

// ============================================================================
// Chat style — per-conversation follow-up selection
// ============================================================================

describe('ChatDetail — per-conversation chat style', () => {
    function selectorStyle(): string | null {
        return screen.getByTestId('follow-up-chat-style-selector').getAttribute('data-style-value');
    }

    it('hides the Style chip when the owning server has the flag off', async () => {
        mockState.chatStyleSelectorEnabled = false;
        setupStandardFetch(
            makeTask({ status: 'completed', processId: 'proc-1' }),
            makeProcess({ metadata: { sessionId: 'sess-1', chatStyle: 'direct' } }),
        );

        render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-1" /></Wrap>);

        await waitFor(() => expect(screen.getByTestId('follow-up-attach-btn')).toBeTruthy());
        expect(screen.queryByTestId('follow-up-chat-style-selector')).toBeNull();
    });

    it.each(['default', 'human', 'direct', 'terse', 'structured'])(
        'restores %s from the conversation metadata',
        async (style) => {
            mockState.chatStyleSelectorEnabled = true;
            setupStandardFetch(
                makeTask({ status: 'completed', processId: 'proc-1' }),
                makeProcess({ metadata: { sessionId: 'sess-1', chatStyle: style } }),
            );

            render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-1" /></Wrap>);

            await waitFor(() => expect(selectorStyle()).toBe(style));
        },
    );

    it('shows Default for a conversation that has no stored style', async () => {
        mockState.chatStyleSelectorEnabled = true;
        setupStandardFetch(
            makeTask({ status: 'completed', processId: 'proc-1' }),
            makeProcess({ metadata: { sessionId: 'sess-1' } }),
        );

        render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-1" /></Wrap>);

        await waitFor(() => expect(screen.getByTestId('follow-up-chat-style-selector')).toBeTruthy());
        expect(selectorStyle()).toBe('default');
    });

    it('shows Default when the stored style is not a stable wire value', async () => {
        mockState.chatStyleSelectorEnabled = true;
        setupStandardFetch(
            makeTask({ status: 'completed', processId: 'proc-1' }),
            makeProcess({ metadata: { sessionId: 'sess-1', chatStyle: 'friendly' } }),
        );

        render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-1" /></Wrap>);

        await waitFor(() => expect(screen.getByTestId('follow-up-chat-style-selector')).toBeTruthy());
        expect(selectorStyle()).toBe('default');
    });

    it('applies a change immediately and does not revert it when the process record refreshes', async () => {
        mockState.chatStyleSelectorEnabled = true;
        setupStandardFetch(
            makeTask({ status: 'completed', processId: 'proc-1' }),
            makeProcess({ metadata: { sessionId: 'sess-1', chatStyle: 'human' } }),
        );

        render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-1" /></Wrap>);
        await waitFor(() => expect(selectorStyle()).toBe('human'));

        fireEvent.click(screen.getByTestId('chat-style-trigger-btn'));
        fireEvent.click(screen.getByTestId('chat-style-option-structured'));

        await waitFor(() => expect(selectorStyle()).toBe('structured'));
        // A later render pass driven by the same (stale) process record must not
        // clobber the pick — the user override wins over the recorded style.
        expect(selectorStyle()).toBe('structured');
    });

    // Regression: a freshly enqueued chat's first /processes/ snapshot is
    // synthesized from the queued task and can carry no chatStyle. The composer
    // must still show the conversation's style once a later snapshot (queue
    // refresh / real process record) delivers it, instead of staying on Default
    // and posting the next turn as `default`.
    function renderWithLateProcessStyle(lateStyle: string) {
        const taskId = 'queue_task-style';
        let processCalls = 0;
        const syntheticProcess = {
            id: taskId,
            type: 'chat',
            status: 'running',
            metadata: { type: 'chat', queueTaskId: 'task-style' },
            conversationTurns: [],
        };
        const realProcess = makeProcess({
            id: taskId,
            status: 'running',
            metadata: { sessionId: 'sess-style', chatStyle: lateStyle },
        });
        setupFetch({
            '/skills/all': { body: { merged: [] } },
            '/processes/': () => {
                processCalls += 1;
                const p = processCalls === 1 ? syntheticProcess : realProcess;
                return new Response(JSON.stringify({ process: p, children: [], total: 0 }), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                });
            },
            '/models': { body: [] },
        });

        const refreshRef = createRef<() => void>();
        function LateStyleHarness() {
            const { dispatch } = useQueue();
            useEffect(() => {
                (refreshRef as React.MutableRefObject<(() => void) | null>).current =
                    () => dispatch({ type: 'REFRESH_SELECTED_QUEUE_TASK' });
            }, [dispatch]);
            return <ChatDetail taskId={taskId} />;
        }
        render(<Wrap><LateStyleHarness /></Wrap>);
        return { refreshRef, processCalls: () => processCalls };
    }

    // features.defaultChatStyle — a conversation with nothing recorded seeds
    // the follow-up composer from the server-wide default instead of Default.
    it('seeds the chip from the configured server default when nothing is recorded', async () => {
        mockState.chatStyleSelectorEnabled = true;
        mockState.defaultChatStyle = 'direct';
        setupStandardFetch(
            makeTask({ status: 'completed', processId: 'proc-1' }),
            makeProcess({ metadata: { sessionId: 'sess-1' } }),
        );

        render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-1" /></Wrap>);

        await waitFor(() => expect(selectorStyle()).toBe('direct'));
    });

    it('lets the recorded style beat the configured server default', async () => {
        mockState.chatStyleSelectorEnabled = true;
        mockState.defaultChatStyle = 'direct';
        setupStandardFetch(
            makeTask({ status: 'completed', processId: 'proc-1' }),
            makeProcess({ metadata: { sessionId: 'sess-1', chatStyle: 'human' } }),
        );

        render(<Wrap><ChatDetail taskId="task-1" workspaceId="ws-1" /></Wrap>);

        await waitFor(() => expect(selectorStyle()).toBe('human'));
    });

    it('picks up the style when it only arrives on a later process snapshot', async () => {
        mockState.chatStyleSelectorEnabled = true;
        const { refreshRef } = renderWithLateProcessStyle('human');

        await waitFor(() => expect(selectorStyle()).toBe('default'));

        await act(async () => {
            refreshRef.current?.();
        });

        await waitFor(() => expect(selectorStyle()).toBe('human'));
    });

    it('keeps a user pick when a later process snapshot carries a different style', async () => {
        mockState.chatStyleSelectorEnabled = true;
        const { refreshRef } = renderWithLateProcessStyle('human');

        await waitFor(() => expect(selectorStyle()).toBe('default'));

        fireEvent.click(screen.getByTestId('chat-style-trigger-btn'));
        fireEvent.click(screen.getByTestId('chat-style-option-structured'));
        await waitFor(() => expect(selectorStyle()).toBe('structured'));

        await act(async () => {
            refreshRef.current?.();
        });

        await waitFor(() => expect(selectorStyle()).toBe('structured'));
        expect(selectorStyle()).toBe('structured');
    });
});


describe('ChatDetail context-popover manual compaction', () => {
    it.each([
        { provider: 'copilot', state: 'completed', readOnly: false, disabled: false },
        { provider: 'claude', state: 'completed', readOnly: false, disabled: false },
        { provider: 'codex', state: 'completed', readOnly: false, disabled: false },
        { provider: 'opencode', state: 'completed', readOnly: false, disabled: true },
        { provider: 'copilot', state: 'queued', readOnly: false, disabled: true },
        { provider: 'copilot', state: 'running', readOnly: false, disabled: true },
        { provider: 'copilot', state: 'completed', readOnly: true, disabled: true },
    ])('uses shared action and restrictions: %j', async ({ provider, state, readOnly, disabled }) => {
        const owner = { workspaceId: 'ws-member', selectionId: 'remote:owner:ws-member', baseUrl: 'https://owner.example.test' };
        setupStandardFetch(makeTask(), makeProcess({
            currentTokens: 150_000, tokenLimit: 922_000,
            metadata: { mode: 'sentinel', sessionId: 'session', provider, compaction: { state } },
        }));
        render(<Wrap><WorkspaceOwnerContext.Provider value={owner}>
            <ChatDetail taskId="task-1" workspaceId="ws-member" sourceSelectionId={owner.selectionId} readOnly={readOnly} />
        </WorkspaceOwnerContext.Provider></Wrap>);
        if (readOnly) {
            await waitFor(() => expect((globalThis as any).__useSendMessage_opts.compactDisabled).toBe(true));
            expect(screen.queryByRole('button', { name: 'Compact now' })).toBeNull();
            return;
        }
        await waitFor(() => expect(screen.getAllByRole('button', { name: /Context window/ }).length).toBeGreaterThan(0));
        fireEvent.click(screen.getAllByRole('button', { name: /Context window/ })[0]);
        const button = await screen.findByRole('button', { name: 'Compact now' }) as HTMLButtonElement;
        expect(button.disabled).toBe(disabled);
        const options = (globalThis as any).__useSendMessage_opts;
        expect(options.compactClient).toBe(getCocClientFor(owner.baseUrl));
        expect(options.owningWorkspaceId).toBe(owner.workspaceId);
        fireEvent.click(button);
        expect(mockState.compactNow).toHaveBeenCalledTimes(disabled ? 0 : 1);
        expect(mockState.sendFollowUp).not.toHaveBeenCalled();
    });
});


describe('ChatDetail Sentinel response navigation', () => {
    it.each([
        { mode: 'sentinel', payloadMode: 'sentinel', remote: false, archived: false },
        { mode: 'sentinel', payloadMode: 'ask', remote: true, archived: false },
        { mode: 'ask', payloadMode: 'sentinel', remote: false, archived: false },
        { mode: 'sentinel', payloadMode: 'sentinel', remote: false, archived: true },
    ])('uses the loaded conversation owner and mode (%j)', async ({ mode, payloadMode, remote, archived }) => {
        const owner = { workspaceId: 'ws-1', selectionId: remote ? 'remote:source:ws-1' : 'ws-1',
            baseUrl: remote ? 'https://source.example' : undefined };
        const scope = remote ? 'remote:source:group-services' : 'ws-1';
        const hash = remote ? '#repos/remote%3Asource%3Agroup-services/chats/member/ws-1/proc-1' : '#repos/ws-1/chats/proc-1';
        history.replaceState(null, '', hash);
        mockState.responseLinkHref = '#repos/ws-1/chats/chat-a';
        registerCloneBaseUrls([{ workspaceId: 'ws-1', serverId: 'source', baseUrl: 'https://source.example' }]);
        setActiveCloneForRouting('remote:source:ws-1');
        setupFetch({
            '/processes/chat-a': { body: { process: { id: 'chat-a', type: 'chat', metadata: { workspaceId: 'ws-1' } } } },
            '/queue/': { body: { task: makeTask({ archived, payload: { kind: 'chat', mode: payloadMode, workspaceId: 'ws-1' } }) } },
            '/processes/': { body: { process: makeProcess({ archived, metadata: { mode, workspaceId: 'ws-1', sessionId: 'session' } }) } },
            '/models': { body: [] },
        });
        render(<Wrap><WorkspaceOwnerContext.Provider value={owner}>
            <UnifiedPanelHostProvider host={{ workspaceId: scope, chatId: 'task-1' }}>
                <ChatDetail taskId="task-1" workspaceId="ws-1" sourceSelectionId={owner.selectionId} />
            </UnifiedPanelHostProvider>
        </WorkspaceOwnerContext.Provider></Wrap>);
        const link = await screen.findByRole('link', { name: 'Open response chat' });
        if (mode !== 'sentinel' || archived) {
            link.addEventListener('click', event => { expect(event.defaultPrevented).toBe(false); event.preventDefault(); });
            fireEvent.click(link);
            expect(getSentinelTodoExcursion()).toBeNull();
            return;
        }
        fireEvent.click(link);
        await waitFor(() => expect(getSentinelTodoExcursion()).not.toBeNull());
        expect(getSentinelTodoExcursion()?.origin).toMatchObject({
            chatId: 'task-1', scopeWorkspaceId: scope, href: hash,
            owner: { ownerWorkspaceId: 'ws-1', ownerRoutingRef: remote ? owner.selectionId : null, processId: 'proc-1' },
        });
        expect(mockState.sendFollowUp).not.toHaveBeenCalled();
    });
});
