/**
 * Integration tests for ChatDetail's right-hand surfaces after the chat-owned AI
 * canvas column was removed.
 *
 * The AI canvas is now purely a tab in the shared right panel, so these cover:
 * that no canvas rail, resize handle, or canvas column renders in the chat under
 * any entry point or retired preference; that the shared panel's canvas tab is
 * still reachable and still what an AI update opens; that source-file / note /
 * folder / whisper-diff views keep their own per-chat restore behaviour,
 * independent of any canvas preference; and that the chat publishes the composer
 * actions ("Ask AI", "Send comments") a canvas tab calls back into.
 *
 * Canvas rendering is enabled here (the main ChatDetail.test.tsx disables it),
 * so this lives in its own file with its own mock set: a stubbed CanvasPanel, a
 * controllable source-canvas hook, a captured `onCanvasUpdated` SSE callback,
 * and a fetch handler that serves `client.canvases.list` per conversation pid.
 */

/* @vitest-environment jsdom */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act, cleanup } from '@testing-library/react';
import React, { useEffect, type ReactNode } from 'react';
import { AppProvider } from '../../../src/react/contexts/AppContext';
import { QueueProvider } from '../../../src/react/contexts/QueueContext';
import { ToastProvider } from '../../../src/react/contexts/ToastContext';
import { NotificationProvider } from '../../../src/react/contexts/NotificationContext';
import { TaskProvider } from '../../../src/react/contexts/TaskContext';
import { toQueueProcessId } from '../../../src/react/utils/queue-process-id';
import { UnifiedPanelHostProvider } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelHost';
import { workspaceDockModeStorageKey, workspaceDockOpenStorageKey } from '../../../src/react/features/repo-detail/WorkspaceDockToggle';
import { readUnifiedTreeState, writeUnifiedTreeState } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelTree';
import { readUnifiedPanelState, clearUnifiedPanelState } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelStore';
import { clearUnifiedDiffSources, getUnifiedDiffSource } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedDiffSources';
import { clearUnifiedCanvasEvents } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedCanvasEvents';
import { clearUnifiedChatCanvasActions, getUnifiedChatCanvasActions } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedChatCanvasActions';
import { UnifiedCocPage } from '../../../src/react/features/repo-detail/unified-right-panel/UnifiedCocPage';
import { canvasPageResourceId } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelAddresses';
import { clearUnifiedChatChanges, getUnifiedChatChanges, getUnifiedChatChangesEntry } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedChatChanges';
import { activeTabId, closeTab, openTab, visibleTabs } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelTabsModel';
import { updateUnifiedPanelState } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelOpen';

// ── Hoisted mock state ──────────────────────────────────────────────────────

const { mockState } = vi.hoisted(() => ({
    mockState: {
        remoteGroups: [] as any[],
        sendFollowUp: vi.fn().mockResolvedValue(undefined),
        closeFollowUpStream: vi.fn(),
        onSendComplete: vi.fn(),
        stopStreaming: vi.fn(),
        handlePopOut: vi.fn(),
        handleFloat: vi.fn(),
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
        richTextFocusCalls: 0,
        // Captured SSE options so a test can fire onCanvasUpdated.
        sseOpts: null as any,
        // When set, every fetch waits on it — lets a test hold the chat in its
        // loading state and observe what the UI does meanwhile.
        holdFetch: null as Promise<void> | null,
        // Per-pid canvas descriptors served by the fetch handler for
        // `client.canvases.list`.
        canvasesByPid: {} as Record<string, Array<{ id: string; title?: string; type?: string }>>,
        sourceFiles: [] as Array<{
            fullPath: string;
            wsId: string;
            kind: 'code';
            line?: number;
            endLine?: number;
        }>,
    },
}));

// ── Module mocks (hoisted before imports) ──────────────────────────────────

// @excalidraw/excalidraw imports `roughjs/bin/rough` without a file extension,
// which Node's ESM loader cannot resolve (roughjs ships no `exports` map). The
// global setup stub is not applied to ChatDetail's transitive import graph under
// vitest 4.x, so stub it file-locally — these tests never render an Excalidraw
// canvas (CanvasPanel / source-canvas / whisper-diff are all mocked below).
vi.mock('@excalidraw/excalidraw', () => ({
    Excalidraw: () => null,
    restoreElements: (elements: unknown) => (Array.isArray(elements) ? elements : []),
    convertToExcalidrawElements: (elements: unknown) => (Array.isArray(elements) ? elements : []),
}));

// Partial mock: the Implement-plan banner mounts the launch dialog's AI
// selection hooks, which read further config getters left at their defaults.
vi.mock('../../../src/react/utils/config', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    isContainerMode: () => false,
    getApiBase: () => '/api',
    getWsPath: () => '/ws',
    getWsUrl: () => 'ws://localhost/ws',
    isRalphEnabled: () => true,
    isCronEnabled: () => false,
    isSentinelEnabled: () => false,
    getDefaultProvider: () => 'copilot' as const,
    getActiveProvider: () => 'copilot' as const,
    isEffortLevelsEnabled: () => false,
    isChatStyleSelectorEnabled: () => false,
    getDefaultChatStyle: () => 'default',
    isSessionContextAttachmentsEnabled: () => false,
    getPrewarmDebounceMs: () => 500,
    getWarmClientTtlMs: () => 300000,
    isCanvasEnabled: () => true,
    isQuickAskSidenotesEnabled: () => false,
    isChatProviderSwitchingEnabled: () => false,
    DASHBOARD_CONFIG_UPDATED_EVENT: 'coc-dashboard-config-updated',
}));

vi.mock('../../../src/react/hooks/preferences/useDisplaySettings', () => ({
    useDisplaySettings: () => ({ showReportIntent: false, toolCompactness: 0, taskCardDensity: 'compact', groupSingleLineMessages: false }),
    invalidateDisplaySettings: vi.fn(),
}));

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

vi.mock('../../../src/react/contexts/PopOutContext', () => ({
    usePopOut: () => ({
        poppedOutTasks: new Set<string>(),
        markPoppedOut: vi.fn(),
        markRestored: vi.fn(),
        postMessage: vi.fn(),
    }),
}));

vi.mock('../../../src/react/contexts/FloatingChatsContext', () => ({
    useFloatingChats: () => ({
        floatingChats: new Map(),
        floatChat: vi.fn(),
        unfloatChat: vi.fn(),
        isFloating: () => false,
    }),
}));

// useChatSSE — capture the options object so tests can fire onCanvasUpdated.
vi.mock('../../../src/react/features/chat/hooks/useChatSSE', () => ({
    useChatSSE: (opts: any) => {
        mockState.sseOpts = opts;
        return { stopStreaming: mockState.stopStreaming };
    },
}));

vi.mock('../../../src/react/features/chat/hooks/useSendMessage', () => ({
    useSendMessage: (opts: any) => {
        (globalThis as any).__useSendMessage_opts = opts;
        return {
            sendFollowUp: mockState.sendFollowUp,
            closeFollowUpStream: mockState.closeFollowUpStream,
            onSendComplete: mockState.onSendComplete,
        };
    },
}));

vi.mock('../../../src/react/queue/hooks/useQueuedTaskPoll', () => ({
    useQueuedTaskPoll: () => {},
}));

vi.mock('../../../src/react/features/chat/hooks/useChatWindowActions', () => ({
    useChatWindowActions: () => ({
        handlePopOut: mockState.handlePopOut,
        handleFloat: mockState.handleFloat,
    }),
}));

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

vi.mock('../../../src/react/hooks/ui/useBreakpoint', () => ({
    useBreakpoint: () => ({ isMobile: false, isTablet: false, isDesktop: true, breakpoint: 'desktop' as const }),
}));

vi.mock('../../../src/react/hooks/useModels', () => ({
    useModels: () => ({ models: [], loading: false, error: null, reload: vi.fn() }),
}));

vi.mock('../../../src/react/hooks/useProviderEffortTiers', () => ({
    useProviderEffortTiers: () => ({
        tiers: {},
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
                focus: () => { mockState.richTextFocusCalls++; },
            }), []);
            return R.createElement('div', {
                'data-testid': props['data-testid'] ?? 'activity-chat-input',
                contentEditable: !props.disabled,
                onKeyDown: props.onKeyDown,
                onInput: (e: any) => props.onChange?.(e.currentTarget?.textContent ?? ''),
                onPaste: props.onPaste,
            });
        }),
    };
});

vi.mock('../../../src/react/features/chat/conversation/ConversationMiniMap', () => ({
    ConversationMiniMap: () => React.createElement('div', { 'data-testid': 'conversation-minimap' }),
}));

vi.mock('../../../src/react/features/chat/conversation/ConversationTurnBubble', () => ({
    ConversationTurnBubble: (props: any) => React.createElement('div', {
        'data-testid': `turn-${props.turn?.role}`,
    }, props.turn?.content ?? ''),
}));

vi.mock('../../../src/react/features/chat/QueuedBubble', () => ({
    QueuedBubble: (props: any) => React.createElement('div', { 'data-testid': 'queued-bubble' }, props.msg?.content ?? ''),
    QueuedFollowUps: (props: any) =>
        React.createElement('div', { 'data-testid': 'queued-followups', 'data-count': props.queue?.length ?? 0 }),
}));

vi.mock('../../../src/react/features/chat/BackgroundTasksIndicator', () => ({
    BackgroundTasksIndicator: () => React.createElement('div', { 'data-testid': 'bg-tasks-indicator' }),
}));

vi.mock('../../../src/react/queue/PendingTaskInfoPanel', () => ({
    PendingTaskInfoPanel: () => React.createElement('div', { 'data-testid': 'pending-task-info-panel' }),
}));

vi.mock('../../../src/react/features/chat/conversation/ConversationMetadataPopover', () => ({
    getSessionIdFromProcess: (proc: any) => proc?.sdkSessionId ?? proc?.sessionId ?? proc?.metadata?.sessionId ?? null,
    ConversationMetadataPopover: () => React.createElement('div', { 'data-testid': 'metadata-popover' }),
}));

// CanvasPanel — stub exposing the close affordance the persistence wiring calls
// and the active canvas id (so restore tests can assert WHICH agent canvas shows).
vi.mock('../../../src/react/features/canvas/CanvasPanel', () => ({
    CanvasPanel: (props: any) => React.createElement('div', { 'data-testid': 'canvas-panel-mock', 'data-canvas-id': props.canvasId },
        React.createElement('span', {
            'data-testid': 'canvas-available-count',
            'data-count': props.availableCanvases?.length ?? 0,
        }),
        props.availableCanvases?.[1]
            ? React.createElement('button', {
                'data-testid': 'canvas-switch-second',
                onClick: () => props.onSelectCanvas?.(props.availableCanvases[1].id),
            }, 'Switch second')
            : null,
        props.onPopOut
            ? React.createElement('button', { 'data-testid': 'canvas-popout', onClick: props.onPopOut }, 'Pop out')
            : null,
        React.createElement('button', { 'data-testid': 'canvas-close', onClick: props.onClose }, 'Close'),
    ),
}));

// source-canvas — controllable hook so a test can open the docked source canvas
// (which collapses the agent canvas transiently). The dock stub surfaces the
// open file's kind + path and a close affordance so restore/clear tests can
// assert the SAME canvas comes back and that closing clears the memory.
vi.mock('../../../src/react/features/chat/source-canvas', async () => {
    const R = await import('react');
    return {
        SourceCanvasDock: (props: any) => R.createElement('div', {
            'data-testid': 'source-canvas-dock',
            'data-kind': props.fileRef?.kind ?? 'code',
            'data-path': props.fileRef?.fullPath ?? '',
            'data-ws-id': props.wsId ?? '',
            'data-line': props.fileRef?.line ?? '',
            'data-end-line': props.fileRef?.endLine ?? '',
            'data-ref-ws-id': props.fileRef?.wsId ?? '',
            'data-routing-ref': props.fileRef?.routingRef ?? '',
        },
        R.createElement('span', {
            'data-testid': 'source-canvas-candidate-count',
            'data-count': props.sourceFiles?.length ?? 0,
        }),
        props.sourceFiles?.map((sourceFile: any, index: number) => R.createElement('button', {
            key: `${sourceFile.wsId}:${sourceFile.fullPath}`,
            'data-testid': `source-canvas-candidate-${index}`,
            'data-path': sourceFile.fullPath,
            'data-ws-id': sourceFile.wsId,
            onClick: () => props.onNavigate?.(sourceFile),
        }, sourceFile.fullPath)),
        R.createElement('button', { 'data-testid': 'source-canvas-close', onClick: props.onClose }, 'Close')),
        SourceCanvasPanel: (props: any) => R.createElement('div', {
            'data-testid': 'source-canvas-panel',
            'data-path': props.fileRef?.fullPath ?? '',
        }, R.createElement('button', { 'data-testid': 'source-canvas-panel-close', onClick: props.onClose }, 'Close')),
        useSourceCanvasState: (opts: any) => {
            const [fileRef, setFileRef] = R.useState<any>(null);
            const onOpenRef = R.useRef(opts?.onOpen);
            onOpenRef.current = opts?.onOpen;
            const open = R.useCallback((ref: any) => {
                onOpenRef.current?.();
                setFileRef(ref ?? { fullPath: '/x.ts', kind: 'code' });
            }, []);
            const close = R.useCallback(() => setFileRef(null), []);
            return { open, close, isOpen: !!fileRef, fileRef };
        },
        useSourceCanvasContent: () => null,
        useSourceCanvasTree: () => null,
        useConversationSourceFiles: () => mockState.sourceFiles,
    };
});

// whisper-diff — controllable hook + dock stub mirroring source-canvas, so a
// test can open + restore the transient whisper-diff panel.
vi.mock('../../../src/react/features/chat/whisper-diff', async () => {
    const R = await import('react');
    return {
        WHISPER_DIFF_EVENT: 'coc-open-whisper-diff',
        WhisperDiffDock: (props: any) => R.createElement('div', {
            'data-testid': 'whisper-diff-dock',
            'data-path': props.state?.focusPath ?? props.state?.files?.[0]?.path ?? '',
        }, R.createElement('button', { 'data-testid': 'whisper-diff-close', onClick: props.onClose }, 'Close')),
        useWhisperDiffPanelState: (opts: any) => {
            const [ctx, setCtx] = R.useState<any>(null);
            const onOpenRef = R.useRef(opts?.onOpen);
            onOpenRef.current = opts?.onOpen;
            const open = R.useCallback((next: any) => {
                onOpenRef.current?.();
                setCtx(next);
            }, []);
            const close = R.useCallback(() => setCtx(null), []);
            return { open, close, isOpen: !!ctx, ctx };
        },
        useWhisperDiffState: (ctx: any) => ctx,
    };
});

// Path resolution for a clicked source link reads the workspace list (with
// remote clones folded in); AppProvider fetches it, so pin a known root here
// rather than driving the reducer from a test.
vi.mock('../../../src/react/repos/workspacesWithRemote', () => ({
    useWorkspacesWithRemote: () => [{ id: 'ws-1', name: 'main-repo', rootPath: '/repos/main' }],
    useWorkspacesWithRemoteOptional: () => [{ id: 'ws-1', name: 'main-repo', rootPath: '/repos/main' }],
    withRemoteWorkspaces: (w: any[]) => w,
}));

// Remote projects (repo groups) the dashboard aggregated, for project file links.
vi.mock('../../../src/react/repos/remoteWorkspaceAggregation', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../src/react/repos/remoteWorkspaceAggregation')>()),
    getRemoteGroupWorkspacesSnapshot: () => mockState.remoteGroups,
}));

// Now import the component under test (after mocks)
import { ChatDetail } from '../../../src/react/features/chat/ChatDetail';
import { HISTORY_STEP_KEY } from '../../../src/react/hooks/ui/useHistoryStep';

// ── Helpers ─────────────────────────────────────────────────────────────────

const WS_ID = 'ws-1';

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

function jsonResponse(body: any): Response {
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

beforeEach(() => {
    localStorage.clear();
    mockState.canvasesByPid = {};
    mockState.sourceFiles = [];
    mockState.remoteGroups = [];
    mockState.sseOpts = null;
    mockState.holdFetch = null;
    fetchMock = vi.fn(async (url: string) => {
        if (mockState.holdFetch) await mockState.holdFetch;
        const urlStr = typeof url === 'string' ? url : '';
        if (urlStr.includes('/canvases')) {
            const pid = new URL(urlStr, 'http://x').searchParams.get('processId') ?? '';
            return jsonResponse({ canvases: mockState.canvasesByPid[pid] ?? [] });
        }
        if (urlStr.includes('/skills/all')) {
            return jsonResponse({ merged: [] });
        }
        return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    Element.prototype.scrollIntoView = vi.fn();
    mockState.sendFollowUp.mockReset().mockResolvedValue(undefined);
    mockState.stopStreaming.mockReset();
});

afterEach(() => {
    // Unmount mounted trees between tests. @testing-library/react's auto-cleanup
    // is not registered under this vitest version, so without this each test's
    // ChatDetail lingers in the DOM and `getByTestId` matches stale duplicates.
    cleanup();
    vi.restoreAllMocks();
    delete (globalThis as any).__useSendMessage_opts;
});

/** The conversation identity ChatDetail keys the canvas off of (task unloaded). */
function pidFor(taskId: string): string {
    return toQueueProcessId(taskId);
}

function renderChat(taskId: string) {
    return render(<Wrap><ChatDetail taskId={taskId} workspaceId={WS_ID} /></Wrap>);
}

function rerenderChat(rerender: (ui: React.ReactElement) => void, taskId: string) {
    rerender(<Wrap><ChatDetail taskId={taskId} workspaceId={WS_ID} /></Wrap>);
}

/**
 * The same chat, but rendered under a unified right panel that is showing
 * `hostChatId`'s tabs — what `RepoDetail` / `RepoGroupView` publish with the
 * flag on. Defaults to hosting the rendered chat itself.
 */
function renderHostedChat(taskId: string, hostChatId: string | null = taskId, panelWorkspaceId = WS_ID) {
    return render(
        <Wrap>
            <UnifiedPanelHostProvider host={{ workspaceId: panelWorkspaceId, chatId: hostChatId }}>
                <ChatDetail taskId={taskId} workspaceId={WS_ID} />
            </UnifiedPanelHostProvider>
        </Wrap>,
    );
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe('ChatDetail — no chat-owned AI canvas column', () => {
    beforeEach(() => {
        clearUnifiedPanelState();
        clearUnifiedCanvasEvents();
    });

    /** Every artifact of the retired chat-side canvas surface. */
    function expectNoChatCanvasSurface() {
        expect(screen.queryByTestId('canvas-panel-mock')).toBeNull();
        expect(screen.queryByTestId('canvas-collapsed-rail')).toBeNull();
        expect(screen.queryByTestId('canvas-poppedout-rail')).toBeNull();
        expect(screen.queryByTestId('canvas-panel-resize-handle')).toBeNull();
        expect(screen.queryByLabelText('Open canvas')).toBeNull();
        expect(screen.queryByLabelText('Resize canvas panel')).toBeNull();
    }

    /** The retired per-chat "closed" flag, written by an older build. */
    function writeLegacyClosedFlag(taskId: string) {
        localStorage.setItem(`coc.canvasPanel.closed.${WS_ID}.${encodeURIComponent(pidFor(taskId))}`, '1');
    }

    it('renders no canvas rail or column for a chat with a linked canvas', async () => {
        mockState.canvasesByPid[pidFor('task-A')] = [{ id: 'canvas-A' }];
        renderChat('task-A');

        await screen.findByTestId('chat-explorer-toggle-btn');
        await waitFor(() => expectNoChatCanvasSurface());
    });

    it('renders nothing canvas-shaped while discovery is outstanding, nor once it lands', async () => {
        mockState.canvasesByPid[pidFor('task-A')] = [{ id: 'canvas-A' }];
        let release = () => {};
        mockState.holdFetch = new Promise<void>(resolve => { release = resolve; });

        renderChat('task-A');
        expectNoChatCanvasSurface();

        // Delayed discovery: the response lands well after first paint.
        mockState.holdFetch = null;
        act(() => { release(); });
        await waitFor(() => expect(fetchMock).toHaveBeenCalled());
        await waitFor(() => expectNoChatCanvasSurface());
    });

    it('ignores an old saved closed preference on first mount and after switching back', async () => {
        mockState.canvasesByPid[pidFor('task-A')] = [{ id: 'canvas-A' }];
        mockState.canvasesByPid[pidFor('task-B')] = [];
        writeLegacyClosedFlag('task-A');

        const { rerender } = renderChat('task-A');
        await screen.findByTestId('chat-explorer-toggle-btn');
        await waitFor(() => expectNoChatCanvasSurface());

        rerenderChat(rerender, 'task-B');
        rerenderChat(rerender, 'task-A');
        await waitFor(() => expectNoChatCanvasSurface());

        // Nothing rewrites the retired key either — it is simply inert.
        expect(localStorage.getItem(`coc.canvasPanel.closed.${WS_ID}.${encodeURIComponent(pidFor('task-A'))}`)).toBe('1');
    });

    it('ignores an old saved chat-canvas width preference, however extreme', async () => {
        mockState.canvasesByPid[pidFor('task-A')] = [{ id: 'canvas-A' }];
        localStorage.setItem(`coc.canvasPanel.width.${WS_ID}`, '4000');

        renderChat('task-A');
        await screen.findByTestId('chat-explorer-toggle-btn');
        await waitFor(() => expectNoChatCanvasSurface());
    });

    it('keeps the shared panel canvas tab reachable with the old closed preference set', async () => {
        writeLegacyClosedFlag('task-A');
        renderHostedChat('task-A');

        act(() => {
            mockState.sseOpts.onCanvasUpdated({ canvasId: 'canvas-A', title: 'Plan', revision: 1, editor: 'ai' });
        });

        // The editor is REACHABLE, not merely the rail absent: the update files a
        // coc://canvas web tab, and that page renders CanvasPanel for the canvas.
        await waitFor(() => expect(visibleTabs(readUnifiedPanelState(WS_ID), 'task-A')).toHaveLength(1));
        const tab = visibleTabs(readUnifiedPanelState(WS_ID), 'task-A')[0]!;
        expect(tab).toMatchObject({ kind: 'browser', browserUrl: 'coc://canvas/canvas-A', browserChatId: 'task-A' });
        render(
            <Wrap>
                <UnifiedCocPage
                    page={{ kind: 'canvas', canvasId: 'canvas-A', ownerWorkspaceId: tab.ownerWorkspaceId, ownerRoutingRef: tab.ownerRoutingRef, scopeWorkspaceId: WS_ID, chatId: 'task-A' }}
                    active terminalOpenRequest={0} selectItemRequest={null} onTodoSelectionChange={vi.fn()}
                />
            </Wrap>,
        );
        const panels = await screen.findAllByTestId('canvas-panel-mock');
        expect(panels.some(el => el.getAttribute('data-canvas-id') === 'canvas-A')).toBe(true);
        expect(screen.queryByTestId('canvas-collapsed-rail')).toBeNull();
    });

    it('renders no canvas column across repeated chat switches or a fresh mount', async () => {
        mockState.canvasesByPid[pidFor('task-A')] = [{ id: 'canvas-A' }];
        mockState.canvasesByPid[pidFor('task-B')] = [{ id: 'canvas-B' }];
        const first = renderChat('task-A');
        for (const id of ['task-B', 'task-A', 'task-B', 'task-A']) {
            rerenderChat(first.rerender, id);
            await waitFor(() => expectNoChatCanvasSurface());
        }
        first.unmount();

        renderChat('task-A');
        await screen.findByTestId('chat-explorer-toggle-btn');
        await waitFor(() => expectNoChatCanvasSurface());
    });

    it('opens the read-only file-tree dock (kind: dir) from the persistent header explorer toggle, and closes it on re-toggle', async () => {
        renderChat('task-A');
        // The toggle is persistent whenever a workspace is resolved.
        const toggle = await screen.findByTestId('chat-explorer-toggle-btn');
        expect(screen.queryByTestId('source-canvas-dock')).toBeNull();

        // Toggle ON → docked source canvas opens in folder (tree) mode.
        fireEvent.click(toggle);
        const dock = await screen.findByTestId('source-canvas-dock');
        expect(dock.getAttribute('data-kind')).toBe('dir');
        await waitFor(() => expect(screen.getByTestId('chat-explorer-toggle-btn').getAttribute('aria-pressed')).toBe('true'));

        // Toggle OFF → the dock closes again.
        fireEvent.click(screen.getByTestId('chat-explorer-toggle-btn'));
        await waitFor(() => expect(screen.queryByTestId('source-canvas-dock')).toBeNull());
    });

    it('opens the hosted right-panel Explorer without creating a source canvas or resource tab, then hides only the tree', async () => {
        updateUnifiedPanelState(WS_ID, prev => openTab(prev, {
            kind: 'terminal', ownerWorkspaceId: WS_ID, chatId: null,
            resourceId: 'terminal', label: 'Terminal',
        }));
        const tabsBefore = readUnifiedPanelState(WS_ID);
        renderHostedChat('task-A');
        const toggle = await screen.findByTestId('chat-explorer-toggle-btn');
        expect(toggle.getAttribute('aria-pressed')).toBe('false');

        fireEvent.click(toggle);
        await waitFor(() => expect(toggle.getAttribute('aria-pressed')).toBe('true'));
        expect(localStorage.getItem(workspaceDockOpenStorageKey(WS_ID))).toBe('1');
        expect(readUnifiedTreeState(WS_ID).open).toBe(true);
        expect(screen.queryByTestId('source-canvas-dock')).toBeNull();
        expect(readUnifiedPanelState(WS_ID)).toBe(tabsBefore);

        fireEvent.click(toggle);
        await waitFor(() => expect(toggle.getAttribute('aria-pressed')).toBe('false'));
        expect(readUnifiedTreeState(WS_ID).open).toBe(false);
        expect(localStorage.getItem(workspaceDockOpenStorageKey(WS_ID))).toBe('1');
        expect(readUnifiedPanelState(WS_ID)).toBe(tabsBefore);
    });

    it('reopens a collapsed hosted panel when Explorer mode and its tree were already selected', async () => {
        localStorage.setItem(workspaceDockModeStorageKey(WS_ID), 'explorer');
        writeUnifiedTreeState(WS_ID, { open: true, width: 220 });
        renderHostedChat('task-A');
        const toggle = await screen.findByTestId('chat-explorer-toggle-btn');
        expect(toggle.getAttribute('aria-pressed')).toBe('false');

        fireEvent.click(toggle);
        await waitFor(() => expect(toggle.getAttribute('aria-pressed')).toBe('true'));
        expect(localStorage.getItem(workspaceDockOpenStorageKey(WS_ID))).toBe('1');
        expect(readUnifiedTreeState(WS_ID).open).toBe(true);
    });

    it('switches the hosted navigator from Search to Explorer without collapsing the right panel', async () => {
        localStorage.setItem(workspaceDockOpenStorageKey(WS_ID), '1');
        localStorage.setItem(workspaceDockModeStorageKey(WS_ID), 'search');
        writeUnifiedTreeState(WS_ID, { open: true, width: 220 });
        renderHostedChat('task-A');
        const toggle = await screen.findByTestId('chat-explorer-toggle-btn');

        fireEvent.click(toggle);
        await waitFor(() => expect(toggle.getAttribute('aria-pressed')).toBe('true'));
        expect(localStorage.getItem(workspaceDockModeStorageKey(WS_ID))).toBe('explorer');
        expect(localStorage.getItem(workspaceDockOpenStorageKey(WS_ID))).toBe('1');
        expect(readUnifiedTreeState(WS_ID).open).toBe(true);
    });

    it('opens the group-scoped Explorer without changing the member workspace dock', async () => {
        const groupId = 'group-example';
        renderHostedChat('task-A', 'task-A', groupId);
        fireEvent.click(await screen.findByTestId('chat-explorer-toggle-btn'));

        await waitFor(() => expect(readUnifiedTreeState(groupId).open).toBe(true));
        expect(localStorage.getItem(workspaceDockOpenStorageKey(groupId))).toBe('1');
        expect(readUnifiedTreeState(WS_ID).open).toBe(false);
        expect(localStorage.getItem(workspaceDockOpenStorageKey(WS_ID))).toBeNull();
    });

    it('keeps the source-canvas fallback when the panel hosts a different chat', async () => {
        renderHostedChat('task-A', 'task-B');
        fireEvent.click(await screen.findByTestId('chat-explorer-toggle-btn'));

        expect((await screen.findByTestId('source-canvas-dock')).getAttribute('data-kind')).toBe('dir');
        expect(localStorage.getItem(workspaceDockOpenStorageKey(WS_ID))).toBeNull();
    });

    it('replaces the active source canvas from its conversation candidates and preserves the selected workspace', async () => {
        mockState.sourceFiles = [
            { fullPath: '/remote/src/newer.ts', wsId: 'remote-ws', kind: 'code', line: 21, endLine: 24 },
            { fullPath: '/local/src/older.ts', wsId: WS_ID, kind: 'code', line: 3 },
        ];
        renderChat('task-A');

        act(() => {
            window.dispatchEvent(new CustomEvent('coc-open-source-canvas', {
                detail: { filePath: '/local/src/older.ts', wsId: WS_ID, line: 3 },
            }));
        });

        await waitFor(() => expect(screen.getByTestId('source-canvas-dock')).toBeTruthy());
        expect(screen.getByTestId('source-canvas-candidate-count').getAttribute('data-count')).toBe('2');

        fireEvent.click(screen.getByTestId('source-canvas-candidate-0'));

        await waitFor(() => {
            const dock = screen.getByTestId('source-canvas-dock');
            expect(dock.getAttribute('data-path')).toBe('/remote/src/newer.ts');
            expect(dock.getAttribute('data-ws-id')).toBe('remote-ws');
            expect(dock.getAttribute('data-line')).toBe('21');
            expect(dock.getAttribute('data-end-line')).toBe('24');
        });
    });
});

describe('ChatDetail — whisper diff entry point with the unified right panel (AC-04)', () => {
    beforeEach(() => {
        clearUnifiedPanelState();
        clearUnifiedDiffSources();
    });

    function dispatchWhisperDiff(path: string) {
        act(() => {
            window.dispatchEvent(new CustomEvent('coc-open-whisper-diff', {
                detail: { files: [{ path }], toolCalls: [], commits: [], focusPath: path },
            }));
        });
    }

    it('files a diff tab in the hosting panel instead of opening the chat\u2019s own column', async () => {
        renderHostedChat('task-A');
        dispatchWhisperDiff('a.ts');

        // The competing sibling column must not appear — one right-side surface.
        await waitFor(() => {
            const tabs = visibleTabs(readUnifiedPanelState(WS_ID), 'task-A');
            expect(tabs.map(t => t.kind)).toEqual(['diff']);
        });
        expect(screen.queryByTestId('whisper-diff-dock')).toBeNull();

        const tab = visibleTabs(readUnifiedPanelState(WS_ID), 'task-A')[0]!;
        // Owned by the clone the edited files came from, scoped to the chat that
        // produced them, and pointing at a registered (renderable) source.
        expect(tab.ownerWorkspaceId).toBe(WS_ID);
        expect(tab.chatId).toBe('task-A');
        expect(tab.label).toBe('1 file changed');
        expect(getUnifiedDiffSource(tab.resourceId)?.ctx.focusPath).toBe('a.ts');
    });

    it('keeps the chat\u2019s own column when the panel is showing another chat', async () => {
        // A background chat's diff would be filed under a tab set the panel is
        // not displaying, so it must not be rerouted into an invisible tab.
        renderHostedChat('task-A', 'task-B');
        dispatchWhisperDiff('a.ts');

        await waitFor(() => expect(screen.getByTestId('whisper-diff-dock')).toBeTruthy());
        expect(visibleTabs(readUnifiedPanelState(WS_ID), 'task-A')).toEqual([]);
        expect(visibleTabs(readUnifiedPanelState(WS_ID), 'task-B')).toEqual([]);
    });

    it('keeps the chat\u2019s own column with no panel hosting it at all', async () => {
        renderChat('task-A');
        dispatchWhisperDiff('a.ts');

        await waitFor(() => expect(screen.getByTestId('whisper-diff-dock')).toBeTruthy());
        expect(visibleTabs(readUnifiedPanelState(WS_ID), 'task-A')).toEqual([]);
    });
});

describe('ChatDetail — source-link entry point with the unified right panel (AC-04)', () => {
    beforeEach(() => {
        clearUnifiedPanelState();
    });

    function dispatchSourceLink(detail: Record<string, unknown>) {
        act(() => {
            window.dispatchEvent(new CustomEvent('coc-open-source-canvas', { detail }));
        });
    }

    it('files an editable file tab in the hosting panel instead of the docked source canvas', async () => {
        renderHostedChat('task-A');
        dispatchSourceLink({ filePath: '/repos/main/src/app.ts', wsId: WS_ID, line: 12 });

        await waitFor(() => {
            const tabs = visibleTabs(readUnifiedPanelState(WS_ID), 'task-A');
            expect(tabs.map(t => t.kind)).toEqual(['file']);
        });

        // One right-side surface: the chat's own column must not also appear.
        expect(screen.queryByTestId('source-canvas-dock')).toBeNull();

        const tab = visibleTabs(readUnifiedPanelState(WS_ID), 'task-A')[0]!;
        expect(tab.ownerWorkspaceId).toBe(WS_ID);
        expect(tab.chatId).toBe('task-A');
        expect(tab.resourceId).toBe('src/app.ts');
        expect(tab.line).toBe(12);
        expect(tab).not.toHaveProperty('readOnly');
    });

    it('opens HTML View source as a read-only right-panel tab', async () => {
        renderHostedChat('task-A');
        dispatchSourceLink({
            filePath: '/repos/main/pages/demo.html',
            wsId: WS_ID,
            forceSourceViewer: true,
        });
        await waitFor(() => expect(visibleTabs(readUnifiedPanelState(WS_ID), 'task-A')[0]?.resourceId)
            .toBe('__workspace_preview__:/repos/main/pages/demo.html'));
        expect(screen.queryByTestId('source-canvas-dock')).toBeNull();
    });

    it('files a note ref as an editable, workspace-owned note tab', async () => {
        renderHostedChat('task-A');
        dispatchSourceLink({ filePath: '/repos/main/notes/n.md', wsId: WS_ID, kind: 'note', line: 3 });

        await waitFor(() => {
            const tabs = visibleTabs(readUnifiedPanelState(WS_ID), 'task-A');
            expect(tabs.map(t => t.kind)).toEqual(['note']);
        });
        expect(screen.queryByTestId('source-canvas-dock')).toBeNull();

        const tab = visibleTabs(readUnifiedPanelState(WS_ID), 'task-A')[0]!;
        // Workspace-owned, so it survives a chat switch, and editable: a plan
        // note reached through a link keeps the capability the docked editor had.
        expect(tab.chatId).toBeNull();
        expect(tab).not.toHaveProperty('readOnly');
        expect(tab.ownerWorkspaceId).toBe(WS_ID);
        expect(tab.resourceId).toBe('auto||/repos/main/notes/n.md');
        expect(tab.line).toBe(3);
    });

    it('selects the latest clicked note, including one that is already open', async () => {
        // Regression: note tabs are workspace-owned, and the open used to record
        // its active id for the workspace scope only, so a hosted chat kept the
        // first note on screen when a second plan link was clicked.
        renderHostedChat('task-A');
        const activeResource = () => {
            const state = readUnifiedPanelState(WS_ID);
            return visibleTabs(state, 'task-A').find(tab => tab.id === activeTabId(state, 'task-A'))?.resourceId;
        };
        const first = { filePath: '/repos/main/notes/139.plan.md', wsId: WS_ID, kind: 'note', chatId: 'task-A' };
        const second = { filePath: '/repos/main/notes/140.plan.md', wsId: WS_ID, kind: 'note', chatId: 'task-A' };

        dispatchSourceLink(first);
        await waitFor(() => expect(activeResource()).toBe('auto||/repos/main/notes/139.plan.md'));
        dispatchSourceLink(second);
        await waitFor(() => expect(activeResource()).toBe('auto||/repos/main/notes/140.plan.md'));
        dispatchSourceLink(first);
        await waitFor(() => expect(activeResource()).toBe('auto||/repos/main/notes/139.plan.md'));
        expect(visibleTabs(readUnifiedPanelState(WS_ID), 'task-A')).toHaveLength(2);
    });

    it('lets a later note click win over an earlier link that is still resolving', async () => {
        renderHostedChat('task-A');
        let finish: (value: Response) => void = () => {};
        fetchMock.mockImplementation(async (url: string) => url.includes('/files/preview')
            ? new Promise<Response>(resolve => { finish = resolve; })
            : jsonResponse({}));
        const listener = vi.fn();
        window.addEventListener('coc-open-panel-directory', listener);
        try {
            dispatchSourceLink({ filePath: '/repos/main/src', wsId: WS_ID, kind: 'dir', chatId: 'task-A' });
            await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/files/preview'))).toBe(true));
            dispatchSourceLink({ filePath: '/repos/main/notes/140.plan.md', wsId: WS_ID, kind: 'note', chatId: 'task-A' });
            await waitFor(() => {
                const state = readUnifiedPanelState(WS_ID);
                expect(activeTabId(state, 'task-A')).toBe(visibleTabs(state, 'task-A')[0]?.id);
                expect(visibleTabs(state, 'task-A')[0]?.resourceId).toBe('auto||/repos/main/notes/140.plan.md');
            });
            await act(async () => finish(jsonResponse({ type: 'directory', path: '/repos/main/src', resolvedWorkspaceId: WS_ID })));
            expect(listener).not.toHaveBeenCalled();
        } finally {
            window.removeEventListener('coc-open-panel-directory', listener);
        }
    });

    it('routes folders to the hosted Explorer and outside-root files to read-only tabs', async () => {
        renderHostedChat('task-A');
        fetchMock.mockImplementation(async (url: string) => url.includes('/files/preview')
            ? jsonResponse({ type: 'directory', path: '/repos/main/src', resolvedWorkspaceId: WS_ID })
            : jsonResponse({}));
        const directoryEvents: CustomEvent[] = [];
        const listener = (event: Event) => {
            const custom = event as CustomEvent;
            custom.detail.handled = true;
            directoryEvents.push(custom);
        };
        window.addEventListener('coc-open-panel-directory', listener);
        try {
            dispatchSourceLink({ filePath: '/repos/main/src', wsId: WS_ID, kind: 'dir' });
            await waitFor(() => expect(directoryEvents).toHaveLength(1));
            expect(directoryEvents[0].detail).toMatchObject({ scopeWorkspaceId: WS_ID, chatId: 'task-A', path: 'src' });
            expect(screen.queryByTestId('source-canvas-dock')).toBeNull();
            dispatchSourceLink({ filePath: '/elsewhere/src/a.ts', wsId: WS_ID });
            await waitFor(() => expect(visibleTabs(readUnifiedPanelState(WS_ID), 'task-A')[0]?.resourceId)
                .toBe('__workspace_preview__:/elsewhere/src/a.ts'));
            expect(screen.queryByTestId('source-canvas-dock')).toBeNull();
        } finally {
            window.removeEventListener('coc-open-panel-directory', listener);
        }
    });

    it.each(['plot.png', 'data.csv'])('opens outside-root %s only once in the right panel', async name => {
        renderHostedChat('task-A');
        dispatchSourceLink({ filePath: `/outputs/${name}`, wsId: WS_ID, chatId: 'task-A' });
        await waitFor(() => expect(visibleTabs(readUnifiedPanelState(WS_ID), 'task-A')).toHaveLength(1));
        dispatchSourceLink({ filePath: `/outputs/${name}`, wsId: WS_ID, chatId: 'task-A' });
        await waitFor(() => expect(visibleTabs(readUnifiedPanelState(WS_ID), 'task-A')).toHaveLength(1));
        expect(screen.queryByTestId('source-canvas-dock')).toBeNull();
    });

    it('ignores events originating in another chat', async () => {
        renderHostedChat('task-A');
        dispatchSourceLink({ filePath: '/outputs/data.csv', wsId: WS_ID, chatId: 'task-B' });
        await act(async () => {});
        expect(visibleTabs(readUnifiedPanelState(WS_ID), 'task-A')).toHaveLength(0);
        expect(screen.queryByTestId('source-canvas-dock')).toBeNull();
    });

    it('does not publish a late folder resolution after the selected chat changes', async () => {
        const { rerender } = renderHostedChat('task-A');
        let finish: (value: Response) => void = () => {};
        fetchMock.mockImplementation(async (url: string) => url.includes('/files/preview')
            ? new Promise<Response>(resolve => { finish = resolve; })
            : jsonResponse({}));
        const listener = vi.fn();
        window.addEventListener('coc-open-panel-directory', listener);
        try {
            dispatchSourceLink({ filePath: '/repos/main/src', wsId: WS_ID, kind: 'dir', chatId: 'task-A' });
            await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/files/preview'))).toBe(true));
            rerender(<Wrap><UnifiedPanelHostProvider host={{ workspaceId: WS_ID, chatId: 'task-B' }}>
                <ChatDetail taskId="task-A" workspaceId={WS_ID} />
            </UnifiedPanelHostProvider></Wrap>);
            await act(async () => finish(jsonResponse({ type: 'directory', path: '/repos/main/src', resolvedWorkspaceId: WS_ID })));
            expect(listener).not.toHaveBeenCalled();
            expect(visibleTabs(readUnifiedPanelState(WS_ID), 'task-B')).toHaveLength(0);
        } finally {
            window.removeEventListener('coc-open-panel-directory', listener);
        }
    });

    it('keeps the chat’s own column when the panel is showing another chat', async () => {
        renderHostedChat('task-A', 'task-B');
        dispatchSourceLink({ filePath: '/repos/main/src/app.ts', wsId: WS_ID });

        await waitFor(() => expect(screen.getByTestId('source-canvas-dock')).toBeTruthy());
        expect(visibleTabs(readUnifiedPanelState(WS_ID), 'task-A')).toEqual([]);
        expect(visibleTabs(readUnifiedPanelState(WS_ID), 'task-B')).toEqual([]);
    });

    it('keeps the chat’s own column with no panel hosting it at all', async () => {
        renderChat('task-A');
        dispatchSourceLink({ filePath: '/repos/main/src/app.ts', wsId: WS_ID });

        await waitFor(() => expect(screen.getByTestId('source-canvas-dock')).toBeTruthy());
        expect(visibleTabs(readUnifiedPanelState(WS_ID), 'task-A')).toEqual([]);
    });

    it('opens a file over the conversation in a panel thread, with back to the thread and Open beside', async () => {
        render(<Wrap><ChatDetail taskId="task-A" workspaceId={WS_ID} fileLinksCover /></Wrap>);
        dispatchSourceLink({ filePath: '/repos/main/src/app.ts', wsId: WS_ID });

        await waitFor(() => expect(screen.getByTestId('chat-file-step')).toBeTruthy());
        expect(screen.getByTestId('source-canvas-panel').getAttribute('data-path')).toBe('/repos/main/src/app.ts');
        // Covers the chat instead of splitting it; the conversation stays mounted underneath.
        expect(screen.queryByTestId('source-canvas-dock')).toBeNull();
        expect(screen.getByTestId('activity-chat-detail')).toBeTruthy();

        fireEvent.click(screen.getByTestId('chat-file-step-back'));
        expect(screen.queryByTestId('chat-file-step')).toBeNull();
        expect(screen.queryByTestId('source-canvas-dock')).toBeNull();
        await settleHistory();

        dispatchSourceLink({ filePath: '/repos/main/src/app.ts', wsId: WS_ID });
        await waitFor(() => expect(screen.getByTestId('chat-file-step')).toBeTruthy());
        fireEvent.click(screen.getByTestId('chat-file-step-beside'));
        expect(screen.queryByTestId('chat-file-step')).toBeNull();
        await settleHistory();
        expect(screen.getByTestId('source-canvas-dock').getAttribute('data-path')).toBe('/repos/main/src/app.ts');

        // Closing the side column resets the choice: the next link covers again.
        fireEvent.click(screen.getByTestId('source-canvas-close'));
        dispatchSourceLink({ filePath: '/repos/main/src/b.ts', wsId: WS_ID });
        await waitFor(() => expect(screen.getByTestId('chat-file-step')).toBeTruthy());

        // Escape and browser Back dismiss the file, not the thread under it.
        fireEvent.keyDown(window, { key: 'Escape' });
        expect(screen.queryByTestId('chat-file-step')).toBeNull();
        await settleHistory();
        dispatchSourceLink({ filePath: '/repos/main/src/b.ts', wsId: WS_ID });
        await waitFor(() => expect(screen.getByTestId('chat-file-step')).toBeTruthy());
        await waitFor(() => expect(isStepEntry()).toBe(true));
        await act(async () => { window.history.back(); });
        await waitFor(() => expect(screen.queryByTestId('chat-file-step')).toBeNull());
        expect(screen.getByTestId('activity-chat-detail')).toBeTruthy();
    });
});

/** Lets the file step drop its history entry (a timer, then an async Back), as it would between clicks. */
const isStepEntry = () => {
    const state = window.history.state as Record<string, unknown> | null;
    return !!state && typeof state === 'object' && state[HISTORY_STEP_KEY] === true;
};

/**
 * Wait until a closed file step has dropped its history entry. The drop is a
 * timer plus jsdom's async traversal, so a fixed sleep can return before the
 * popstate lands under CI load and let that late Back close the next step.
 */
async function settleHistory() {
    await waitFor(() => expect(isStepEntry()).toBe(false));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
}

describe('ChatDetail — Implement-plan path with the unified right panel', () => {
    beforeEach(() => {
        clearUnifiedPanelState();
    });

    /** Loads a finished Ask chat whose persisted plan is `planFilePath`. */
    function serveAskChatWithPlan(planFilePath: string) {
        const task = {
            id: 'task-A',
            type: 'chat',
            status: 'completed',
            processId: 'proc-A',
            payload: { kind: 'chat', mode: 'ask', prompt: 'Plan it', workingDirectory: '/repos/main' },
            metadata: { planFilePath },
        };
        const proc = {
            id: 'proc-A',
            status: 'completed',
            metadata: { mode: 'ask', planFilePath },
            conversationTurns: [
                { role: 'user', content: 'Plan it', turnIndex: 0, timeline: [] },
                { role: 'assistant', content: 'Done', turnIndex: 1, timeline: [] },
            ],
        };
        fetchMock.mockImplementation(async (url: string) => {
            const urlStr = typeof url === 'string' ? url : '';
            if (urlStr.includes('/canvases')) return jsonResponse({ canvases: [] });
            if (urlStr.includes('/skills/all')) return jsonResponse({ merged: [] });
            if (urlStr.includes('/queue/')) return jsonResponse({ task });
            if (urlStr.includes('/processes/')) return jsonResponse({ process: proc });
            return jsonResponse({});
        });
    }

    async function clickPlanPath() {
        const button = await screen.findByTestId('implement-plan-card-path');
        fireEvent.click(button);
    }

    it('opens the plan as an editable note tab in the hosting panel, not the docked canvas', async () => {
        serveAskChatWithPlan('/repos/main/plans/feature.plan.md');
        renderHostedChat('task-A');
        await clickPlanPath();

        await waitFor(() => {
            const tabs = visibleTabs(readUnifiedPanelState(WS_ID), 'task-A');
            expect(tabs.map(t => t.kind)).toEqual(['note']);
        });
        const tab = visibleTabs(readUnifiedPanelState(WS_ID), 'task-A')[0]!;
        expect(tab.ownerWorkspaceId).toBe(WS_ID);
        expect(tab.resourceId).toBe('auto||/repos/main/plans/feature.plan.md');
        expect(tab).not.toHaveProperty('readOnly');
        expect(screen.queryByTestId('source-canvas-dock')).toBeNull();
    });

    it('keeps the docked note canvas when no panel hosts the chat', async () => {
        serveAskChatWithPlan('/repos/main/plans/feature.plan.md');
        renderChat('task-A');
        await clickPlanPath();

        const dock = await screen.findByTestId('source-canvas-dock');
        expect(dock.getAttribute('data-kind')).toBe('note');
        expect(dock.getAttribute('data-path')).toBe('/repos/main/plans/feature.plan.md');
        expect(visibleTabs(readUnifiedPanelState(WS_ID), 'task-A')).toEqual([]);
    });

    it('reports an unresolved plan owner without creating a second panel', async () => {
        // The chat's source workspace is not in the resolvable list and the
        // path is outside every known root, so `noteTabInput` cannot build a tab.
        serveAskChatWithPlan('/elsewhere/feature.plan.md');
        render(
            <Wrap>
                <UnifiedPanelHostProvider host={{ workspaceId: WS_ID, chatId: 'task-A' }}>
                    <ChatDetail taskId="task-A" workspaceId="ws-unknown" />
                </UnifiedPanelHostProvider>
            </Wrap>,
        );
        await clickPlanPath();

        await screen.findByText('No workspace can open this file.');
        expect(screen.queryByTestId('source-canvas-dock')).toBeNull();
        expect(visibleTabs(readUnifiedPanelState(WS_ID), 'task-A')).toEqual([]);
    });
});

describe('ChatDetail — AI canvas updates with the unified right panel (AC-06)', () => {
    beforeEach(() => {
        clearUnifiedPanelState();
        clearUnifiedCanvasEvents();
    });

    function fireCanvasUpdate(canvasId: string, revision: number) {
        act(() => {
            mockState.sseOpts.onCanvasUpdated({ canvasId, title: 'Plan', revision, editor: 'ai' });
        });
    }

    it.each(['task-A', 'task-B'])('keeps a browser selected on late Kusto events while the panel hosts %s', async selectedChat => {
        const group = 'group-results';
        updateUnifiedPanelState(group, prev => openTab(prev, {
            kind: 'browser', ownerWorkspaceId: WS_ID, chatId: null,
            resourceId: 'browser-session', label: 'Browser', url: 'https://example.com/current',
        }));
        localStorage.setItem(workspaceDockOpenStorageKey(group), '0');
        const before = readUnifiedPanelState(group);
        const { rerender } = renderHostedChat('task-A', 'task-A', group);
        // useChatSSE holds the callback from stream creation. Change selection
        // before invoking it to cover the ref-based host check on late events.
        const callback = mockState.sseOpts.onCanvasUpdated;
        rerender(<Wrap><UnifiedPanelHostProvider host={{ workspaceId: group, chatId: selectedChat }}>
            <ChatDetail taskId="task-A" workspaceId={WS_ID} />
        </UnifiedPanelHostProvider></Wrap>);
        for (const revision of [1, 2]) {
            act(() => callback({ canvasId: 'query-result', title: 'Results', revision, editor: 'ai', canvasType: 'kusto' }));
        }
        expect(readUnifiedPanelState(group)).toBe(before);
        expect(visibleTabs(readUnifiedPanelState(WS_ID), 'task-A')).toEqual([]);
        expect(localStorage.getItem(workspaceDockOpenStorageKey(group))).toBe('0');
        expect(screen.queryByTestId('canvas-panel-mock')).toBeNull();
    });

    it('activates the canvas as a panel tab, with no canvas column in the chat', async () => {
        renderHostedChat('task-A');
        fireCanvasUpdate('canvas-A2', 1);

        await waitFor(() => {
            const tabs = visibleTabs(readUnifiedPanelState(WS_ID), 'task-A');
            expect(tabs.map(t => t.resourceId)).toEqual([canvasPageResourceId('task-A', 'canvas-A2')]);
        });
        const state = readUnifiedPanelState(WS_ID);
        const tab = visibleTabs(state, 'task-A')[0]!;
        expect(tab.browserChatId).toBe('task-A');
        expect(tab.ownerWorkspaceId).toBe(WS_ID);
        // Active, not merely present — the goal asks for activation on every
        // create and update.
        expect(state.activeByScope['task-A']).toBe(tab.id);
        // One right-side surface: the chat itself grows no canvas column.
        expect(screen.queryByTestId('canvas-panel-mock')).toBeNull();
        expect(screen.queryByTestId('canvas-collapsed-rail')).toBeNull();
    });

    it('recreates a dismissed tab on a later update, without duplicating it', async () => {
        renderHostedChat('task-A');
        fireCanvasUpdate('canvas-A2', 1);
        await waitFor(() => expect(visibleTabs(readUnifiedPanelState(WS_ID), 'task-A')).toHaveLength(1));
        const tabId = visibleTabs(readUnifiedPanelState(WS_ID), 'task-A')[0]!.id;

        act(() => { updateUnifiedPanelState(WS_ID, prev => closeTab(prev, tabId)); });
        expect(visibleTabs(readUnifiedPanelState(WS_ID), 'task-A')).toEqual([]);

        fireCanvasUpdate('canvas-A2', 2);
        await waitFor(() => {
            const tabs = visibleTabs(readUnifiedPanelState(WS_ID), 'task-A');
            expect(tabs.map(t => t.id)).toEqual([tabId]);
        });

        fireCanvasUpdate('canvas-A2', 3);
        expect(visibleTabs(readUnifiedPanelState(WS_ID), 'task-A')).toHaveLength(1);
    });

    it('opens a tab per canvas, so two linked canvases stay separately reachable', async () => {
        renderHostedChat('task-A');
        fireCanvasUpdate('canvas-A1', 1);
        fireCanvasUpdate('canvas-A2', 1);

        await waitFor(() => {
            const tabs = visibleTabs(readUnifiedPanelState(WS_ID), 'task-A');
            expect(tabs.map(t => t.resourceId)).toEqual([canvasPageResourceId('task-A', 'canvas-A1'), canvasPageResourceId('task-A', 'canvas-A2')]);
        });
        const first = visibleTabs(readUnifiedPanelState(WS_ID), 'task-A')[0]!;
        act(() => { updateUnifiedPanelState(WS_ID, prev => closeTab(prev, first.id)); });
        expect(visibleTabs(readUnifiedPanelState(WS_ID), 'task-A').map(t => t.resourceId)).toEqual([canvasPageResourceId('task-A', 'canvas-A2')]);
    });

    it('leaves the visible panel alone for a chat it is not showing', async () => {
        // A background chat's AI edit must not repoint the panel — and must not
        // grow a canvas column in the background chat either.
        renderHostedChat('task-A', 'task-B');
        fireCanvasUpdate('canvas-A2', 1);

        await waitFor(() => expect(fetchMock).toHaveBeenCalled());
        expect(visibleTabs(readUnifiedPanelState(WS_ID), 'task-A')).toEqual([]);
        expect(visibleTabs(readUnifiedPanelState(WS_ID), 'task-B')).toEqual([]);
        expect(screen.queryByTestId('canvas-panel-mock')).toBeNull();
        expect(screen.queryByTestId('canvas-collapsed-rail')).toBeNull();
    });

    it('opens nothing with no panel hosting the chat at all', async () => {
        renderChat('task-A');
        fireCanvasUpdate('canvas-A2', 1);

        await waitFor(() => expect(fetchMock).toHaveBeenCalled());
        expect(visibleTabs(readUnifiedPanelState(WS_ID), 'task-A')).toEqual([]);
        expect(screen.queryByTestId('canvas-panel-mock')).toBeNull();
        expect(screen.queryByTestId('canvas-collapsed-rail')).toBeNull();
    });
});

describe('ChatDetail — restore the open side view on chat switch', () => {
    function openSourceCanvas(detail: Record<string, unknown>) {
        act(() => {
            window.dispatchEvent(new CustomEvent('coc-open-source-canvas', { detail }));
        });
    }

    function openWhisperDiff(path: string) {
        act(() => {
            window.dispatchEvent(new CustomEvent('coc-open-whisper-diff', {
                detail: { files: [{ path }], toolCalls: [], commits: [], focusPath: path },
            }));
        });
    }

    // (a) Each view returns exactly as it was after switching away and back —
    // the core restore behaviour for source / note / folder canvases.
    it.each([
        { kind: 'code', path: '/x.ts', label: 'source-file' },
        { kind: 'note', path: '/notes/n.md', label: 'note' },
        { kind: 'dir', path: '/src', label: 'folder' },
    ])('restores a $label canvas on switch-away-and-back', async ({ kind, path }) => {
        mockState.canvasesByPid[pidFor('task-A')] = [];
        mockState.canvasesByPid[pidFor('task-B')] = [];
        const { rerender } = renderChat('task-A');

        openSourceCanvas({ filePath: path, kind });
        await waitFor(() => expect(screen.getByTestId('source-canvas-dock')).toBeTruthy());

        rerenderChat(rerender, 'task-B');
        await waitFor(() => expect(screen.queryByTestId('source-canvas-dock')).toBeNull());

        rerenderChat(rerender, 'task-A');
        await waitFor(() => expect(screen.getByTestId('source-canvas-dock')).toBeTruthy());
        const dock = screen.getByTestId('source-canvas-dock');
        expect(dock.getAttribute('data-path')).toBe(path);
        expect(dock.getAttribute('data-kind')).toBe(kind);
    });

    // The retired AI-canvas preferences must not reach these views: a chat whose
    // old flag says "canvas closed" still restores its source canvas.
    it('restores a source canvas even with the retired closed preference set', async () => {
        mockState.canvasesByPid[pidFor('task-A')] = [{ id: 'canvas-A' }];
        mockState.canvasesByPid[pidFor('task-B')] = [];
        localStorage.setItem(`coc.canvasPanel.closed.${WS_ID}.${encodeURIComponent(pidFor('task-A'))}`, '1');
        const { rerender } = renderChat('task-A');

        openSourceCanvas({ filePath: '/x.ts' });
        await waitFor(() => expect(screen.getByTestId('source-canvas-dock')).toBeTruthy());

        rerenderChat(rerender, 'task-B');
        await waitFor(() => expect(screen.queryByTestId('source-canvas-dock')).toBeNull());
        rerenderChat(rerender, 'task-A');
        await waitFor(() => expect(screen.getByTestId('source-canvas-dock')).toBeTruthy());
    });

    // (a) A whisper-diff canvas returns as it was.
    it('restores a whisper-diff canvas on switch-away-and-back', async () => {
        mockState.canvasesByPid[pidFor('task-A')] = [];
        mockState.canvasesByPid[pidFor('task-B')] = [];
        const { rerender } = renderChat('task-A');

        openWhisperDiff('a.ts');
        await waitFor(() => expect(screen.getByTestId('whisper-diff-dock')).toBeTruthy());

        rerenderChat(rerender, 'task-B');
        await waitFor(() => expect(screen.queryByTestId('whisper-diff-dock')).toBeNull());

        rerenderChat(rerender, 'task-A');
        await waitFor(() => expect(screen.getByTestId('whisper-diff-dock')).toBeTruthy());
        expect(screen.getByTestId('whisper-diff-dock').getAttribute('data-path')).toBe('a.ts');
    });

    // (b) Closing the open view clears the chat's memory → switch-back shows
    // nothing, the explicit "nothing open" state.
    it('clears memory when the open view is closed → switch-back shows nothing', async () => {
        mockState.canvasesByPid[pidFor('task-A')] = [];
        mockState.canvasesByPid[pidFor('task-B')] = [];
        const { rerender } = renderChat('task-A');

        openSourceCanvas({ filePath: '/x.ts' });
        await waitFor(() => expect(screen.getByTestId('source-canvas-dock')).toBeTruthy());

        // Deliberate close clears the per-chat open-view memory.
        fireEvent.click(screen.getByTestId('source-canvas-close'));
        await waitFor(() => expect(screen.queryByTestId('source-canvas-dock')).toBeNull());

        rerenderChat(rerender, 'task-B');
        rerenderChat(rerender, 'task-A');
        // Nothing is restored — the chat remembers "nothing open".
        await waitFor(() => expect(screen.queryByTestId('source-canvas-dock')).toBeNull());
        expect(screen.queryByTestId('whisper-diff-dock')).toBeNull();
        expect(screen.queryByTestId('canvas-panel-mock')).toBeNull();
    });

    // (c) Each chat's memory is its own: B's open view never leaks into A.
    it('keeps the remembered view isolated per conversation', async () => {
        mockState.canvasesByPid[pidFor('task-A')] = [];
        mockState.canvasesByPid[pidFor('task-B')] = [];
        const { rerender } = renderChat('task-A');

        rerenderChat(rerender, 'task-B');
        openSourceCanvas({ filePath: '/only-in-b.ts' });
        await waitFor(() => expect(screen.getByTestId('source-canvas-dock')).toBeTruthy());

        rerenderChat(rerender, 'task-A');
        await waitFor(() => expect(screen.queryByTestId('source-canvas-dock')).toBeNull());

        rerenderChat(rerender, 'task-B');
        await waitFor(() => expect(screen.getByTestId('source-canvas-dock').getAttribute('data-path')).toBe('/only-in-b.ts'));
    });

    // (d) The open-view memory is held in memory only — opening + restoring a
    // source canvas must write NOTHING that encodes it to localStorage.
    it('does not persist the open-view memory to localStorage', async () => {
        mockState.canvasesByPid[pidFor('task-A')] = [];
        mockState.canvasesByPid[pidFor('task-B')] = [];
        const { rerender } = renderChat('task-A');

        openSourceCanvas({ filePath: '/secret-canvas-path.ts' });
        await waitFor(() => expect(screen.getByTestId('source-canvas-dock')).toBeTruthy());

        // Round-trip to force a memory snapshot + restore.
        rerenderChat(rerender, 'task-B');
        rerenderChat(rerender, 'task-A');
        await waitFor(() => expect(screen.getByTestId('source-canvas-dock')).toBeTruthy());

        const dump = Object.keys(localStorage)
            .map(k => `${k}=${localStorage.getItem(k)}`)
            .join(';');
        expect(dump).not.toContain('/secret-canvas-path.ts');
        // The retired per-chat canvas flag is never written any more either.
        expect(dump).not.toContain('coc.canvasPanel.closed');
    });

    it('forwards only the current conversation candidate list after chat switches', async () => {
        mockState.canvasesByPid[pidFor('task-A')] = [];
        mockState.canvasesByPid[pidFor('task-B')] = [];
        mockState.sourceFiles = [
            { fullPath: '/workspace-a/src/one.ts', wsId: 'workspace-a', kind: 'code', line: 1 },
        ];
        const { rerender } = renderChat('task-A');

        openSourceCanvas({ filePath: '/workspace-a/src/one.ts', wsId: 'workspace-a' });
        await waitFor(() => expect(screen.getByTestId('source-canvas-candidate-0').getAttribute('data-path')).toBe('/workspace-a/src/one.ts'));

        mockState.sourceFiles = [
            { fullPath: '/workspace-b/src/two.ts', wsId: 'workspace-b', kind: 'code', line: 2 },
        ];
        rerenderChat(rerender, 'task-B');
        openSourceCanvas({ filePath: '/workspace-b/src/two.ts', wsId: 'workspace-b' });
        await waitFor(() => expect(screen.getByTestId('source-canvas-candidate-0').getAttribute('data-path')).toBe('/workspace-b/src/two.ts'));

        mockState.sourceFiles = [
            { fullPath: '/workspace-a/src/one.ts', wsId: 'workspace-a', kind: 'code', line: 1 },
        ];
        rerenderChat(rerender, 'task-A');
        await waitFor(() => expect(screen.getByTestId('source-canvas-dock').getAttribute('data-path')).toBe('/workspace-a/src/one.ts'));
        expect(screen.getByTestId('source-canvas-candidate-0').getAttribute('data-path')).toBe('/workspace-a/src/one.ts');
        expect(screen.queryByText('/workspace-b/src/two.ts')).toBeNull();
    });
});

// ── canvas chat actions ─────────────────────────────────────────────────────

describe('ChatDetail — publishing canvas chat actions for the shared panel', () => {
    beforeEach(() => {
        clearUnifiedChatCanvasActions();
    });

    it('prefills only the owning chat’s composer from Ask AI', async () => {
        renderChat('task-A');
        await waitFor(() => expect(getUnifiedChatCanvasActions('task-A')).not.toBeNull());
        // A second chat mounted in the same workspace publishes separately.
        renderChat('task-B');
        await waitFor(() => expect(getUnifiedChatCanvasActions('task-B')).not.toBeNull());

        mockState.richTextSetValueCalls.length = 0;
        act(() => { getUnifiedChatCanvasActions('task-A')!.askAi('Rewrite this section'); });

        // Prefilled and focused, never sent.
        expect(mockState.richTextSetValueCalls.at(-1)?.[0]).toBe('Rewrite this section');
        expect(mockState.sendFollowUp).not.toHaveBeenCalled();
    });

    it('inserts a draft into an empty composer and focuses it without sending', async () => {
        renderChat('task-A');
        await waitFor(() => expect(getUnifiedChatCanvasActions('task-A')).not.toBeNull());
        mockState.richTextSetValueCalls.length = 0;
        mockState.richTextFocusCalls = 0;
        act(() => { getUnifiedChatCanvasActions('task-A')!.insertDraft('Resolve c1'); });
        expect(mockState.richTextSetValueCalls.at(-1)).toEqual(['Resolve c1', 'Resolve c1'.length]);
        expect(mockState.richTextFocusCalls).toBeGreaterThan(0);
        expect(mockState.sendFollowUp).not.toHaveBeenCalled();
    });

    it('appends a draft after a blank line, keeping what the user typed', async () => {
        renderChat('task-A');
        await waitFor(() => expect(getUnifiedChatCanvasActions('task-A')).not.toBeNull());
        act(() => { fireEvent.input(screen.getByTestId('activity-chat-input'), { target: { textContent: 'my notes\n' } }); });
        act(() => { getUnifiedChatCanvasActions('task-A')!.insertDraft('Resolve c1'); });
        expect(mockState.richTextSetValueCalls.at(-1)?.[0]).toBe('my notes\n\nResolve c1');
        // A second card appends after the first prompt, not over it.
        act(() => { getUnifiedChatCanvasActions('task-A')!.insertDraft('Resolve c2'); });
        expect(mockState.richTextSetValueCalls.at(-1)?.[0]).toBe('my notes\n\nResolve c1\n\nResolve c2');
        expect(mockState.sendFollowUp).not.toHaveBeenCalled();
    });

    it('sends comments through the owning chat’s follow-up path', async () => {
        renderChat('task-A');
        await waitFor(() => expect(getUnifiedChatCanvasActions('task-A')).not.toBeNull());

        await act(async () => { await getUnifiedChatCanvasActions('task-A')!.sendToAi('3 comments'); });

        expect(mockState.sendFollowUp).toHaveBeenCalledTimes(1);
        expect(mockState.sendFollowUp.mock.calls[0][0]).toBe('3 comments');
        expect(mockState.sendFollowUp.mock.calls[0][1]).toBe('enqueue');
    });

    it('withdraws its entry on unmount, so an unmounted chat is unavailable', async () => {
        const { unmount } = renderChat('task-A');
        await waitFor(() => expect(getUnifiedChatCanvasActions('task-A')).not.toBeNull());
        unmount();
        expect(getUnifiedChatCanvasActions('task-A')).toBeNull();
    });
});

// ── chat-changes-publish ────────────────────────────────────────────────────

describe('ChatDetail — publishing the chat’s own Changes to the panel (AC-03)', () => {
    beforeEach(() => {
        clearUnifiedPanelState();
        clearUnifiedChatChanges();
    });
    afterEach(() => {
        clearUnifiedChatChanges();
    });

    /** A completed `edit` record — the minimum that makes a chat "have changes". */
    function editTurn(turnIndex: number, id: string, path: string, status?: string): any {
        return {
            turnIndex,
            role: 'assistant',
            content: '',
            toolCalls: [{
                id,
                toolName: 'edit',
                args: { path, old_str: 'before\n', new_str: 'after\n' },
                ...(status === undefined ? {} : { status }),
            }],
        };
    }

    /** Drive the chat's turns the way the stream does. */
    function streamTurns(turns: any[]) {
        act(() => {
            mockState.sseOpts.setTurnsAndRef(turns);
        });
    }

    /**
     * The chat under a panel whose SCOPE may differ from the chat's own
     * workspace — a repo group's panel is keyed by the group id while the edited
     * files belong to a member clone.
     */
    function hostedChat(taskId: string, opts: { scopeId?: string; hostChatId?: string | null; workspaceId?: string } = {}) {
        const scopeId = opts.scopeId ?? WS_ID;
        const hostChatId = opts.hostChatId === undefined ? taskId : opts.hostChatId;
        return (
            <Wrap>
                <UnifiedPanelHostProvider host={{ workspaceId: scopeId, chatId: hostChatId }}>
                    <ChatDetail taskId={taskId} workspaceId={opts.workspaceId ?? WS_ID} />
                </UnifiedPanelHostProvider>
            </Wrap>
        );
    }

    it('publishes the chat’s changes after the first completed edit', async () => {
        renderHostedChat('task-A');
        await waitFor(() => expect(mockState.sseOpts).toBeTruthy());

        // No edits yet → nothing published, so the `+` menu hides the entry.
        expect(getUnifiedChatChanges(WS_ID, 'task-A')).toBeNull();

        streamTurns([editTurn(0, 'call-1', 'a.ts')]);

        await waitFor(() => expect(getUnifiedChatChanges(WS_ID, 'task-A')).not.toBeNull());
        const published = getUnifiedChatChanges(WS_ID, 'task-A')!;
        expect(published.ctx.files.map(f => f.path)).toEqual(['a.ts']);
        // The clone the paths belong to, not the panel's scope.
        expect(published.ctx.workspaceId).toBe(WS_ID);
    });

    it('updates the published context as later edits stream in', async () => {
        renderHostedChat('task-A');
        await waitFor(() => expect(mockState.sseOpts).toBeTruthy());

        streamTurns([editTurn(0, 'call-1', 'a.ts')]);
        await waitFor(() => expect(getUnifiedChatChanges(WS_ID, 'task-A')).not.toBeNull());
        const first = getUnifiedChatChanges(WS_ID, 'task-A')!;

        // A second turn edits another file: one entry, both files, in order.
        streamTurns([editTurn(0, 'call-1', 'a.ts'), editTurn(1, 'call-2', 'b.ts')]);
        await waitFor(() => {
            expect(getUnifiedChatChanges(WS_ID, 'task-A')!.ctx.files.map(f => f.path)).toEqual(['a.ts', 'b.ts']);
        });
        // A fresh context object, so an open tab re-renders rather than sticking
        // to the stale one.
        expect(getUnifiedChatChanges(WS_ID, 'task-A')!.ctx).not.toBe(first.ctx);
    });

    it('ignores an edit that has not completed', async () => {
        renderHostedChat('task-A');
        await waitFor(() => expect(mockState.sseOpts).toBeTruthy());

        streamTurns([editTurn(0, 'call-1', 'a.ts', 'running')]);
        streamTurns([editTurn(0, 'call-1', 'a.ts', 'error')]);
        // Give the effect a chance to publish something wrong.
        await waitFor(() => expect(mockState.sseOpts).toBeTruthy());
        expect(getUnifiedChatChanges(WS_ID, 'task-A')).toBeNull();

        // …and the same call, once completed, does publish.
        streamTurns([editTurn(0, 'call-1', 'a.ts', 'completed')]);
        await waitFor(() => expect(getUnifiedChatChanges(WS_ID, 'task-A')).not.toBeNull());
    });

    it('publishes nothing while the panel is showing another chat', async () => {
        // A background chat must not repoint the visible menu at its own changes.
        render(hostedChat('task-A', { hostChatId: 'task-B' }));
        await waitFor(() => expect(mockState.sseOpts).toBeTruthy());
        streamTurns([editTurn(0, 'call-1', 'a.ts')]);

        await waitFor(() => expect(mockState.sseOpts).toBeTruthy());
        expect(getUnifiedChatChanges(WS_ID, 'task-A')).toBeNull();
        expect(getUnifiedChatChanges(WS_ID, 'task-B')).toBeNull();
    });

    it('publishes nothing with no panel hosting the chat', async () => {
        renderChat('task-A');
        await waitFor(() => expect(mockState.sseOpts).toBeTruthy());
        streamTurns([editTurn(0, 'call-1', 'a.ts')]);

        await waitFor(() => expect(mockState.sseOpts).toBeTruthy());
        expect(getUnifiedChatChanges(WS_ID, 'task-A')).toBeNull();
    });

    it('withdraws the entry when the panel switches to another chat', async () => {
        const { rerender } = render(hostedChat('task-A'));
        await waitFor(() => expect(mockState.sseOpts).toBeTruthy());
        streamTurns([editTurn(0, 'call-1', 'a.ts')]);
        await waitFor(() => expect(getUnifiedChatChanges(WS_ID, 'task-A')).not.toBeNull());

        rerender(hostedChat('task-B'));

        // B has no edits of its own, and A's entry does not linger behind it.
        await waitFor(() => expect(getUnifiedChatChanges(WS_ID, 'task-A')).toBeNull());
        expect(getUnifiedChatChanges(WS_ID, 'task-B')).toBeNull();
    });

    it('withdraws the entry on unmount', async () => {
        const { unmount } = render(hostedChat('task-A'));
        await waitFor(() => expect(mockState.sseOpts).toBeTruthy());
        streamTurns([editTurn(0, 'call-1', 'a.ts')]);
        await waitFor(() => expect(getUnifiedChatChanges(WS_ID, 'task-A')).not.toBeNull());

        unmount();

        // Withdrawn, not resolved-with-nothing: nothing speaks for the chat any
        // more, so a Changes tab of its own would go back to loading rather than
        // claim the chat changed no files.
        expect(getUnifiedChatChangesEntry(WS_ID, 'task-A')).toBeUndefined();
        expect(getUnifiedChatChanges(WS_ID, 'task-A')).toBeNull();
    });

    it('holds the entry unresolved until the transcript has loaded', async () => {
        // A reload restores the Changes tab before the history arrives. Until
        // then nothing has spoken for the chat, and the tab must show loading —
        // publishing "no changes" here would flash an empty diff over a chat
        // that is about to show one.
        let release!: () => void;
        mockState.holdFetch = new Promise<void>(resolve => { release = resolve; });
        render(hostedChat('task-A'));
        await waitFor(() => expect(mockState.sseOpts).toBeTruthy());
        streamTurns([editTurn(0, 'call-1', 'a.ts')]);

        expect(getUnifiedChatChangesEntry(WS_ID, 'task-A')).toBeUndefined();

        mockState.holdFetch = null;
        await act(async () => {
            release();
            await new Promise(resolve => setTimeout(resolve, 0));
        });

        // The load replaced the streamed turns with the server's history, which
        // holds no edits — resolved with nothing, which is not "unknown".
        await waitFor(() => expect(getUnifiedChatChangesEntry(WS_ID, 'task-A')).toBeNull());
        expect(getUnifiedChatChanges(WS_ID, 'task-A')).toBeNull();

        // ...and a later edit still publishes normally.
        streamTurns([editTurn(0, 'call-1', 'a.ts')]);
        await waitFor(() => expect(getUnifiedChatChanges(WS_ID, 'task-A')).not.toBeNull());
    });

    it('rebuilds the entry from restored history on a fresh mount, with no extra request', async () => {
        const { unmount } = render(hostedChat('task-A'));
        await waitFor(() => expect(mockState.sseOpts).toBeTruthy());
        streamTurns([editTurn(0, 'call-1', 'a.ts')]);
        await waitFor(() => expect(getUnifiedChatChanges(WS_ID, 'task-A')).not.toBeNull());
        unmount();
        cleanup();

        // Reload: same chat, history restored into the conversation snapshot.
        const callsBefore = fetchMock.mock.calls.length;
        render(hostedChat('task-A'));
        await waitFor(() => expect(mockState.sseOpts).toBeTruthy());
        streamTurns([editTurn(0, 'call-1', 'a.ts')]);

        await waitFor(() => {
            expect(getUnifiedChatChanges(WS_ID, 'task-A')!.ctx.files.map(f => f.path)).toEqual(['a.ts']);
        });
        // Reconstruction is pure — no changes-specific endpoint exists to call.
        const changesRequests = fetchMock.mock.calls
            .slice(callsBefore)
            .map(call => String(call[0]))
            .filter(url => url.includes('changes'));
        expect(changesRequests).toEqual([]);
    });

    it('keys the entry by the panel’s scope while the context keeps the owning clone', async () => {
        // A repo group: the panel is scoped to the group, the chat's files live
        // in a member clone. Another scope's menu must not see this entry.
        render(hostedChat('task-A', { scopeId: 'group-1', workspaceId: 'ws-member' }));
        await waitFor(() => expect(mockState.sseOpts).toBeTruthy());
        streamTurns([editTurn(0, 'call-1', 'a.ts')]);

        await waitFor(() => expect(getUnifiedChatChanges('group-1', 'task-A')).not.toBeNull());
        expect(getUnifiedChatChanges('group-1', 'task-A')!.ctx.workspaceId).toBe('ws-member');
        expect(getUnifiedChatChanges(WS_ID, 'task-A')).toBeNull();
    });
});

describe('ChatDetail — project file links on another server', () => {
    const REPORT = '/home/u/.coc/repos/group-coc/files/reports/clean up.md';
    const CLONE_KEY = 'remote:srv-arm:group-coc';
    function remoteProject(overrides: Record<string, unknown> = {}) {
        return {
            id: 'group-coc', name: 'CoC', rootPath: '/home/u/.coc/repos/group-coc',
            baseUrl: 'http://127.0.0.1:4100',
            remote: { baseUrl: 'http://127.0.0.1:4100', serverId: 'srv-arm', serverIdentity: 'id-arm',
                serverLabel: 'ubuntu-arm', cloneKey: CLONE_KEY, offline: false, connection: 'online', queue: 'idle' },
            ...overrides,
        };
    }
    function clickReport(detail: Record<string, unknown> = {}) {
        act(() => {
            window.dispatchEvent(new CustomEvent('coc-open-source-canvas', {
                detail: { filePath: REPORT, wsId: WS_ID, line: 12, chatId: 'task-A', ...detail },
            }));
        });
    }

    beforeEach(() => {
        clearUnifiedPanelState();
    });

    it('opens a remote thread report from a local project view on the owning server', async () => {
        mockState.remoteGroups = [remoteProject()];
        renderHostedChat('task-A');
        clickReport({ serverIdentity: 'id-arm' });

        await waitFor(() => expect(visibleTabs(readUnifiedPanelState(WS_ID), 'task-A')).toHaveLength(1));
        const tab = visibleTabs(readUnifiedPanelState(WS_ID), 'task-A')[0]! as any;
        expect(tab).toMatchObject({
            kind: 'file', ownerWorkspaceId: 'group-coc', ownerRoutingRef: CLONE_KEY,
            resourceId: `__workspace_preview__:${REPORT}`, label: 'clean up.md', line: 12, endLine: 12,
        });
        expect(screen.queryByText(/cannot be opened here|offline/)).toBeNull();
    });

    it('routes the source canvas to the owning server when no panel hosts the chat', async () => {
        mockState.remoteGroups = [remoteProject()];
        renderChat('task-A');
        clickReport();

        const dock = await screen.findByTestId('source-canvas-dock');
        expect(dock.getAttribute('data-path')).toBe(REPORT);
        expect(dock.getAttribute('data-ref-ws-id')).toBe('group-coc');
        expect(dock.getAttribute('data-routing-ref')).toBe(CLONE_KEY);
        expect(dock.getAttribute('data-line')).toBe('12');
    });

    it('reports an offline owner instead of opening anything', async () => {
        mockState.remoteGroups = [remoteProject({ remote: { ...remoteProject().remote, offline: true, connection: 'offline' } })];
        renderHostedChat('task-A');
        clickReport({ serverIdentity: 'id-arm' });

        expect(await screen.findByText(/ubuntu-arm, which is offline/)).toBeTruthy();
        expect(visibleTabs(readUnifiedPanelState(WS_ID), 'task-A')).toHaveLength(0);
    });

    it('never opens a remote-attributed path locally when its server has no such project', async () => {
        mockState.remoteGroups = [];
        renderChat('task-A');
        clickReport({ serverIdentity: 'id-arm' });

        expect(await screen.findByText(/on another server/)).toBeTruthy();
        expect(screen.queryByTestId('source-canvas-dock')).toBeNull();
    });

    it('keeps a local workspace path on the local flow', async () => {
        mockState.remoteGroups = [remoteProject()];
        renderChat('task-A');
        clickReport({ filePath: '/repos/main/src/a.ts' });

        const dock = await screen.findByTestId('source-canvas-dock');
        expect(dock.getAttribute('data-path')).toBe('/repos/main/src/a.ts');
        expect(dock.getAttribute('data-routing-ref')).toBe('');
    });
});
