/**
 * ChatDetail — unified detail surface for the Activity tab.
 *
 * Orchestrates data loading, SSE streaming, follow-up messaging, scroll
 * management, and draft persistence. Delegates rendering to ChatHeader,
 * ConversationArea, and FollowUpInputArea, and behaviour to useChatSSE,
 * useSendMessage, useQueuedTaskPoll, and useChatWindowActions.
 */

import { visiblePromptText } from '@plusplusoneplusplus/coc-shared/chat/visible-prompt-text';
import { formatQuotedReply } from './quick-ask/quickReply';
import { useChatMcpOAuthPrompts } from './hooks/useChatMcpOAuthPrompts';
import { useEffect, useLayoutEffect, useRef, useState, useMemo, useCallback } from 'react';
import { getCocClientFor, getSpaCocClient, getSpaCocClientErrorMessage } from '../../api/cocClient';
import { changeConcerns, subscribeServerChanges } from '../../api/serverChanges';
import type { AIProcess } from '@plusplusoneplusplus/coc-shared/coc';
import { useCloneBaseUrl, useCocClient } from '../../repos/cloneRouting';
import { patchSeenState } from '../../hooks/preferences/seenStateApi';
import { useWorkspaceOwner } from '../../repos/workspaceOwnerContext';
import { useChatStyleSelectorEnabled } from '../../hooks/feature-flags/useChatStyleSelectorEnabled';
import { useChatProviderSwitchingEnabled } from '../../hooks/feature-flags/useChatProviderSwitchingEnabled';
import { useBotControlUpdates } from './hooks/useBotControlUpdates';
import { isChatStyle, plainChatFailure, type ChatStyle, type ProcessAutoCompactState } from '@plusplusoneplusplus/coc-shared/coc';
import { getCocClientForWorkspace, lookupCloneBaseUrl, resolveCloneRoute } from '../../repos/cloneRegistry';
import { buildRemoteCloneKey, parseRemoteCloneKey } from '../../repos/cloneIdentity';
import { answerDecision, chatTargetForClient, deleteQueuedMessage, forkChat, retryUsageLimitNow } from '../../api/chatUpdates';
import { DecisionHostProvider, settledFromStored, settledFromTurns, type DecisionHost } from './conversation/tool-calls/DecisionCard';
import { useBrowserControlScope } from '../../shared/file-path/browser-control-scope';
import { isRemoteWorkspace } from '../../repos/remoteWorkspaceAggregation';
import { useWorkspaceRemoteUrl } from '../../repos/useWorkspaceRemoteUrl';
import { getConversationTurns, getRetryProvider, isStopSettling, keepLongerTurns } from './conversation/chatConversationUtils';
import type { ChatHeaderMetadata } from './conversation/ChatMetadataButton';
import { useQueue } from '../../contexts/QueueContext';
import { useApp } from '../../contexts/AppContext';
import { useReposOptional } from '../../contexts/ReposContext';
import { useFileAttachments } from './hooks/useFileAttachments';
import { useDesktopScreenshotAttach } from './hooks/useDesktopScreenshotAttach';
import { useTextPaste } from './hooks/useTextPaste';
import { useAttachedContext } from './hooks/useAttachedContext';
import { useSlashCommands } from './hooks/useSlashCommands';
import { useModelCommand, selectPickableModels } from './hooks/useModelCommand';
import { useBreakpoint } from '../../hooks/ui/useBreakpoint';
import { getMetaSkillItems, mergeSkillsWithMeta, type SkillItem } from './SlashCommandMenu';
import { useBrowserToolEnabled } from './hooks/useBrowserMode';
import { scanTurnsForCreatedFiles } from '../../utils/conversationScan';
import { toQueueProcessId, isQueueProcessId, toTaskId } from '../../utils/queue-process-id';
import type { ClientConversationTurn } from '../../types/dashboard';
import { getDraft, setDraft, pruneExpired } from './hooks/useDraftStore';
import { takePendingAttachments, type ComposerAttachments } from './hooks/pendingSendStore';
import { useStreamStall } from './streamStall';
import { composerTextAfterStop, stopChatAndCollectRestored, stopRestoreNotice } from './stopRestore';
import { observeChatRequest } from './observeChatRequest';
import { clearAskUserDraftsForProcess } from './hooks/useAskUserDraftStore';
import { isCompactionFailureSuperseded } from '../../utils/compactionFailureNotice';
import { buildMetadataProcess, isProjectOrchestratorChat } from '../../utils/chatUtils';
import { resolveChatWorkspaceId } from '../../utils/resolveChatWorkspaceId';
import type { QueuedMessage } from '../../utils/chatUtils';
import { useChatSSE } from './hooks/useChatSSE';
import { SourceCanvasDock, SourceCanvasPanel, useConversationSourceFiles, useSourceCanvasState, useSourceCanvasContent, useSourceCanvasTree } from './source-canvas';
import { useHistoryStep } from '../../hooks/ui/useHistoryStep';
import { deriveOpenCanvasMemory, type OpenCanvasMemory } from './openCanvasMemory';
import { WhisperDiffDock, useWhisperDiffPanelState, useWhisperDiffState, WHISPER_DIFF_EVENT } from './whisper-diff';
import type { WhisperDiffOpenContext } from './conversation/tool-calls/WhisperCollapsedGroup';
import { useUnifiedPanelHostForChat } from '../repo-detail/unified-right-panel/unifiedPanelHost';
import { setWorkspaceDockOpen, useWorkspaceDockToggle } from '../repo-detail/WorkspaceDockToggle';
import { useUnifiedPanelTree } from '../repo-detail/unified-right-panel/unifiedPanelTree';
import { openUnifiedPanelTab } from '../repo-detail/unified-right-panel/unifiedPanelOpen';
import { publishUnifiedCanvasEvent, routeUnifiedCanvasUpdate } from '../repo-detail/unified-right-panel/unifiedCanvasEvents';
import { publishUnifiedChatCanvasActions, withdrawUnifiedChatCanvasActions, type UnifiedChatCanvasActions } from '../repo-detail/unified-right-panel/unifiedChatCanvasActions';
import { usePublishBrowserAnnotationSend } from '../../shared/file-path/browser-annotation-chips';
import { usePublishCurrentChatSend } from '../repo-detail/unified-right-panel/currentChatSend';
import { whisperDiffTabInput } from '../repo-detail/unified-right-panel/unifiedDiffSources';
import { publishUnifiedChatChanges, withdrawUnifiedChatChanges } from '../repo-detail/unified-right-panel/unifiedChatChanges';
import { publishChatAutomationChat, withdrawChatAutomationChat } from '../repo-detail/unified-right-panel/chatAutomationChats';
import { buildChatChangesContext } from './conversation/tool-calls/chatChangesModel';
import { resolveChatFileLink, OPEN_PANEL_DIRECTORY_EVENT } from '../repo-detail/unified-right-panel/resolveChatFileLink';
import { projectFileTabInput, routeProjectFileLinkNow } from '../../shared/project-files/projectFileLinks';
import { useWorkspacesWithRemote } from '../../repos/workspacesWithRemote';
import { WhisperSkillDetailDialogProvider } from './conversation/tool-calls/WhisperSkillDetailDialog';
import { ChatCommitOpenerContext, type ChatCommitOpener } from './conversation/chatCommitOpener';
import { chatCommitPanelTarget, openPanelGitCommit } from '../repo-detail/unified-right-panel/panelGitCommit';
import { useResizablePanel } from '../../hooks/ui/useResizablePanel';
import { hydrateAskUserBatch } from './hooks/hydrateAskUserBatch';
import { useSendMessage } from './hooks/useSendMessage';
import { useQueuedTaskPoll } from '../../queue/hooks/useQueuedTaskPoll';
import { useChatWindowActions } from './hooks/useChatWindowActions';
import { useModels } from '../../hooks/useModels';
import { useAgentProviders } from '../../hooks/useAgentProviders';
import type { ModelInfo } from '../../hooks/useModels';
import { ChatHeader } from './ChatHeader';
import { ConversationArea } from './ConversationArea';
import { useQuickAskSidenotes } from './quick-ask/useQuickAskSidenotes';
import { ChatComposerPrChips } from './conversation/ChatComposerPrChips';
import { FollowUpInputArea } from './FollowUpInputArea';
import { buildEffortOptionsForModel } from './EffortPillSelector';
import type { EffortLevel } from './EffortPillSelector';
import type { RichTextInputHandle } from '../../shared/RichTextInput';
import { ConversationMiniMap } from './conversation/ConversationMiniMap';
import { AgentCanvas, AgentTreeMenu, SubAgentDetailView } from './agent-canvas';
import { useConversationSelection } from './hooks/useConversationSelection';
import { snapshotConversation, embedMathCssForCopy } from '../../utils/snapshot-copy-utils';
import { copyHtmlToClipboard, formatConversationAsText } from '../../utils/format';
import { useChatPadEnabled } from '../../hooks/feature-flags/useChatPadEnabled';
import { useChatPad } from './pad/useChatPad';
import { useChatPadView } from './pad/chat-pad-view-state';
import { ChatPadCard } from './pad/ChatPadCard';
import { latestUserTurnMode, resolveLoadedTaskMode } from './chatMode';
import { isJobManagedChat, useChatAutoCompact } from './AutoCompactPanel';
import { normalizeChatMode } from '../../repos/modeConfig';
import { isRalphEnabled, isCanvasEnabled, isCronEnabled, getDefaultProvider, isEffortLevelsEnabled, getDefaultChatStyle } from '../../utils/config';
import type { ChatMode } from '../../repos/modeConfig';
import { useProviderReasoningEfforts } from '../../hooks/useProviderReasoningEfforts';
import { useProviderEffortTiers } from '../../hooks/useProviderEffortTiers';
import type { EffortTierKey } from '../../hooks/useProviderEffortTiers';
import type { CustomModelEffort } from './EffortTierSelector';
import { ORCHESTRATOR_EFFORT_NOTE } from './orchestratorEffort';
import { resolveEffortTier, resolveEffectiveTier } from '../../utils/resolveEffortTier';
import { deriveEffort } from '../../utils/effortUtils';
import { RalphStartPanel, type RalphLaunchedSession } from './RalphStartPanel';
import { ImplementPlanCard } from './ImplementPlanCard';
import { deriveFollowUpAvailability, queuedFollowUpsFromProcess } from './chat-follow-up-availability';
import { useAgentNavigation } from './hooks/useAgentNavigation';
import { useImplementationRuns } from './hooks/useImplementationRuns';
import { useTurnPinArchive } from './hooks/useTurnPinArchive';
import { useDetectedPlanArtifacts } from './hooks/useDetectedPlanArtifacts';
import { buildImplementTargets } from './implementTargets';
import { getRalphContext } from '@plusplusoneplusplus/coc-shared/coc';
import { getStoppedChatResumeUnavailableMessage } from '@plusplusoneplusplus/coc-shared/coc';
import { readPendingRestartResume, readUsageLimitRetryState, usageLimitWaitAt } from '@plusplusoneplusplus/coc-shared/coc';
import { useCrons } from './hooks/useCrons';
import { CronManagementPanel } from './CronManagementPanel';
import { RenameDialog } from '../../ui/RenameDialog';
import { ToastContainer, useToast } from '../../ui/Toast';
import { useConversationArchive, useConversationPin } from './hooks/useConversationPin';
import { DeleteChatConfirmDialog } from './conversation/DeleteChatConfirmDialog';
import { RewindConfirmDialog } from './conversation/RewindConfirmDialog';
import { InlineTurnEditor } from './conversation/InlineTurnEditor';
import { useEditTurn } from './hooks/useEditTurn';
import { useRewindTurn } from './hooks/useRewindTurn';
import { EDIT_BUSY_TOOLTIP } from './hooks/rewindCapability';
import { getProviderLabel, type ChatProvider } from './ProviderBadge';
import type { ChatAttachment } from '../../types/attachments';
import { useConversationRetrievalCapability } from './sessionContextDrop';
import { popOutOpened } from '../../utils/popOutWindow';
import { isConcreteChatProvider, resolveActiveChatProvider, type AgentSelectorProvider, type ConcreteChatProvider } from '../../utils/providerSelection';
import { RestartWithProviderButton } from './RestartWithProviderButton';
import { isQuotaFailure } from '../../utils/quotaFailure';
import { providerSwitchResendPrompt } from './providerSwitchResend';
import { UsageLimitRetryBanner } from './UsageLimitRetryBanner';
import { RestartResumeBanner } from './RestartResumeBanner';
import { useChatHistoryPagingEnabled } from './hooks/useChatHistoryPagingEnabled';
import { ObsoleteChatReadError, scrollToTurnElement, useChatHistoryPaging } from './hooks/useChatHistoryPaging';
import { useStickToBottom } from './hooks/useStickToBottom';
import { listSkills } from '../skills/skillExtensions';
import { readQueueTask, retryQueueTask } from '../../queue/queueRpc';
import { chatRpc } from '../../api/chatRpc';
import { plainNetworkMessage } from '../remote-shell/networkError';
import { remoteServerLabelForUrl } from '../remote-shell/remoteConnectionStatus';
import { cancelQueuedTask, moveQueuedTaskToTop } from '../../queue/queueControls';
import { chatContextText } from './voice/live-dictation';

const CACHE_TTL_MS = 60 * 60 * 1000;
/** How often, and how many times, a chat still settling a Stop is re-read. */
const CANCELLING_REFRESH_MS = 1000;
const CANCELLING_REFRESH_LIMIT = 30;

/** Waits before reading again when the stored reply is shorter than the one on screen. */
const STALE_READ_RETRY_MS = [500, 1_500, 4_000];

type ChatTaskSource = Pick<AIProcess, 'title' | 'customTitle' | 'lastMessagePreview' | 'promptPreview' | 'metadata'>
    & { status: string; type?: string; payload?: unknown };

function chatTaskFromProcess(taskId: string, processId: string, process: ChatTaskSource) {
    return {
        id: taskId,
        processId,
        status: process.status,
        type: process.type ?? 'chat',
        payload: process.payload ?? {},
        metadata: process.metadata ?? {},
        title: process.title,
        customTitle: process.customTitle,
        lastMessagePreview: process.lastMessagePreview,
        promptPreview: process.promptPreview,
        displayName: process.customTitle || process.title,
    };
}

export interface ChatDetailProps {
    taskId: string;
    onBack?: () => void;
    workspaceId?: string;
    /** Clone-qualified dashboard identity for launches and editor attachment routing. */
    sourceSelectionId?: string;
    /** The host owns navigation when this chat is shown inside a project thread. */
    onOpenProcess?: (processId: string) => void;
    /** Pop-out fallback for source routing when no server registry id is present. */
    sourceBaseUrl?: string;
    /** When true (i.e., rendered inside a pop-out window), hides the pop-out button. */
    isPopOut?: boolean;
    /**
     * Path of the note open in the editor. Forwarded to ConversationArea so
     * NoteEditCards render only for the currently-open note (notes panel only).
     */
    openNotePath?: string;
    /**
     * Controls the rendering variant:
     * - `'inline'` (default) — full header with back button, standard padding.
     * - `'floating'` — compact header (no back button, smaller padding, no border-b),
     *   as used inside a FloatingDialog overlay.
     */
    variant?: 'inline' | 'floating';
    /** When true, suppresses QueueContext dispatches (SELECT_QUEUE_TASK). For embedded use. */
    standalone?: boolean;
    /** Override the "Chat" title in ChatHeader */
    title?: string;
    /** Hide the ask/autopilot mode selector */
    hideModeSelector?: boolean;
    /** When set, restricts mode selector to only these modes */
    allowedModes?: ChatMode[];
    /** When true, hides the follow-up input area (read-only view). */
    readOnly?: boolean;
    /**
     * Text prefix to prepend to the next follow-up message (e.g. note reference text).
     * Automatically prepended when the user sends and then cleared via onClearPendingPrefix.
     */
    pendingPrefix?: string;
    /** Called after pendingPrefix has been consumed (prepended and sent). */
    onClearPendingPrefix?: () => void;
    /** Reports each accepted process snapshot without issuing another request. */
    onProcessLoaded?: (process: AIProcess) => void;
    /** Starts a new empty chat bound to the same embedding lens target. */
    onStartFreshSameContext?: () => Promise<boolean> | boolean | void;
    /** True while the embedding lens target is resetting its active chat binding. */
    startingFreshSameContext?: boolean;
    /**
     * Active chat-list search query (AC-04/AC-05). Threaded to ConversationArea
     * to highlight matches across the rendered turns while the search box is open.
     */
    searchHighlightQuery?: string;
    targetTurnIndex?: number;
    /**
     * When true, suppresses the built-in ChatHeader entirely. Use when the
     * host surface (e.g. Notes Chat) renders its own compact header and would
     * otherwise duplicate title/status/action chrome. Defaults to false so
     * existing consumers are unchanged.
     */
    hideHeader?: boolean;
    /** The chat's workspace is closed (a parked sandbox): no workspace settings are read until it is back. */
    workspaceClosed?: boolean;
    /**
     * Publishes the conversation metadata the built-in header would have
     * rendered, so hosts that pass `hideHeader` can render the shared "i"
     * button in their own header without re-deriving or re-fetching anything.
     * Only fires while `hideHeader` is true; emits null on unmount and on
     * taskId change so a stale bundle can't outlive its chat.
     */
    onHeaderMetadataChange?: (meta: ChatHeaderMetadata | null) => void;
    /**
     * When true, suppresses the plan/Ralph launch banners in the conversation —
     * both RalphStartPanel launch paths (grilling→start and goal.md direct) and
     * the ImplementPlanCard "Implement this plan" handoff. Use in embedded chat
     * surfaces (e.g. NoteChatPanel) where those launchers are out of place.
     * Defaults to false so standalone/queue consumers keep both banners.
     */
    hidePlanBanners?: boolean;
    /**
     * Called when the chat itself cannot be found (the initial load got a 404).
     * The owner decides whether that is a dead end to show or a stale route to
     * leave; without it the read error stays on screen with a reload button.
     */
    onNotFound?: (taskId: string) => void;
    /**
     * Leaves the chat after the header's Delete removed it (clear the selection,
     * route to the list or landing page). Delete is offered only when set.
     */
    onChatDeleted?: (taskId: string) => void;
    /**
     * Open file links full width over the conversation (a narrow panel thread),
     * with ‹ back to the same spot, instead of splitting off a side column.
     * "Open beside" switches the open file to the side column.
     */
    fileLinksCover?: boolean;
}

export function ChatDetail({ taskId, onBack, workspaceId, sourceSelectionId, sourceBaseUrl, onOpenProcess, isPopOut = false, openNotePath, variant = 'inline', standalone = false, title, hideModeSelector = false, allowedModes, readOnly = false, pendingPrefix, onClearPendingPrefix, onProcessLoaded, onStartFreshSameContext, startingFreshSameContext = false, searchHighlightQuery, targetTurnIndex, hideHeader = false, workspaceClosed = false, onHeaderMetadataChange, hidePlanBanners = false, onNotFound, onChatDeleted, fileLinksCover = false }: ChatDetailProps) {
    // Per-clone REST client (AC-07): a remote clone's chat reads/writes go to its
    // own server; a local clone keeps the default origin client. All process/
    // queue/notes/canvas/skill calls below are scoped to this chat's workspace.
    const routedClient = useCocClient(workspaceId);
    const cloneBaseUrl = useCloneBaseUrl(workspaceId);
    const scopedOwner = useWorkspaceOwner(workspaceId);
    const historyOwner = scopedOwner?.selectionId ?? sourceSelectionId ?? workspaceId;
    const historyBaseUrl = scopedOwner ? scopedOwner.baseUrl : sourceBaseUrl ?? cloneBaseUrl;
    const client = useMemo(() => historyBaseUrl ? getCocClientFor(historyBaseUrl) : routedClient, [historyBaseUrl, routedClient]);
    const historyOwnerAvailable = !historyOwner?.startsWith('remote:') || !!historyBaseUrl;
    const pagingEnabled = useChatHistoryPagingEnabled(historyBaseUrl, historyOwnerAvailable, taskId);
    const conversationStateKey = scopedOwner ? `${scopedOwner.selectionId}|${taskId}`
        : historyBaseUrl ? `${historyBaseUrl}|${historyOwner ?? ''}|${taskId}` : taskId;
    const historyRef = useRef<ReturnType<typeof useChatHistoryPaging> | null>(null);
    // Bind loaded process data to its owner before publishing an inspection target.
    const [hydrationScope, setHydrationScope] = useState<{ client: typeof client; key: string }>();
    const [task, setTask] = useState<any>(null);
    const [fullTask, setFullTask] = useState<any>(null);

    // Derive attached plan file path (user-selected at task creation)
    function isAbsolutePath(v: unknown): v is string {
        if (typeof v !== 'string') return false;
        return v.startsWith('/') || /^[A-Za-z]:[/\\]/.test(v);
    }
    // A persisted planFilePath is only trusted when path-shaped: scheduled chats
    // enqueue their raw instruction text in context.files[0] and the server
    // copies that into metadata.planFilePath, so prompt text must never be
    // treated as a readable plan file. `allowLabel` admits the canvas-title
    // label persisted alongside planCanvasId for canvas-backed plans.
    function asPlanPath(v: unknown, allowLabel = false): string | undefined {
        if (isAbsolutePath(v)) return v;
        return allowLabel && typeof v === 'string' && v ? v : undefined;
    }
    const isCanvasBackedPlan = typeof task?.metadata?.planCanvasId === 'string' && task.metadata.planCanvasId !== '';
    const rawContextFile = task?.payload?.context?.files?.[0];
    const explicitPlanPath =
        asPlanPath(rawContextFile) ??
        asPlanPath(task?.payload?.planFilePath);
    const planPath: string =
        explicitPlanPath ??
        asPlanPath(task?.metadata?.planFilePath, isCanvasBackedPlan) ??
        '';
    const [turns, setTurns] = useState<ClientConversationTurn[]>([]);
    const turnsRef = useRef<ClientConversationTurn[]>([]);
    /** The conversation so far, as context for voice dictation in the composer. */
    const getDictationContext = useCallback(() => chatContextText(turnsRef.current), []);
    const [loading, setLoading] = useState(true);
    const [sending, setSending] = useState(false);
    // Optimistic `/compact` in-progress state for the triggering tab (AC-02).
    // The compact POST is blocking, so `processDetails.metadata.compaction`
    // won't reflect 'running' here until it settles — this local flag drives the
    // synthetic bubble live; reloads / other tabs derive it from process state.
    const [compacting, setCompacting] = useState(false);
    const [localCompactInstructions, setLocalCompactInstructions] = useState<string | undefined>(undefined);
    const [error, setErrorState] = useState<string | null>(null);
    const lastFailedMessageRef = useRef('');
    const setError = useCallback((message: string | null) => {
        // A new error cannot inherit a preceding submission's retry.
        lastFailedMessageRef.current = '';
        setErrorState(message);
    }, []);
    const readScope = useMemo(() => ({ active: true, request: 0, pending: false }),
        [client, conversationStateKey, historyOwner, historyBaseUrl, pagingEnabled, workspaceId]);
    const loadedReadScope = useRef<typeof readScope>();
    const activeReadScope = useRef(readScope);
    activeReadScope.current = readScope;
    useEffect(() => {
        readScope.active = true;
        return () => { readScope.active = false; };
    }, [readScope]);
    const [readError, setReadError] = useState<{
        scope: typeof readScope; message: string; recovery: 'load' | 'refresh'; processId?: string;
    } | null>(null);
    const [readPending, setReadPending] = useState(false);
    const [loadVersion, setLoadVersion] = useState(0);
    const currentReadError = readError?.scope === readScope ? readError : null;
    const onNotFoundRef = useRef(onNotFound);
    onNotFoundRef.current = onNotFound;
    const displayedError = plainNetworkMessage(currentReadError?.message ?? error, remoteServerLabelForUrl(historyBaseUrl));
    const [sessionExpired, setSessionExpired] = useState(false);
    const [isStreaming, setIsStreaming] = useState(false);
    const [suggestions, setSuggestions] = useState<string[]>([]);
    const [isScrolledUp, setIsScrolledUp] = useState(false);
    const [followUpInput, setFollowUpInput] = useState('');
    const [forking, setForking] = useState(false);
    const [retryingTask, setRetryingTask] = useState(false);
    const [processDetails, setProcessDetails] = useState<any>(null);
    // True once the chat record request has answered (found, missing or failed).
    const [recordSettled, setRecordSettled] = useState(false);
    const markedSeenRef = useRef<string | null>(null);
    useEffect(() => {
        if (!scopedOwner || !processDetails?.endTime || !['completed', 'failed'].includes(processDetails.status)) return;
        const seenAt = new Date(processDetails.endTime).toISOString();
        const key = `${scopedOwner.selectionId}|${processDetails.id}|${seenAt}`;
        if (markedSeenRef.current === key) return;
        markedSeenRef.current = key;
        void patchSeenState(scopedOwner.workspaceId, [{ processId: processDetails.id, seenAt }], { baseUrl: scopedOwner.baseUrl })
            .catch(err => {
                markedSeenRef.current = null;
                setError(err?.message ?? 'Could not mark this conversation as read.');
            });
    }, [client, scopedOwner, processDetails]);
    const [copied, setCopied] = useState(false);
    const [selectedMode, setSelectedMode] = useState<ChatMode>('ask');
    const [effortOverride, setEffortOverride] = useState<EffortLevel | null>(null);
    const [selectedFollowUpEffortTier, setSelectedFollowUpEffortTier] = useState<EffortTierKey>('medium');
    // Exact model + effort picked instead of a tier, kept per conversation in
    // `metadata.afterCustomModelEffort`; a tier pick or provider switch clears it.
    const [followUpCustomModelEffort, setFollowUpCustomModelEffort] = useState<CustomModelEffort | null>(null);
    const [pendingProvider, setPendingProvider] = useState<ConcreteChatProvider | null>(null);
    // Style belongs to THIS conversation, not to the workspace. `null` means the
    // user has not touched the selector here, so the value follows whatever the
    // process record last recorded (`metadata.chatStyle`, written on every turn);
    // a pick sets the override and wins from then on, including over a
    // later-arriving record. Reset per process.
    const [chatStyleOverride, setChatStyleOverride] = useState<ChatStyle | null>(null);
    const recordedChatStyle = isChatStyle((processDetails as any)?.metadata?.chatStyle)
        ? ((processDetails as any).metadata.chatStyle as ChatStyle)
        : undefined;
    const followUpChatStyle = chatStyleOverride ?? recordedChatStyle ?? getDefaultChatStyle();
    const [skills, setSkills] = useState<SkillItem[]>([]);
    const [sessionTokenLimit, setSessionTokenLimit] = useState<number | undefined>(undefined);
    const [sessionCurrentTokens, setSessionCurrentTokens] = useState<number | undefined>(undefined);
    const [sessionSystemTokens, setSessionSystemTokens] = useState<number | undefined>(undefined);
    const [sessionToolTokens, setSessionToolTokens] = useState<number | undefined>(undefined);
    const [sessionConversationTokens, setSessionConversationTokens] = useState<number | undefined>(undefined);
    const [pendingQueue, setPendingQueue] = useState<QueuedMessage[]>([]);
    const [backgroundTasks, setBackgroundTasks] = useState<import('./hooks/useChatSSE').BackgroundTasksState | null>(null);
    const [pendingAskUserBatch, setPendingAskUserBatch] = useState<import('./hooks/useChatSSE').AskUserBatch | null>(null);
    // Session-scoped, per-conversation memory of which side view is open in each
    // chat (restore-open-canvas-on-chat-switch). Held in memory only — keyed by
    // `pid = processId ?? bareTaskId`, NEVER persisted to localStorage/disk, so
    // it is intentionally forgotten on a full reload. `openCanvasDescriptorRef`
    // tracks the CURRENT chat's open surface continuously; the map is written only
    // on switch-away (effect cleanup) so the new chat's record can't be clobbered
    // before its restore runs.
    const openCanvasMemoryRef = useRef<Map<string, OpenCanvasMemory>>(new Map());
    const openCanvasDescriptorRef = useRef<OpenCanvasMemory>(null);
    // Thread / agent-detail / map navigation. In the main inline context this
    // is deep-linked through legacy-compatible `?view=agents` and `?agent=<id>`
    // hash params.
    const hashViewSync = variant === 'inline' && !standalone;
    // Ref to capture latest followUpInput value for stale-closure-safe draft saves
    const followUpInputRef = useRef<string>('');
    const richTextRef = useRef<RichTextInputHandle>(null);
    const selectedModeRef = useRef<ChatMode>('ask');
    // True once the mode selector has been synced from the loaded task (or the
    // user has picked a mode). Lets the sync effect re-run across task
    // snapshots — the first snapshot of a freshly enqueued chat can be a
    // synthetic process without a mode — while never clobbering a user pick.
    const modeSyncDoneRef = useRef(false);
    // True once the user (or a saved draft) chose the composer mode. Only that
    // keeps the first turn-mode sync from overriding the pick.
    const userModePickRef = useRef(false);
    const setSelectedModeFromUser = useCallback((mode: ChatMode) => {
        modeSyncDoneRef.current = true;
        userModePickRef.current = true;
        setSelectedMode(mode);
    }, []);

    const loadCounterRef = useRef(0);
    const onProcessLoadedRef = useRef(onProcessLoaded);
    onProcessLoadedRef.current = onProcessLoaded;
    useEffect(() => {
        if (processDetails) {
            onProcessLoadedRef.current?.(processDetails as AIProcess);
        }
    }, [processDetails]);
    const conversationContainerRef = useRef<HTMLDivElement>(null);
    const turnsContainerRef = useRef<HTMLDivElement>(null);
    const whisperSkillBoundaryRef = useRef<HTMLDivElement>(null);
    const isInitialLoadRef = useRef(true);
    /** Set to true the first time we initialise effortOverride from processDetails.config.
     *  Reset to false on taskId change so every new conversation gets a fresh init. */
    const effortInitializedRef = useRef(false);
    /** Set to true the first time we initialise the follow-up effort tier from the
     *  conversation's `metadata.afterEffortTier` (per-conversation read-back, AC-02),
     *  or when the user explicitly picks a tier. Prevents the init fallback from
     *  clobbering a seeded value or an in-flight pick. Reset on taskId change. */
    const afterTierInitializedRef = useRef(false);
    /** Tracks first mount of the model-override effect so we don't re-derive on initial render. */
    const modelOverrideMountedRef = useRef(false);
    const providerComposerSettingsRef = useRef<Partial<Record<ConcreteChatProvider, {
        model: string | null;
        effort: EffortLevel | null;
        tier: EffortTierKey;
    }>>>({});

    const { attachments, images, addFromPaste, addFromFileInput, addScreenshotDataUrl, removeAttachment, clearAttachments, restoreAttachments, appendRestoredAttachments, error: attachmentError, toPayload } = useFileAttachments();
    // AC-04: receive desktop-shell screenshot pushes into this conversation's draft.
    useDesktopScreenshotAttach(addScreenshotDataUrl);
    const { toasts, addToast, removeToast } = useToast();
    const textPaste = useTextPaste();
    const attachedContext = useAttachedContext();
    const restoreComposerAttachments = useCallback((snapshot: ComposerAttachments) => {
        appendRestoredAttachments(snapshot.files);
        textPaste.restorePaste(snapshot.paste);
        attachedContext.restore(snapshot.context);
    }, [appendRestoredAttachments, textPaste.restorePaste, attachedContext.restore]);
    useEffect(() => {
        for (const item of attachedContext.getItems()) {
            // Turn snippets reference this conversation's turnIndex; never carry them to another chat.
            if (item.kind === 'turn') attachedContext.remove(item.id);
        }
    }, [taskId, workspaceId, sourceSelectionId, attachedContext.getItems, attachedContext.remove]);
    // Attaching a snippet (Quick Ask "Attach" pill, turn context menu) is a
    // prelude to typing, so hand focus to the composer right away.
    const handleAttachContext = useCallback((turnIndex: number, role: 'user' | 'assistant', snippet: string) => {
        attachedContext.add(turnIndex, role, snippet);
        richTextRef.current?.focus();
    }, [attachedContext.add]);
    const { isMobile } = useBreakpoint();
    const selection = useConversationSelection();
    const { state: queueState, dispatch: queueDispatch } = useQueue();
    // Init from current refreshVersion so a fresh mount treats it as "already seen"
    const lastRefreshVersionRef = useRef(queueState.refreshVersion);
    const { state: appState, dispatch: appDispatch } = useApp();

    // Cron management
    const processId = task?.processId ?? (taskId
        ? (isQueueProcessId(taskId) ? taskId : toQueueProcessId(taskId))
        : null);
    const metadataProcess = useMemo(() => buildMetadataProcess(task, processDetails, processId), [task, processId, processDetails]);
    const loadedConversationMode = resolveLoadedTaskMode(task);
    const isProjectOrchestrator = isProjectOrchestratorChat(task, metadataProcess);
    // Persisted/live conversation identity wins over the original queue payload
    // and the draft mode. Sentinel dispatches implementation through tools.
    // Remote owners resolve from their hydrated process, never a local ID match.
    const liveConversation = scopedOwner || historyBaseUrl ? undefined : appState.processes.find(p => p.id === processId);
    const effectiveConversationMode = normalizeChatMode(liveConversation?.metadata?.mode)
        ?? normalizeChatMode(metadataProcess?.metadata?.mode)
        ?? loadedConversationMode
        ?? selectedMode;
    // A chat mounted without a workspaceId (pop-out opened with no `?workspace=`,
    // floated from a notification with none) still knows which repo it ran in:
    // the process carries it in metadata. Without this the chat has no canonical
    // origin, and every origin-scoped piece of chrome silently renders nothing.
    // While `processDetails` is loading the id stays `undefined` — the documented
    // "not known yet" state — and the origin-scoped effects re-run once it lands.
    const effectiveWorkspaceId = resolveChatWorkspaceId(workspaceId, processDetails, task);
    const owningWorkspaceId = resolveChatWorkspaceId(undefined, processDetails, task) ?? effectiveWorkspaceId;
    const browserWorkspaceId = parseRemoteCloneKey(owningWorkspaceId)?.workspaceId ?? owningWorkspaceId;
    const mcpOAuth = useChatMcpOAuthPrompts(
        JSON.stringify([historyBaseUrl, historyOwner, browserWorkspaceId, taskId, processId]), client,
        browserWorkspaceId, processId, historyOwnerAvailable,
    );
    const browserSourceClone = parseRemoteCloneKey(historyOwner) ?? parseRemoteCloneKey(owningWorkspaceId);
    const browserRoutingRef = browserWorkspaceId
        ? browserSourceClone ? buildRemoteCloneKey(browserSourceClone.serverId, browserWorkspaceId) : browserWorkspaceId
        : undefined;
    // `/compact` in-progress state (AC-02). The triggering tab uses the optimistic
    // local flag (the compact POST is blocking); reloads and other tabs derive it
    // from the persisted process metadata fetched via processes.get.
    const persistedCompaction = metadataProcess?.metadata?.compaction as
        { state?: string; customInstructions?: string; error?: string; taskId?: string; startedAt?: string; completedAt?: string } | undefined;
    // A failed compaction leaves a quiet note until the user dismisses it or
    // newer work finishes after it; the dismissal is remembered per attempt so
    // it doesn't come back on reload. The metadata itself is left as is.
    const compactionFailureSuperseded = useMemo(
        () => isCompactionFailureSuperseded(persistedCompaction, turns, metadataProcess),
        [persistedCompaction, turns, metadataProcess],
    );
    const failedCompactionKey = persistedCompaction?.state === 'failed' && persistedCompaction.error && !compactionFailureSuperseded
        ? `coc:compaction-dismissed:${processId}:${persistedCompaction.taskId ?? persistedCompaction.startedAt ?? ''}`
        : undefined;
    const [dismissedCompactionKey, setDismissedCompactionKey] = useState<string | undefined>(undefined);
    const compactionErrorDismissed = failedCompactionKey !== undefined && (dismissedCompactionKey === failedCompactionKey
        || (() => { try { return window.localStorage.getItem(failedCompactionKey) === '1'; } catch { return false; } })());
    const dismissCompactionError = useCallback(() => {
        if (!failedCompactionKey) return;
        try { window.localStorage.setItem(failedCompactionKey, '1'); } catch { /* storage unavailable */ }
        setDismissedCompactionKey(failedCompactionKey);
    }, [failedCompactionKey]);
    const compactionQueued = persistedCompaction?.state === 'queued';
    const isCompacting = compacting || persistedCompaction?.state === 'running';
    const compactInstructions = compacting ? localCompactInstructions : persistedCompaction?.customInstructions;
    const sessionModel = metadataProcess?.metadata?.model as string | undefined;
    const rawReasoningEffort = metadataProcess?.metadata?.reasoningEffort;
    const sessionReasoningEffort = rawReasoningEffort === 'low'
        || rawReasoningEffort === 'medium'
        || rawReasoningEffort === 'high'
        || rawReasoningEffort === 'xhigh'
        ? rawReasoningEffort
        : undefined;
    const workingDirectory: string | undefined = metadataProcess?.workingDirectory
        || metadataProcess?.payload?.workingDirectory
        || metadataProcess?.metadata?.workingDirectory
        || undefined;
    const rawSessionProvider = resolveActiveChatProvider(metadataProcess, metadataProcess?.metadata?.provider);
    // Capability and catalog lookups use the concrete conversation/composer provider.
    const sessionProvider = rawSessionProvider === 'codex' || rawSessionProvider === 'claude' || rawSessionProvider === 'copilot'
        ? rawSessionProvider
        : getDefaultProvider();
    const conversationProvider: ChatProvider = rawSessionProvider ?? 'copilot';
    const activeProviderSegment = metadataProcess?.activeProviderSession as {
        provider: ChatProvider;
        segmentId: string;
        firstTurnIndex: number;
    } | undefined;
    const composerProvider: ConcreteChatProvider = pendingProvider ?? conversationProvider;
    const owningServerBaseUrl = sourceBaseUrl ?? cloneBaseUrl;
    const compactionRefreshRef = useRef<(pid: string) => Promise<void>>(async () => {});
    useBotControlUpdates(owningServerBaseUrl, effectiveWorkspaceId, update => {
        if (update.processId !== processId) return;
        setTask((prev: any) => prev ? { ...prev, botControl: update.control } : prev);
        setProcessDetails((prev: any) => prev ? { ...prev, botControl: update.control,
            ...(update.compaction || update.autoCompact ? { metadata: { ...prev.metadata,
                ...(update.compaction ? { compaction: update.compaction } : {}),
                ...(update.autoCompact ? { autoCompact: update.autoCompact } : {}) } } : {}),
        } : prev);
        if (update.compaction && ['completed', 'failed', 'cancelled'].includes(update.compaction.state)) {
            void compactionRefreshRef.current(update.processId);
        }
    });
    // The composer's provider lists are not needed to show the messages; ask for them once the messages are in.
    const providerDetailsReady = !loading;
    const { models: activeProviderModels } = useModels(conversationProvider, owningServerBaseUrl, providerDetailsReady);
    const { models: availableModels } = useModels(composerProvider, owningServerBaseUrl, providerDetailsReady);
    // Per-provider, per-model reasoning-effort preferences for mid-conversation model-swap re-derive.
    const reasoningEfforts = useProviderReasoningEfforts(composerProvider, owningServerBaseUrl, providerDetailsReady);
    const { tiers: followUpEffortTierMap, loading: followUpEffortTiersLoading } = useProviderEffortTiers(composerProvider, owningServerBaseUrl, undefined, providerDetailsReady);
    const followUpHasTiers = !followUpEffortTiersLoading && (['low', 'medium', 'high'] as EffortTierKey[]).some(k => !!followUpEffortTierMap[k]?.model);
    const useFollowUpEffortTierMode = isEffortLevelsEnabled() && followUpHasTiers;
    const pickableModels = selectPickableModels(availableModels);
    const modelCommand = useModelCommand(pickableModels);
    const { providers: rawFollowUpProviders, loading: followUpProvidersLoading } = useAgentProviders(owningServerBaseUrl, providerDetailsReady);
    const followUpProviderOptions = useMemo<AgentSelectorProvider[]>(() => rawFollowUpProviders
        .filter(provider => isConcreteChatProvider(provider.id))
        .map(provider => provider.id === conversationProvider
            ? { ...provider, id: provider.id as ConcreteChatProvider, enabled: true, available: true, reason: undefined }
            : { ...provider, id: provider.id as ConcreteChatProvider }), [rawFollowUpProviders, conversationProvider]);

    const handleFollowUpProviderChange = useCallback((provider: ConcreteChatProvider) => {
        providerComposerSettingsRef.current[composerProvider] = {
            model: modelCommand.modelOverride,
            effort: effortOverride,
            tier: selectedFollowUpEffortTier,
        };
        const restored = providerComposerSettingsRef.current[provider];
        setPendingProvider(provider === conversationProvider ? null : provider);
        setFollowUpCustomModelEffort(null);
        modelCommand.setModelOverride(restored?.model ?? null);
        setEffortOverride(restored?.effort ?? null);
        if (restored?.tier) setSelectedFollowUpEffortTier(restored.tier);
    }, [composerProvider, conversationProvider, effortOverride, modelCommand.modelOverride, modelCommand.setModelOverride, selectedFollowUpEffortTier]);
    const cronEnabled = isCronEnabled();
    const canvasEnabled = isCanvasEnabled();
    const browserEnabled = useBrowserToolEnabled(workspaceClosed ? undefined : browserRoutingRef);
    const handleBrowserModeChange = useCallback((browserMode: boolean) => {
        const update = (prev: any) => prev ? { ...prev, metadata: { ...prev.metadata, browserMode } } : prev;
        setProcessDetails(update);
        setTask(update);
    }, []);
    const slashCommandFeatures = useMemo(() => ({ cronEnabled, canvasEnabled, browserEnabled }), [cronEnabled, canvasEnabled, browserEnabled]);
    const augmentedSkills = useMemo(
        () => mergeSkillsWithMeta(skills, getMetaSkillItems(slashCommandFeatures), slashCommandFeatures),
        [skills, slashCommandFeatures],
    );
    const slashCommands = useSlashCommands(augmentedSkills, slashCommandFeatures);

    useEffect(() => {
        setPendingProvider(null);
        providerComposerSettingsRef.current = {};
    }, [taskId]);
    useEffect(() => {
        if (pendingProvider === conversationProvider) setPendingProvider(null);
    }, [conversationProvider, pendingProvider]);

    const cronsHook = useCrons(workspaceId, processId);
    const [cronPanelOpen, setCronPanelOpen] = useState(false);
    const [renameOpen, setRenameOpen] = useState(false);

    const bareTaskId = isQueueProcessId(taskId) ? toTaskId(taskId) : taskId;
    // Decision cards: stored state, close_decision calls in the conversation, and taps made here.
    const decisionHost = useMemo<DecisionHost>(() => ({
        settled: { ...settledFromStored(processDetails?.decisions), ...settledFromTurns(turns) },
        ...(processId ? { answer: (id: string, _option: number, label: string) => answerDecision(client, processId, id, label) } : {}),
    }), [processDetails?.decisions, turns, processId, client]);
    // Conversation identity used to key the per-chat open-view memory and the
    // quick-ask sidenotes: `processId ?? bareTaskId`, so a chat is one identity
    // whether or not its process has resolved yet.
    const canvasPid = processId ?? bareTaskId;
    const quickAsk = useQuickAskSidenotes(canvasPid ?? undefined, workspaceId);
    const workspaceRootPath = useMemo(() => {
        const workspace = appState.workspaces.find((ws: any) => ws.id === effectiveWorkspaceId);
        return typeof workspace?.rootPath === 'string' ? workspace.rootPath : '';
    }, [appState.workspaces, effectiveWorkspaceId]);
    // Repo list (local + aggregated REMOTE clones). Read here rather than at the
    // implement-targets block below because the remote-URL resolver needs it too.
    const reposCtx = useReposOptional();
    // `undefined` while the remote identity is UNKNOWN, `null` once it is known
    // this workspace has no remote. Origin-scoped consumers must not treat the
    // unknown window as "no remote": that resolves to `local_<workspaceId>`, an
    // origin no PR data lives under. `appState.workspaces` holds only the LOCAL
    // server's workspaces, so a chat owned by a remote clone resolves through the
    // repos list / a git-info probe instead — see `useWorkspaceRemoteUrl`.
    const workspaceRemoteUrl = useWorkspaceRemoteUrl(
        appState.workspaces,
        reposCtx?.repos,
        effectiveWorkspaceId,
    );

    // ── Implement-plan target repos (AC-02/AC-06) ──────────────────────────
    // Build the selectable target list from the dashboard repo list: current repo
    // + local repos + ONLINE remote clones (offline hidden). Gated by existing
    // remote-server availability (no new flag): when remote shell is OFF, or we
    // are outside a ReposProvider (pop-out window), the card keeps its local-only
    // UI by receiving no extra targets.
    const workspaceName = useMemo(() => {
        const workspace = appState.workspaces.find((ws: any) => ws.id === effectiveWorkspaceId);
        return typeof workspace?.name === 'string' ? workspace.name : undefined;
    }, [appState.workspaces, effectiveWorkspaceId]);
    // Remote identity of the SOURCE workspace (where the plan file lives). The
    // implement card must never treat a remote-sourced plan as local: its plan
    // path only exists on the source machine. Resolution order: aggregated repo
    // entry (authoritative remote marker + baseUrl) → clone registry (remote
    // tabs register id→baseUrl without a ReposProvider) → membership in this
    // server's own workspace list (an id this server does not own is not local).
    const sourceRemoteInfo = useMemo(() => {
        const none = { isRemote: false, baseUrl: undefined as string | undefined, serverLabel: undefined as string | undefined };
        if (!workspaceId) return none;
        if (scopedOwner) return { ...none, isRemote: !!scopedOwner.baseUrl, baseUrl: scopedOwner.baseUrl };
        const repoWs = reposCtx?.repos?.find((r: any) => r?.workspace?.id === workspaceId)?.workspace;
        if (repoWs && isRemoteWorkspace(repoWs)) {
            return { isRemote: true, baseUrl: repoWs.baseUrl, serverLabel: repoWs.remote.serverLabel };
        }
        const baseUrl = lookupCloneBaseUrl(workspaceId);
        if (baseUrl) return { isRemote: true, baseUrl, serverLabel: undefined };
        const knownLocal = appState.workspaces.some((ws: any) => ws?.id === workspaceId);
        return { ...none, isRemote: appState.workspaces.length > 0 && !knownLocal };
    }, [reposCtx?.repos, appState.workspaces, workspaceId, scopedOwner]);
    const implementTargets = useMemo(() => {
        if (!reposCtx) return undefined;
        return buildImplementTargets(reposCtx.repos, {
            workspaceId,
            label: workspaceName,
            workingDirectory: workspaceRootPath || undefined,
            remoteUrl: workspaceRemoteUrl,
            isRemote: sourceRemoteInfo.isRemote,
            baseUrl: sourceRemoteInfo.baseUrl,
            serverLabel: sourceRemoteInfo.serverLabel,
        });
    }, [reposCtx, reposCtx?.repos, workspaceId, workspaceName, workspaceRootPath, workspaceRemoteUrl, sourceRemoteInfo]);

    // Resolve the Style flag from the server that owns this process, so a remote
    // conversation follows its own server's setting, not the local one's.
    const chatStyleSelectorEnabled = useChatStyleSelectorEnabled(sourceRemoteInfo.baseUrl);
    const chatProviderSwitchingEnabled = useChatProviderSwitchingEnabled(owningServerBaseUrl);
    useEffect(() => {
        if (!chatProviderSwitchingEnabled) setPendingProvider(null);
    }, [chatProviderSwitchingEnabled]);

    const canRetrieveConversations = useConversationRetrievalCapability(workspaceId, !workspaceClosed);

    // ── Docked source-file canvas (right panel) ─────────────────────────────
    // Mutually exclusive with the whisper diff: opening either closes the other
    // (one chat-side view at a time). AI canvases are not in this set — they are tabs in the shared
    // right panel and never take width from the conversation.
    const sourceCanvas = useSourceCanvasState({
        onOpen: () => whisperDiff.close(),
    });
    const sourceCanvasResize = useResizablePanel({
        initialWidth: 560,
        minWidth: 320,
        maxWidth: 1100,
        storageKey: `coc.sourceCanvasPanel.width${workspaceId ? `.${encodeURIComponent(workspaceId)}` : ''}`,
        direction: 'right',
    });

    // ── Transient read-only whisper diff panel (right panel) ────────────────
    // Opened when a user clicks an edited file in a whisper group's changed-file
    // popover (via the `coc-open-whisper-diff` window event). Mutually exclusive
    // with the source canvas (see above).
    const whisperDiff = useWhisperDiffPanelState({
        onOpen: () => sourceCanvas.close(),
    });
    const whisperDiffState = useWhisperDiffState(whisperDiff.ctx);
    const whisperDiffResize = useResizablePanel({
        initialWidth: 560,
        minWidth: 320,
        maxWidth: 1100,
        storageKey: `coc.whisperDiffPanel.width${workspaceId ? `.${encodeURIComponent(workspaceId)}` : ''}`,
        direction: 'right',
    });

    // The unified right panel, when one is on screen for THIS chat (AC-04).
    // Null with the flag off, outside a dock host (pop-outs, note/PR/work-item
    // chat panels), or while the panel is showing another chat's tabs — in all
    // of those the entry points below keep their existing sibling columns.
    const unifiedPanelHost = useUnifiedPanelHostForChat(taskId);
    useBrowserControlScope(unifiedPanelHost || isPopOut ? browserRoutingRef : null, unifiedPanelHost?.workspaceId);

    // Commit rows in this conversation open in the panel's Git tab, so the chat
    // stays on screen; without a target they keep the workspace Git route.
    const openCommitInPanel = useMemo<ChatCommitOpener | null>(() => {
        const target = unifiedPanelHost ? chatCommitPanelTarget(unifiedPanelHost, workspaceId) : null;
        return target ? (commitHash: string) => openPanelGitCommit(appDispatch, target, commitHash) : null;
    }, [unifiedPanelHost, workspaceId, appDispatch]);

    // Path resolution for a clicked source link needs the remote-server
    // workspaces folded in, exactly as the docked canvas's own hook does — a
    // link clicked in a remote conversation names a workspace that is not in
    // `state.workspaces`, and without it nothing resolves.
    const resolvableWorkspaces = useWorkspacesWithRemote();

    // `useChatSSE` captures its callbacks when it opens the EventSource and does
    // not re-subscribe when they change, so the canvas-updated handler reads the
    // host and the workspace list through refs. Without them a stream opened
    // before the panel mounted (or before the workspaces resolved) would never
    // route an AI canvas to its tab for the life of the chat.
    const unifiedPanelHostRef = useRef(unifiedPanelHost);
    unifiedPanelHostRef.current = unifiedPanelHost;
    const resolvableWorkspacesRef = useRef(resolvableWorkspaces);
    resolvableWorkspacesRef.current = resolvableWorkspaces;

    // A clicked changed-file row dispatches its diff context on `window` rather
    // than prop-drilling through the conversation tree (mirrors the
    // `coc-open-source-canvas` bridge); open the docked panel from it.
    //
    // With a unified panel hosting this chat, the same context becomes a `diff`
    // tab instead: `whisperDiffTabInput` registers the group in the transient
    // source registry and returns the descriptor, so the panel rebuilds exactly
    // this diff. The chat's own `whisperDiff` state then never opens, which is
    // what keeps `whisperDiffColumn` null — one right-side surface, not two.
    const openWhisperDiff = whisperDiff.open;
    useEffect(() => {
        const handler = (event: Event) => {
            const detail = (event as CustomEvent).detail as WhisperDiffOpenContext | undefined;
            // Every converged context carries the group's ordered `files[]`; reject
            // anything malformed. `focusPath` (a file-row entry) is optional.
            if (!detail || !Array.isArray(detail.files)) return;
            if (unifiedPanelHost) {
                openUnifiedPanelTab(
                    unifiedPanelHost.workspaceId,
                    whisperDiffTabInput({
                        ctx: detail,
                        // The clone the edited files belong to; the host's id is
                        // only the panel's scope (a group id inside a repo group).
                        ownerWorkspaceId: workspaceId ?? unifiedPanelHost.workspaceId,
                        // The originating chat, never whichever chat is selected
                        // by the time this lands.
                        chatId: taskId,
                        workspaceRootPath,
                    }),
                );
                return;
            }
            openWhisperDiff(detail);
        };
        window.addEventListener(WHISPER_DIFF_EVENT, handler as EventListener);
        return () => window.removeEventListener(WHISPER_DIFF_EVENT, handler as EventListener);
    }, [openWhisperDiff, unifiedPanelHost, workspaceId, taskId, workspaceRootPath]);

    // The panel's `+` menu lists "Changes" only for a chat that recorded a file
    // edit, and the entry has to be there before anything is opened — so this
    // chat pushes its whole-transcript diff context into the registry the menu
    // reads. Rebuilt from `turns`, which means the entry appears as soon as the
    // first edit of a streaming turn completes, an already-open Changes tab
    // refreshes as later edits land, and a reload rebuilds it from the restored
    // history with no extra request.
    //
    // Gated on `unifiedPanelHost`: only the chat the panel is actually showing
    // publishes, so a background chat can never repoint the visible menu, and
    // the scope key keeps repos, repo groups and remote clones apart. The clone
    // the edited paths belong to travels inside the context as `workspaceId`.
    const chatChangesContext = useMemo(
        () => (unifiedPanelHost === null
            ? null
            : buildChatChangesContext(turns, {
                ownerWorkspaceId: workspaceId ?? unifiedPanelHost.workspaceId,
                chatId: taskId,
            })),
        [turns, unifiedPanelHost, workspaceId, taskId],
    );
    //
    // Gated on `loading` too, because publishing is what marks the chat
    // *resolved*: a `null` publish means "this transcript holds no file change",
    // and a restored Changes tab renders the empty diff for it. Saying that
    // while the history is still being fetched would flash the empty state over
    // a tab that is about to show a diff, so an unloaded chat publishes nothing
    // at all and the tab shows loading instead.
    useEffect(() => {
        if (unifiedPanelHost === null || loading) return;
        publishUnifiedChatChanges(
            unifiedPanelHost.workspaceId,
            taskId,
            chatChangesContext === null
                ? null
                : { ctx: chatChangesContext, workspaceRootPath },
        );
    }, [unifiedPanelHost, taskId, chatChangesContext, workspaceRootPath, loading]);
    // Withdrawal is its own effect keyed on the entry's identity alone. Folding
    // it into the publish above would tear the entry down and rebuild it on
    // every streamed turn, and a `chat-changes-<id>` tab would see its source
    // disappear mid-stream; here the entry is only dropped when this chat stops
    // being the published one — a chat switch, the panel closing, or unmount.
    const chatChangesScopeId = unifiedPanelHost?.workspaceId ?? null;
    useEffect(() => {
        if (chatChangesScopeId === null) return;
        return () => {
            // Withdraw, not publish-nothing: an un-hosted chat is unknown again,
            // never "a chat with no changes".
            withdrawUnifiedChatChanges(chatChangesScopeId, taskId);
        };
    }, [chatChangesScopeId, taskId]);

    // Every hosted chat publishes its process so the panel can show its
    // Automation tab (crons, CI auto-fix).
    const automationOwnerWorkspaceId = processId
        ? parseRemoteCloneKey(owningWorkspaceId ?? '')?.workspaceId
            ?? owningWorkspaceId ?? workspaceId ?? unifiedPanelHost?.workspaceId ?? null
        : null;
    useEffect(() => {
        if (chatChangesScopeId === null || automationOwnerWorkspaceId === null || !processId) return;
        publishChatAutomationChat(chatChangesScopeId, taskId, { ownerWorkspaceId: automationOwnerWorkspaceId, processId });
        return () => withdrawChatAutomationChat(chatChangesScopeId, taskId);
    }, [chatChangesScopeId, taskId, automationOwnerWorkspaceId, processId]);
    // Same order as the sidebar: a chat stopped before it got a title shows the
    // user's own prompt text, never the hidden style block.
    const chatTitle: string | undefined = (task?.customTitle as string | undefined) || title || task?.title || task?.displayName
        || visiblePromptText(task?.promptPreview || task?.prompt) || undefined;

    // Hosted file links use the workspace panel. Async group/folder resolution
    // belongs to the initiating chat; a later selection must not claim it.
    // Mobile and embedded chats without a matching host keep the source dock.
    const openSourceCanvas = sourceCanvas.open;
    const fileLinkRequest = useRef<AbortController | null>(null);
    useEffect(() => () => fileLinkRequest.current?.abort(),
        [taskId, sourceSelectionId, unifiedPanelHost?.workspaceId, unifiedPanelHost?.chatId]);
    const openFileRef = useCallback((fileRef: Parameters<typeof openSourceCanvas>[0], forceSourceViewer = false, serverIdentity?: string) => {
        fileLinkRequest.current?.abort();
        // A project file on another server opens from that server, never as a local path.
        const projectFile = routeProjectFileLinkNow(fileRef.fullPath, appState.workspaces, {
            serverIdentity, ownerSelectionId: sourceSelectionId,
        });
        if (projectFile?.kind === 'error') {
            addToast(projectFile.message, 'error');
            return;
        }
        if (projectFile) {
            if (unifiedPanelHost) {
                openUnifiedPanelTab(unifiedPanelHost.workspaceId, projectFileTabInput(projectFile, taskId, fileRef.line, fileRef.endLine));
            } else {
                openSourceCanvas({
                    fullPath: projectFile.absolutePath, wsId: projectFile.group.id, kind: 'code',
                    ...(projectFile.group.remote ? { routingRef: projectFile.group.selectionId } : {}),
                    ...(fileRef.line === undefined ? {} : { line: fileRef.line, endLine: fileRef.endLine }),
                });
            }
            return;
        }
        if (!unifiedPanelHost) {
            openSourceCanvas(fileRef);
            return;
        }
        const request = new AbortController();
        fileLinkRequest.current = request;
        const host = unifiedPanelHost;
        void resolveChatFileLink({
            fileRef: { ...fileRef, wsId: fileRef.wsId ?? workspaceId },
            workspaces: resolvableWorkspaces,
            sourceSelectionId,
            scopeWorkspaceId: host.workspaceId,
            chatId: taskId,
            forceSourceViewer,
        }, request.signal).then(result => {
            const current = unifiedPanelHostRef.current;
            if (request.signal.aborted || current?.workspaceId !== host.workspaceId || current.chatId !== taskId) return;
            if (result.type === 'tab') {
                openUnifiedPanelTab(host.workspaceId, result.input);
            } else {
                window.dispatchEvent(new CustomEvent(OPEN_PANEL_DIRECTORY_EVENT, { detail: result.detail }));
                if (!result.detail.handled) addToast('The folder panel is unavailable in this view.', 'error');
            }
        }).catch(err => {
            if (!request.signal.aborted) addToast(getSpaCocClientErrorMessage(err, 'Failed to open file.'), 'error');
        });
    }, [openSourceCanvas, unifiedPanelHost, resolvableWorkspaces, sourceSelectionId, taskId, workspaceId, addToast, appState.workspaces]);
    useEffect(() => {
        const handler = (event: Event) => {
            const detail = (event as CustomEvent).detail || {};
            if (detail.chatId && detail.chatId !== taskId) return;
            const filePath = typeof detail.filePath === 'string' ? detail.filePath : '';
            if (!filePath) return;
            const kind = detail.kind === 'note' || detail.kind === 'dir' ? detail.kind : 'code';
            const fileRef: Parameters<typeof openSourceCanvas>[0] = {
                fullPath: filePath,
                wsId: typeof detail.wsId === 'string' ? detail.wsId : undefined,
                line: typeof detail.line === 'number' ? detail.line : undefined,
                endLine: typeof detail.endLine === 'number' ? detail.endLine : undefined,
                sourceFilePath: typeof detail.sourceFilePath === 'string' ? detail.sourceFilePath : undefined,
                kind,
            };
            openFileRef(fileRef, detail.forceSourceViewer === true,
                typeof detail.serverIdentity === 'string' ? detail.serverIdentity : undefined);
        };
        window.addEventListener('coc-open-source-canvas', handler as EventListener);
        return () => window.removeEventListener('coc-open-source-canvas', handler as EventListener);
    }, [openFileRef, openSourceCanvas, taskId]);

    // Keep refs in sync with state for stale-closure-safe draft saves
    followUpInputRef.current = followUpInput;
    selectedModeRef.current = selectedMode;

    // `processDetails` is typically authoritative because it can flip to
    // terminal slightly ahead of `task` during SSE teardown. However, when a
    // task transitions out of `queued` (running/completed/failed/cancelled),
    // `processDetails` may still hold the initial synthesised `queued` snapshot
    // from the queue route fallback if a refresh hasn't completed yet — in
    // that window we prefer `task.status` so the pending panel can hide.
    const TASK_PRIORITY_STATUSES = new Set(['running', 'cancelling', 'completed', 'failed', 'cancelled']);
    const effectiveStatus = (() => {
        const ps = processDetails?.status;
        const ts = task?.status;
        if (ps === 'queued' && ts && TASK_PRIORITY_STATUSES.has(ts)) return ts;
        return ps ?? ts;
    })();
    const isActiveGeneration = effectiveStatus === 'running' || effectiveStatus === 'cancelling' || isStreaming;

    // ── Chat Pad: one per chat, loaded from the chat's owning server ──
    const chatPadEnabled = useChatPadEnabled();
    const chatPad = useChatPad({
        processId,
        workspaceId: scopedOwner?.workspaceId ?? workspaceId,
        enabled: chatPadEnabled,
        client,
    });
    const chatPadView = useChatPadView(processId, chatPad.aiWriteSeq);
    // The stream closes with the turn; re-read so late AI writes and edits made
    // in another view still land.
    const wasGeneratingRef = useRef(isActiveGeneration);
    useEffect(() => {
        if (wasGeneratingRef.current && !isActiveGeneration && chatPadEnabled) chatPad.reload();
        wasGeneratingRef.current = isActiveGeneration;
    }, [isActiveGeneration, chatPadEnabled, chatPad.reload]);
    const {
        isCancelling, isPending, isTerminal,
        nonRetryableFollowUpError, inputDisabled, disabledPlaceholder, noSessionForFollowUp,
    } = deriveFollowUpAvailability({
        effectiveStatus, processDetails, task, loading, sessionExpired,
        stoppedChatResumeUnavailableError: getStoppedChatResumeUnavailableMessage(processDetails)
            ?? getStoppedChatResumeUnavailableMessage(task),
    });
    const planChatBusy = sending || isActiveGeneration || (pendingQueue?.length ?? 0) > 0;

    const createdFiles = useMemo(() => scanTurnsForCreatedFiles(turns), [turns]);
    const conversationSourceFiles = useConversationSourceFiles(turns, workspaceId);

    // ── Agents view: spatial tree of this chat's recursive sub-agent runs ──
    const {
        agentRoot, hasSubAgents, selectedAgentNode, effectiveNav, selectedAgentId,
        showAgentDetail, subAgentTurns, subAgentPath, handleSelectAgent, handleOpenMap, openAgentDetail,
    } = useAgentNavigation({
        turns,
        rootTitle: (task?.customTitle as string | undefined) || title || task?.title || task?.displayName,
        status: effectiveStatus,
        taskId,
        hashViewSync,
    });
    // A terminal *failed* chat can always be re-run from its original payload via
    // the queue retry endpoint, regardless of whether a resumable session was
    // saved. This single flag drives every "Retry task" affordance: the
    // no-session notice (state 1) and the otherwise dead-end inline error shown
    // when the chat can't be continued (state 3, `nonRetryableFollowUpError`).
    const canRetryFailedTask = effectiveStatus === 'failed'
        && processDetails !== null
        && !readOnly
        && effectiveNav.kind !== 'agent'
        && !isPending;

    // Compute the follow-up mode pill set, optionally appending Ralph when
    // the chat is eligible for in-place promotion. Eligibility:
    //   - completed (no in-flight turn or queued follow-ups)
    //   - payload mode === 'ask' (autopilot/ralph already-Ralph excluded)
    //   - no existing Ralph context (already-Ralph chats hide the pill)
    //   - not read-only
    // The Ralph pill is also omitted when the consumer pinned `allowedModes`.
    const effectiveAllowedModes = useMemo<ChatMode[] | undefined>(() => {
        if (allowedModes) return allowedModes;
        const ralphCtx = getRalphContext(task);
        const payloadMode = resolveLoadedTaskMode(task);
        // Sentinel is a terminal conversation mode: its identity lives in
        // `metadata.mode`, so a per-turn switch would demote the sentinel.
        // Pinning the set to Sentinel locks the pill (cycleMode over a
        // single-entry list is a no-op) and stops the coercion effect below
        // from rewriting the mode to Ask. Deliberately not gated on the
        // sentinel feature flag — turning the flag off must not reopen
        // demotion of an existing sentinel chat.
        if (payloadMode === 'sentinel') return ['sentinel'];
        const noPending = (pendingQueue?.length ?? 0) === 0;
        const ralphEligible = isRalphEnabled()
            && !readOnly
            && !ralphCtx
            && payloadMode === 'ask'
            && effectiveStatus === 'completed'
            && noPending;
        if (!ralphEligible) return undefined;
        return ['ask', 'autopilot', 'ralph'];
    }, [allowedModes, task, effectiveStatus, readOnly, pendingQueue]);

    // Coerce stored modes back to an option that is currently rendered.
    useEffect(() => {
        const allowed = effectiveAllowedModes ?? ['ask', 'autopilot'];
        if (!allowed.includes(selectedMode)) {
            setSelectedMode(allowed.includes('ask') ? 'ask' : allowed[0]);
        }
    }, [selectedMode, effectiveAllowedModes]);

    // Plan and goal files detected in the conversation (AC-01).
    const {
        detectedPlanFile, detectedPlanCanvas, effectivePlanPath, effectivePlanCanvasId, switchablePlanFiles, detectedGoalFile,
    } = useDetectedPlanArtifacts({ createdFiles, turns, planPath, explicitPlanPath, persistedPlanCanvasId: task?.metadata?.planCanvasId });

    const handleCopySelected = useCallback(async () => {
        if (!turnsContainerRef.current || selection.selectedTurns.size === 0) return;
        try {
            const html = snapshotConversation(turnsContainerRef.current, {
                selectedIndices: selection.selectedTurns,
            });
            // Rich-HTML flavor: embed self-contained KaTeX styling (no-op without
            // math). Plain-text flavor: original TeX source of the selected turns.
            const selectedSource = turnsRef.current.filter(
                t => t.turnIndex !== undefined && selection.selectedTurns.has(t.turnIndex),
            );
            await copyHtmlToClipboard(embedMathCssForCopy(html), formatConversationAsText(selectedSource));
            selection.stopSelecting();
        } catch (e) {
            console.error('Copy selected HTML failed:', e);
        }
    }, [selection]);

    // Deduplicate: remove the detected plan file from the regular files list.
    const displayFiles = useMemo(() => (
        effectivePlanPath
            ? createdFiles.filter(f => f.filePath !== effectivePlanPath)
            : createdFiles
    ), [createdFiles, effectivePlanPath]);

    // Persist detected plan path to process metadata (fire at most once per load)
    const planPatchedRef = useRef(false);
    useEffect(() => {
        if (planPatchedRef.current) return;
        if (!detectedPlanFile || planPath || task?.metadata?.planFilePath || !processId) return;
        planPatchedRef.current = true;
        chatRpc(client).updateChat({ chat: { id: processId, metadata: { planFilePath: detectedPlanFile } }, updateMask: { paths: ['metadata'] } })
            .then(({ chat }) => {
                if (chat) setTask((prev: any) => prev ? { ...prev, metadata: chat.metadata } : prev);
            })
            .catch(() => { /* best-effort persist */ });
    }, [detectedPlanFile, planPath, task?.metadata?.planFilePath, processId]); // eslint-disable-line react-hooks/exhaustive-deps

    // Persist a detected plan canvas to process metadata (best-effort, once per
    // load). Only when no file-based plan exists — file plans take precedence.
    const planCanvasPatchedRef = useRef(false);
    useEffect(() => {
        if (planCanvasPatchedRef.current) return;
        if (!detectedPlanCanvas || detectedPlanFile || planPath || task?.metadata?.planCanvasId || !processId) return;
        planCanvasPatchedRef.current = true;
        chatRpc(client).updateChat({ chat: { id: processId, metadata: { planCanvasId: detectedPlanCanvas.canvasId, planFilePath: detectedPlanCanvas.title } }, updateMask: { paths: ['metadata'] } })
            .then(({ chat }) => {
                if (chat) setTask((prev: any) => prev ? { ...prev, metadata: chat.metadata } : prev);
            })
            .catch(() => { /* best-effort persist */ });
    }, [detectedPlanCanvas, detectedPlanFile, planPath, task?.metadata?.planCanvasId, processId]); // eslint-disable-line react-hooks/exhaustive-deps

    // Persist detected goal file path to process metadata (fire at most once per load)
    const goalPatchedRef = useRef(false);
    useEffect(() => {
        if (goalPatchedRef.current) return;
        if (!detectedGoalFile || task?.metadata?.goalFilePath || !processId) return;
        goalPatchedRef.current = true;
        chatRpc(client).updateChat({ chat: { id: processId, metadata: { goalFilePath: detectedGoalFile } }, updateMask: { paths: ['metadata'] } })
            .then(({ chat }) => {
                if (chat) setTask((prev: any) => prev ? { ...prev, metadata: chat.metadata } : prev);
            })
            .catch(() => { /* best-effort persist */ });
    }, [detectedGoalFile, task?.metadata?.goalFilePath, processId]); // eslint-disable-line react-hooks/exhaustive-deps

    // Reset patch guard when switching tasks
    useEffect(() => {
        planPatchedRef.current = false;
        goalPatchedRef.current = false;
        effortInitializedRef.current = false;
        afterTierInitializedRef.current = false;
        setFollowUpCustomModelEffort(null);
        setChatStyleOverride(null);
        modelOverrideMountedRef.current = false;
        setEffortOverride(null);
        setCompacting(false);
        setLocalCompactInstructions(undefined);
    }, [taskId]);

    // ── Resolve existing implementation runs from task metadata ─────────
    const resolvedRuns = useImplementationRuns({ client, processId, taskId, task, setTask, scopedOwner, queueState });

    // Reactively sync title, customTitle, lastMessagePreview, and status from
    // process-updated WS events (via AppContext).
    useEffect(() => {
        if (!processId || scopedOwner) return;
        const proc = appState.processes.find((p: any) => p.id === processId);
        if (!proc) return;
        setTask((prev: any) => {
            if (!prev) return prev;
            const titleChanged = proc.title !== undefined && prev.title !== proc.title;
            const customTitleChanged = proc.customTitle !== undefined && prev.customTitle !== proc.customTitle;
            const previewChanged = proc.lastMessagePreview !== undefined && prev.lastMessagePreview !== proc.lastMessagePreview;
            const statusChanged = proc.status && prev.status !== proc.status;
            if (!titleChanged && !customTitleChanged && !previewChanged && !statusChanged) return prev;
            const next: any = { ...prev };
            if (titleChanged) { next.title = proc.title; next.displayName = proc.customTitle || proc.title; }
            if (customTitleChanged) { next.customTitle = proc.customTitle; next.displayName = proc.customTitle || prev.title || prev.displayName; }
            if (previewChanged) next.lastMessagePreview = proc.lastMessagePreview;
            if (statusChanged) next.status = proc.status;
            return next;
        });
    }, [processId, appState.processes, scopedOwner]);

    // Tracks the previous `task.status` so a one-shot conversation refresh
    // can fire when the task transitions out of `queued`. Declared here; the
    // effect that uses it is defined below `refreshConversation`.
    const prevStatusRef = useRef<string | undefined>(undefined);

    // Seed tokenLimit from the session provider's model catalog as soon as
    // sessionModel is known.
    // Only runs when sessionTokenLimit is still undefined to avoid clobbering
    // a value already received via SSE (conversation-snapshot / token-usage).
    useEffect(() => {
        if (!sessionModel || sessionTokenLimit !== undefined) return;
        const info = activeProviderModels.find((m: ModelInfo) => m.id === sessionModel);
        if (info?.tokenLimit && info.tokenLimit > 0) {
            setSessionTokenLimit(info.tokenLimit);
        }
    }, [activeProviderModels, sessionModel, sessionTokenLimit]);

    // Seed session token state from a freshly-fetched process record so the
    // ContextWindowIndicator shows real usage immediately on cold load —
    // including completed / non-running chats that never open the SSE stream
    // (the only other source of this data; `useChatSSE` gates on
    // `task.status === 'running'`). Each setter is guarded by a numeric type
    // check, mirroring the `conversation-snapshot` SSE handler, so absent
    // fields never clobber existing/SSE values with `undefined`. The persisted
    // AIProcess fields map to the `session*` aliases the indicator consumes.
    const seedSessionTokensFromProcess = useCallback((loadedProcess: any) => {
        if (!loadedProcess) return;
        if (typeof loadedProcess.tokenLimit === 'number') setSessionTokenLimit(loadedProcess.tokenLimit);
        if (typeof loadedProcess.currentTokens === 'number') setSessionCurrentTokens(loadedProcess.currentTokens);
        if (typeof loadedProcess.systemTokens === 'number') setSessionSystemTokens(loadedProcess.systemTokens);
        if (typeof loadedProcess.toolDefinitionsTokens === 'number') setSessionToolTokens(loadedProcess.toolDefinitionsTokens);
        if (typeof loadedProcess.conversationTokens === 'number') setSessionConversationTokens(loadedProcess.conversationTokens);
    }, []);

    // Derive effort picker options from the effective model (override or session model).
    // `chatEffectiveModelInfo` drives both option-set and disabled state so that
    // switching model mid-conversation updates the pill immediately.
    const composerSessionModel = pendingProvider ? undefined : sessionModel;
    const chatEffectiveModelId = modelCommand.modelOverride ?? composerSessionModel;
    const chatEffectiveModelInfo = availableModels.find((m: ModelInfo) => m.id === chatEffectiveModelId);
    const sessionModelInfo = activeProviderModels.find((m: ModelInfo) => m.id === sessionModel);
    const effortOptions = buildEffortOptionsForModel(chatEffectiveModelInfo?.supportedReasoningEfforts);
    // Disable the effort picker when the model's capabilities explicitly report no reasoning support.
    const effortPickerDisabled = Boolean(chatEffectiveModelInfo && chatEffectiveModelInfo.capabilities?.supports.reasoningEffort === false);

    // ── Effort initialisation from the conversation's recorded effort (§5.1) ──
    // Fires once per task load when processDetails becomes available. The
    // process record keeps the latest turn's effort in `metadata.reasoningEffort`
    // (follow-ups update it like `metadata.model`), so reopening a chat restores
    // the effort the last turn ran with instead of resetting it.
    // `sessionModelInfo` is included so that if models load after processDetails,
    // the validation against supportedReasoningEfforts still runs.
    useEffect(() => {
        if (!processDetails || effortInitializedRef.current) return;
        effortInitializedRef.current = true;
        const configEffort = ((processDetails as any)?.metadata?.reasoningEffort
            ?? (processDetails as any)?.config?.reasoningEffort) as string | undefined;
        const supported = sessionModelInfo?.supportedReasoningEfforts;
        const capSupports = !sessionModelInfo || sessionModelInfo.capabilities?.supports.reasoningEffort !== false;
        const derived = deriveEffort(configEffort, supported, capSupports);
        setEffortOverride(derived);
        if (derived !== null) {
            console.debug('[coc-effort-auto-derive]', {
                trigger: 'existing-chat-init',
                modelId: sessionModel,
                derivedEffort: derived,
            });
        }
    }, [processDetails, sessionModelInfo]); // eslint-disable-line react-hooks/exhaustive-deps

    // ── Mid-conversation model-override swap re-derive (§5.4) ──
    // Fires when the user picks a different model override.
    // Skipped on initial mount so it doesn't clobber the init effect above.
    useEffect(() => {
        if (!modelOverrideMountedRef.current) {
            modelOverrideMountedRef.current = true;
            return;
        }
        const preferred = reasoningEfforts[chatEffectiveModelId ?? ''];
        const supported = chatEffectiveModelInfo?.supportedReasoningEfforts;
        const capSupports = !chatEffectiveModelInfo || chatEffectiveModelInfo.capabilities?.supports.reasoningEffort !== false;
        const derived = deriveEffort(preferred, supported, capSupports);
        setEffortOverride(derived);
        if (derived !== null) {
            console.debug('[coc-effort-auto-derive]', {
                trigger: 'model-swap',
                modelId: chatEffectiveModelId,
                derivedEffort: derived,
            });
        }
    }, [modelCommand.modelOverride]); // eslint-disable-line react-hooks/exhaustive-deps

    // ── Validation guard: clear effort when model loads and stored effort is unsupported (§5.1 edge) ──
    // Handles the case where processDetails loaded before models, so the init ran
    // with an unknown model. Once models load, re-validate.
    useEffect(() => {
        if (!effortOverride || !chatEffectiveModelInfo) return;
        const supported = chatEffectiveModelInfo.supportedReasoningEfforts;
        if (supported && supported.length > 0 && !supported.includes(effortOverride)) {
            setEffortOverride(null);
        }
    }, [chatEffectiveModelInfo, effortOverride]);

    /** Records that the user has explicitly picked — prevents mid-conversation
     *  re-derives from accidentally overwriting an in-flight pick. */
    const handleEffortChange = useCallback((effort: EffortLevel | null) => {
        setEffortOverride(effort);
    }, []);

    // Restore the follow-up effort tier per conversation (AC-02). Prefer the
    // per-conversation seed persisted on the process record
    // (`metadata.afterEffortTier`); fall back to the workspace-global last choice,
    // then `medium`. Runs once per chat and is finalised only once the process
    // record loads, so a later PATCH (AC-03) or an in-flight pick is not reverted.
    useEffect(() => {
        if (afterTierInitializedRef.current) return;
        const seededCustom = (processDetails as any)?.metadata?.afterCustomModelEffort;
        if (seededCustom && typeof seededCustom.model === 'string' && seededCustom.model) {
            setFollowUpCustomModelEffort({
                model: seededCustom.model,
                reasoningEffort: typeof seededCustom.reasoningEffort === 'string' ? seededCustom.reasoningEffort : null,
            });
        }
        const seeded = (processDetails as any)?.metadata?.afterEffortTier;
        if (seeded === 'very-low' || seeded === 'low' || seeded === 'medium' || seeded === 'high') {
            afterTierInitializedRef.current = true;
            setSelectedFollowUpEffortTier(seeded);
            return;
        }
        const stored = localStorage.getItem(`coc:effort-tier:${workspaceId ?? 'default'}`);
        setSelectedFollowUpEffortTier(stored === 'low' || stored === 'medium' || stored === 'high' ? stored : 'medium');
        // Only lock in the fallback once the process record has actually loaded;
        // until then a later-arriving seeded value can still take precedence.
        if (processDetails) afterTierInitializedRef.current = true;
    }, [processDetails, workspaceId]); // eslint-disable-line react-hooks/exhaustive-deps

    function handleFollowUpChatStyleChange(style: ChatStyle) {
        setChatStyleOverride(style);
    }

    // When the selected tier becomes unconfigured, fall back to the first configured tier.
    useEffect(() => {
        if (!useFollowUpEffortTierMode) return;
        const effective = resolveEffectiveTier(selectedFollowUpEffortTier, followUpEffortTierMap);
        if (effective !== selectedFollowUpEffortTier) {
            setSelectedFollowUpEffortTier(effective);
        }
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [useFollowUpEffortTierMode, followUpEffortTierMap]);

    // Persist the follow-up effort tier per conversation (AC-03). Apply the change
    // optimistically, then PATCH `metadata.afterEffortTier` in the background
    // (best-effort — keep the UI value and log on failure). This no longer writes
    // the workspace-global `coc:effort-tier` key, so one chat's tier can't leak
    // into another. `afterTierInitializedRef` marks the pick so the read-back
    // init can't overwrite it if the process record loads afterwards.
    function handleFollowUpEffortTierChange(tier: EffortTierKey) {
        afterTierInitializedRef.current = true;
        const hadCustom = followUpCustomModelEffort !== null;
        setFollowUpCustomModelEffort(null);
        setSelectedFollowUpEffortTier(tier);
        if (!processId) return;
        chatRpc(client).updateChat({ chat: { id: processId, metadata: { afterEffortTier: tier, ...(hadCustom ? { afterCustomModelEffort: null } : {}) } }, updateMask: { paths: ['metadata'] } })
            .then(({ chat }) => {
                if (chat) {
                    setProcessDetails((prev: any) => (prev ? { ...prev, metadata: chat.metadata } : prev));
                }
            })
            .catch((err: unknown) => {
                console.warn('[coc-after-effort-tier] failed to persist tier', err);
            });
    }

    function handleFollowUpCustomModelEffortChange(custom: CustomModelEffort | null) {
        afterTierInitializedRef.current = true;
        setFollowUpCustomModelEffort(custom);
        if (!processId) return;
        chatRpc(client).updateChat({ chat: { id: processId, metadata: { afterCustomModelEffort: custom ? { ...custom } : null } }, updateMask: { paths: ['metadata'] } })
            .then(({ chat }) => {
                if (chat) {
                    setProcessDetails((prev: any) => (prev ? { ...prev, metadata: chat.metadata } : prev));
                }
            })
            .catch((err: unknown) => {
                console.warn('[coc-after-custom-model-effort] failed to persist custom model', err);
            });
    }

    const pinnedFile = createdFiles.at(-1);

    const setTurnsAndRef = useCallback((next: ClientConversationTurn[] | ((prev: ClientConversationTurn[]) => ClientConversationTurn[])) => {
        const resolved = typeof next === 'function' ? next(turnsRef.current) : next;
        turnsRef.current = resolved;
        setTurns(resolved);
        if (taskId && !resolved.some(t => t.streaming)) {
            // An empty snapshot (a load reset, or a page whose boundary is not
            // known yet) never replaces a cached conversation.
            const cacheable = historyRef.current?.cacheTurns(resolved) ?? resolved;
            if (cacheable.length) appDispatch({ type: 'CACHE_CONVERSATION', processId: conversationStateKey, turns: cacheable, ...(pagingEnabled ? { paged: true } : {}) });
        }
    }, [taskId, conversationStateKey, appDispatch, pagingEnabled]);

    // Stay on the newest message while late content (PR chips, relay rows,
    // cards) grows, until the user scrolls up or a target link takes over.
    const bottomPin = useStickToBottom(conversationContainerRef, `${conversationStateKey}|${effectiveNav.kind}`, !loading);

    const resetHistoryScroll = useCallback(() => {
        isInitialLoadRef.current = true;
        setIsScrolledUp(false);
    }, []);
    const historyPaging = useChatHistoryPaging({
        enabled: pagingEnabled,
        scopeKey: `${conversationStateKey}|${historyOwner ?? ''}|${historyBaseUrl ?? ''}`,
        client,
        workspaceId: scopedOwner?.workspaceId ?? (pagingEnabled ? workspaceId : undefined),
        processId, turns, turnsRef, setTurns: setTurnsAndRef,
        scrollRef: conversationContainerRef, onReset: resetHistoryScroll,
    });
    historyRef.current = historyPaging;
    const getOwnerProcess = useCallback(async (id: string, accept: () => boolean = () => true) => {
        if (!readScope.active || activeReadScope.current !== readScope) throw new ObsoleteChatReadError();
        const request = ++readScope.request;
        readScope.pending = true;
        setReadPending(true);
        const isCurrent = () => readScope.active && activeReadScope.current === readScope
            && request === readScope.request && accept();
        try {
            const data = await historyPaging.readProcess(id, isCurrent);
            if (!isCurrent()) throw new ObsoleteChatReadError();
            setReadError(null);
            return data;
        } catch (err) {
            if (err instanceof ObsoleteChatReadError || !isCurrent()) {
                throw new ObsoleteChatReadError();
            }
            setReadError({
                scope: readScope, recovery: 'refresh', processId: id,
                message: err instanceof Error ? err.message : 'Could not refresh the owning conversation.',
            });
            throw err;
        } finally {
            if (request === readScope.request) {
                readScope.pending = false;
                if (readScope.active && activeReadScope.current === readScope) setReadPending(false);
            }
        }
    }, [historyPaging.readProcess, readScope]);
    useEffect(() => {
        if (pagingEnabled === null || loading || (pagingEnabled && !historyPaging.history)) return;
        const navigate = (event?: Event) => {
            const detail = (event as CustomEvent | undefined)?.detail;
            if (detail?.taskId && detail.taskId !== taskId) return;
            if (detail?.ownerKey && detail.ownerKey !== conversationStateKey) return;
            if (!detail && targetTurnIndex == null) {
                const path = window.location.hash.split('?')[0];
                const linkedChat = path.split('/').at(-1);
                if (path.includes('/') && linkedChat !== encodeURIComponent(taskId) && linkedChat !== encodeURIComponent(processId ?? '')) return;
            }
            const params = new URLSearchParams(window.location.hash.split('?')[1] ?? window.location.search);
            const raw = detail?.turnIndex ?? targetTurnIndex ?? params.get('turnIndex') ?? params.get('turn');
            if (raw != null && /^\d+$/.test(String(raw)) && Number.isSafeInteger(Number(raw))) {
                bottomPin.release();
                if (pagingEnabled) void historyPaging.navigateToTurn(Number(raw));
                else if (conversationContainerRef.current) scrollToTurnElement(conversationContainerRef.current, Number(raw));
            }
        };
        navigate();
        window.addEventListener('hashchange', navigate);
        window.addEventListener('coc-jump-to-turn', navigate);
        return () => {
            window.removeEventListener('hashchange', navigate);
            window.removeEventListener('coc-jump-to-turn', navigate);
        };
    }, [pagingEnabled, loading, taskId, processId, conversationStateKey, targetTurnIndex, !!historyPaging.history]); // eslint-disable-line react-hooks/exhaustive-deps

    const removeStreamingPlaceholder = useCallback(() => {
        setTurnsAndRef(prev => {
            const last = prev[prev.length - 1];
            return last?.role === 'assistant' && last.streaming ? prev.slice(0, -1) : prev;
        });
    }, [setTurnsAndRef]);

    // Toggle the optimistic `/compact` in-progress state for this tab (AC-02).
    // useSendMessage calls this `true` (with typed instructions) when compaction
    // starts and `false` when it settles.
    const handleCompactingChange = useCallback((running: boolean, instructions?: string) => {
        setCompacting(running);
        setLocalCompactInstructions(running ? instructions : undefined);
    }, []);

    const refreshConversation = useCallback(async (pid: string, accept?: () => boolean, staleReads = 0) => {
        try {
            const pending = getOwnerProcess(pid, accept);
            const request = readScope.request;
            const data = await pending;
            if (!readScope.active || activeReadScope.current !== readScope || request !== readScope.request || accept?.() === false) return;
            const process = data?.process;
            if (process) setTask((prev: any) => ({
                ...(prev ?? chatTaskFromProcess(taskId, pid, process)),
                status: process.status, title: process.title,
                customTitle: process.customTitle, metadata: process.metadata,
            }));
            setProcessDetails(data?.process || null);
            // Re-seed the context-window meter from the refreshed record. This is
            // the deterministic delivery channel for a post-`/compact` usage
            // refresh: SSE only streams while the task is running, but the send
            // path always refreshes here on settle. Idempotent elsewhere, and
            // each setter is type-guarded so absent fields never clobber live
            // SSE values.
            seedSessionTokensFromProcess(data?.process);
            // A stored reply that is only the start of the one on screen (a
            // streaming write that stopped early) must not shrink the page.
            // After the last re-read the stored copy stands: the server rewrote it.
            const storedTurns = getConversationTurns(data);
            const { turns: refreshedTurns, stale } = staleReads < STALE_READ_RETRY_MS.length
                ? keepLongerTurns(turnsRef.current, storedTurns)
                : { turns: storedTurns, stale: [] };
            if (stale.length) {
                // Read again until the store has the whole reply.
                const timer = setTimeout(() => {
                    staleReadTimers.current.delete(timer);
                    void refreshConversationRef.current?.(pid, accept, staleReads + 1);
                }, STALE_READ_RETRY_MS[staleReads]);
                staleReadTimers.current.add(timer);
            }
            // Preserve client-only costTimeMs across server refresh
            setTurnsAndRef(prev => {
                const costTimeMap = new Map<number, number>();
                for (const t of prev) {
                    if (t.costTimeMs != null && t.turnIndex != null) {
                        costTimeMap.set(t.turnIndex, t.costTimeMs);
                    }
                }
                if (costTimeMap.size === 0) return refreshedTurns;
                return refreshedTurns.map(t => {
                    const ct = t.turnIndex != null ? costTimeMap.get(t.turnIndex) : undefined;
                    return ct != null ? { ...t, costTimeMs: ct } : t;
                });
            });
            // Sync queued follow-ups from server state
            const pendingMessages = (data?.process as { pendingMessages?: unknown } | undefined)?.pendingMessages;
            const serverPending = Array.isArray(pendingMessages) ? pendingMessages : [];
            setPendingQueue(serverPending.map((m: any) => ({
                id: m.id,
                content: m.content,
                status: 'queued' as const,
                ...(Array.isArray(m.images) && m.images.length > 0 ? { images: m.images } : {}),
            })));
        } catch (err) {
            if (err instanceof ObsoleteChatReadError || !readScope.active || activeReadScope.current !== readScope) return;
            setReadError({ scope: readScope, recovery: 'refresh', processId: pid,
                message: err instanceof Error ? err.message : 'Could not refresh the owning conversation.' });
        }
    }, [taskId, readScope, getOwnerProcess, setTurnsAndRef, seedSessionTokensFromProcess]);
    compactionRefreshRef.current = refreshConversation;
    const refreshConversationRef = useRef(refreshConversation);
    refreshConversationRef.current = refreshConversation;
    const staleReadTimers = useRef(new Set<ReturnType<typeof setTimeout>>());
    useEffect(() => () => {
        for (const timer of staleReadTimers.current) clearTimeout(timer);
        staleReadTimers.current.clear();
    }, []);

    // A chat read while a Stop is still being saved gets no more stream
    // events, so re-read it until the server has written the stopped turn;
    // otherwise the reply stays missing or empty without the Stopped card.
    const cancellingRefreshes = useRef(0);
    const stopSettling = isStopSettling(effectiveStatus, turns, processDetails?.endTime);
    useEffect(() => {
        if (!stopSettling || isStreaming || !processId) {
            cancellingRefreshes.current = 0;
            return;
        }
        if (cancellingRefreshes.current >= CANCELLING_REFRESH_LIMIT) return;
        const timer = setTimeout(() => {
            cancellingRefreshes.current++;
            void refreshConversation(processId);
        }, CANCELLING_REFRESH_MS);
        return () => clearTimeout(timer);
    }, [stopSettling, isStreaming, processId, processDetails, refreshConversation]);
    useEffect(() => {
        if ((!scopedOwner && !historyBaseUrl) || !processId) return;
        let active = true;
        let generation = 0;
        let scheduled = false;
        const ownerBaseUrl = scopedOwner?.baseUrl ?? historyBaseUrl;
        const ownerWorkspaceId = scopedOwner?.workspaceId ?? workspaceId;
        // The owning server signalled a change of this chat.
        const owner = ownerBaseUrl ? getCocClientFor(ownerBaseUrl) : getSpaCocClient();
        const stop = subscribeServerChanges(owner, 'chats', (workspaceIds, ids) => {
            if (!changeConcerns(workspaceIds, ownerWorkspaceId) || (ids.length > 0 && !ids.includes(processId))) return;
            ++generation;
            if (scheduled) return;
            scheduled = true;
            queueMicrotask(() => {
                scheduled = false;
                if (!active) return;
                const request = generation;
                void refreshConversation(processId, () => active && request === generation);
            });
        });
        return () => { active = false; stop(); };
    }, [scopedOwner, historyBaseUrl, workspaceId, processId, refreshConversation]);

    // Auto-compact control in the context-usage popover, shared by every chat
    // mode. The owning server persists the setting and runs every check and
    // compaction.
    const handleAutoCompactState = useCallback((autoCompact: ProcessAutoCompactState) => {
        setProcessDetails((prev: any) => prev ? { ...prev, metadata: { ...prev.metadata, autoCompact } } : prev);
    }, []);
    const cancelQueuedAutoCompaction = useCallback(async () => {
        if (!processId) return;
        await chatRpc(client).compactChat({ chatId: processId, cancel: true });
        await refreshConversation(processId);
    }, [client, processId, owningWorkspaceId, refreshConversation]);


    // When a task transitions out of `queued` (via WebSocket or polling), force
    // a one-shot conversation refresh. Without this hook, a fast `queued →
    // completed` (or `queued → running → completed`) jump can leave the UI
    // stuck on the synthesised queued snapshot — SSE only opens while
    // `task.status === 'running'` and `useQueuedTaskPoll`'s 2 s interval may
    // not fire before the status flips, so neither the SSE finish() path nor
    // the polling refresh ever runs. Refreshing here closes the gap.
    useEffect(() => {
        const prev = prevStatusRef.current;
        const curr = task?.status as string | undefined;
        prevStatusRef.current = curr;
        if (!processId || !curr || curr === 'queued') return;
        if (prev === curr || prev === undefined) return;
        // Refresh on any out-of-queued transition. Running → terminal is also
        // covered (in case SSE never opened or was torn down before the
        // conversation snapshot arrived). refreshConversation is idempotent,
        // so an extra call alongside SSE finish() is harmless.
        void refreshConversation(processId);
    }, [task?.status, processId, refreshConversation]);

    // Resolve effective model + effort for follow-up sends: tier mode takes priority over legacy controls.
    const activeFollowUpCustom = useFollowUpEffortTierMode ? followUpCustomModelEffort : null;
    const followUpTierPayload = activeFollowUpCustom
        ? { model: activeFollowUpCustom.model, reasoningEffort: activeFollowUpCustom.reasoningEffort }
        : useFollowUpEffortTierMode
            ? resolveEffortTier(selectedFollowUpEffortTier, followUpEffortTierMap)
            : null;
    const effectiveFollowUpModelOverride = followUpTierPayload?.model ?? modelCommand.modelOverride ?? null;
    const effectiveFollowUpEffort = (followUpTierPayload !== null
        ? followUpTierPayload.reasoningEffort as EffortLevel | null
        : effortOverride);

    // Sending while scrolled up (or after a turnIndex jump) goes to the newest
    // message and stays pinned there as the reply grows.
    const jumpToNewest = useCallback(() => {
        bottomPin.pin();
        setIsScrolledUp(false);
        const el = conversationContainerRef.current;
        if (el) el.scrollTop = el.scrollHeight;
    }, [bottomPin]);

    const { sendFollowUp, compactNow, closeFollowUpStream, onSendComplete, pendingSend, onQueuedMessagesRestored } = useSendMessage({
        onMessageSent: jumpToNewest,
        sourceSelectionId,
        processId,
        taskId,
        inputDisabled,
        sending,
        isActiveGeneration,
        setSending,
        setError,
        setSessionExpired,
        setSuggestions,
        setTurnsAndRef,
        removeStreamingPlaceholder,
        refreshConversation,
        queueDispatch,
        slashCommands,
        followUpInputRef,
        setFollowUpInput,
        selectedMode,
        selectedModeRef,
        images,
        clearImages: clearAttachments,
        toPayload,
        clearPaste: textPaste.clearPaste,
        getPastedContent: () => textPaste.pastedContent,
        lastFailedMessageRef,
        setTask,
        browserAnnotationOwner: browserWorkspaceId && browserRoutingRef && processId
            ? { workspaceId: browserWorkspaceId, routingRef: browserRoutingRef, processId } : null,
        getAttachedContext: attachedContext.getItems,
        getComposerAttachments: () => ({ files: attachments, paste: textPaste.pastedContent, context: attachedContext.getItems() }),
        restoreComposerAttachments,
        clearAttachedContext: attachedContext.clear,
        modelOverride: effectiveFollowUpModelOverride,
        activeProvider: conversationProvider,
        providerOverride: pendingProvider ?? undefined,
        effortOverride: effectiveFollowUpEffort,
        // Omitted entirely when the owning server has the flag off, so an older
        // or opted-out server never receives a field it would reject.
        chatStyle: chatStyleSelectorEnabled ? followUpChatStyle : undefined,
        workspaceId,
        owningWorkspaceId,
        draftKey: conversationStateKey,
        conversationRetrievalAvailable: canRetrieveConversations,
        // After a successful Ralph promotion the follow-up area's `allowedModes`
        // recomputes (the chat now has a ralph context) and the Ralph pill
        // disappears; reset the selector to a value that still exists so we
        // don't show a "selected pill that no longer exists" UI glitch.
        onPromotedToRalph: () => setSelectedModeFromUser('ask'),
        // `/compact` surfaces its result (or error) as a transient toast; the
        // displayed transcript is never rewritten.
        compactClient: client,
        messageClient: historyOwnerAvailable ? client : undefined,
        compactDisabled: !historyOwnerAvailable || readOnly || isCompacting || compactionQueued || conversationProvider === 'freehand',
        compactionPending: isCompacting || compactionQueued,
        notifyCompact: addToast,
        notify: addToast,
        // Drive the synthetic in-progress compaction bubble + duplicate-send
        // block from the compaction lifecycle (AC-02).
        setCompacting: handleCompactingChange,
    });

    const contextAutoCompact = useChatAutoCompact({
        available: !!metadataProcess,
        jobManaged: isJobManagedChat(metadataProcess?.metadata),
        readOnly: readOnly || !historyOwnerAvailable,
        providerUnsupported: conversationProvider === 'freehand',
        processId,
        workspaceId: owningWorkspaceId,
        client,
        metadata: metadataProcess?.metadata,
        usedTokens: sessionCurrentTokens,
        tokenLimit: sessionTokenLimit,
        manualCompact: {
            onCompact: compactNow,
            disabled: !historyOwnerAvailable || readOnly || !processId || inputDisabled || sending || isActiveGeneration || isCompacting || compactionQueued || conversationProvider === 'freehand',
            pending: isCompacting,
        },
        onState: handleAutoCompactState,
        onCancelQueued: cancelQueuedAutoCompaction,
    });

    const sendFollowUpWithPrefix = useCallback(async (overrideContent?: string, deliveryMode?: any) => {
        if (pendingPrefix) {
            const base = overrideContent ?? followUpInputRef.current;
            const prefixed = pendingPrefix + (base ? base : '');
            onClearPendingPrefix?.();
            return sendFollowUp(prefixed, deliveryMode);
        }
        return sendFollowUp(overrideContent, deliveryMode);
    }, [pendingPrefix, onClearPendingPrefix, sendFollowUp, followUpInputRef]);

    const sendInterruptedTurnFollowUp = useCallback((message: string) => {
        const liveMode = normalizeChatMode(metadataProcess?.metadata?.mode);
        const baseMode = liveMode ?? selectedMode;
        void sendFollowUp(message, 'enqueue', {
            includeComposerContext: false,
            modeOverride: baseMode === 'ralph' ? 'ask' : baseMode,
        });
    }, [sendFollowUp, selectedMode, metadataProcess]);

    // Until the chat's record is in, mode, provider, model and effort would show
    // defaults and a send would carry them; hold both back instead.
    const composerSettingsPending = !readError && !recordSettled;

    const reviewAutopilotUnavailable = selectedMode === 'ask' && (
        !(effectiveAllowedModes ?? ['ask', 'autopilot']).includes('autopilot')
        || !!getRalphContext(task)
        || effectiveConversationMode === 'sentinel'
    );
    usePublishCurrentChatSend(unifiedPanelHost, {
        targetKey: JSON.stringify([conversationStateKey, processId, owningWorkspaceId, conversationProvider, pendingProvider, selectedMode, effectiveConversationMode]),
        requiresAutopilotConfirmation: selectedMode === 'ask',
        disabledReason: !historyOwnerAvailable ? 'The owning server is unavailable.'
            : readOnly ? 'This chat is read-only.'
            : noSessionForFollowUp ? 'This chat has no session available for follow-up messages.'
            : effectiveNav.kind === 'agent' ? 'Open the main conversation to send comments.'
            : !processId || inputDisabled ? 'Sending is unavailable in this chat.'
            : isCompacting || compactionQueued ? 'Wait for chat compaction to finish.'
            : sending && !isActiveGeneration ? 'Wait for the current message to be sent.'
            : reviewAutopilotUnavailable ? 'This chat does not support switching to Autopilot for review fixes.'
            : effectiveConversationMode === 'sentinel' && selectedMode !== 'sentinel'
                ? 'Review comments must keep this chat in Sentinel mode.'
            : selectedMode === 'ralph' ? 'Send review comments in a chat mode, not Ralph launch mode.'
            : hydrationScope?.client !== client || hydrationScope?.key !== conversationStateKey
                ? 'Wait for the open chat to load.' : undefined,
        send: (message, switchToAutopilot) => {
            if (switchToAutopilot) setSelectedModeFromUser('autopilot');
            return sendFollowUp(message, 'enqueue', {
                includeComposerContext: false, throwOnError: true, waitForCompletion: false,
                ...(switchToAutopilot ? { modeOverride: 'autopilot' as const } : {}),
            });
        },
    }, historyBaseUrl);

    // Selection pill "Reply": the quoted selection plus the reply go out as a
    // normal follow-up in this chat (queued if the AI is busy). The composer's
    // own draft and attached context stay put.
    const replyToSelectionUnavailable = !historyOwnerAvailable || readOnly || noSessionForFollowUp
        || effectiveNav.kind === 'agent' || !processId || inputDisabled || selectedMode === 'ralph';
    const handleReplyToSelection = useCallback((selectedText: string, reply: string) => {
        const message = formatQuotedReply(selectedText, reply);
        if (!message) return;
        void sendFollowUp(message, 'enqueue', { includeComposerContext: false });
    }, [sendFollowUp]);

    usePublishBrowserAnnotationSend(browserWorkspaceId && browserRoutingRef && processId
        ? { workspaceId: browserWorkspaceId, routingRef: browserRoutingRef, processId } : null, async chip => {
        if (!historyOwnerAvailable || readOnly || noSessionForFollowUp || effectiveNav.kind === 'agent'
            || isCompacting || compactionQueued || selectedMode === 'ralph'
            || hydrationScope?.client !== client || hydrationScope?.key !== conversationStateKey) {
            throw new Error('Sending is unavailable in this chat. The annotation remains queued.');
        }
        await sendFollowUp('', 'enqueue', {
            includeComposerContext: false, throwOnError: true, waitForCompletion: false,
            browserAnnotationSnapshot: [chip],
        });
    });

    // A canvas tab in the shared right panel keeps two chat-directed actions:
    // "Ask AI" prefills this chat's composer with a selection prompt (never
    // sending; diff comment cards append to the draft via `insertDraft`), and
    // "Send comments" submits through the normal follow-up path,
    // so a busy AI receives the batch at the next turn boundary. The tab lives
    // outside this subtree and may be showing THIS chat while another one is
    // selected, so the handlers are published under this chat's id instead of
    // being passed down. The published object is stable and reads the current
    // closures through a ref — a re-render must not churn the tabs subscribed to
    // it, and an action fired here always lands in this conversation.
    const canvasChatActionsRef = useRef({ sendFollowUp, setFollowUpInput });
    canvasChatActionsRef.current = { sendFollowUp, setFollowUpInput };
    const canvasChatActions = useMemo<UnifiedChatCanvasActions>(() => ({
        askAi: (prompt: string) => {
            canvasChatActionsRef.current.setFollowUpInput(prompt);
            richTextRef.current?.setValue(prompt, prompt.length);
            richTextRef.current?.focus();
        },
        insertDraft: (text: string) => {
            const draft = followUpInputRef.current;
            const next = draft.trim() ? `${draft.trimEnd()}\n\n${text}` : text;
            followUpInputRef.current = next;
            canvasChatActionsRef.current.setFollowUpInput(next);
            richTextRef.current?.setValue(next, next.length);
            richTextRef.current?.focus();
        },
        sendToAi: async (message: string) => {
            await canvasChatActionsRef.current.sendFollowUp(message, 'enqueue');
        },
    }), []);
    useEffect(() => {
        if (!taskId) return;
        publishUnifiedChatCanvasActions(taskId, canvasChatActions);
        return () => { withdrawUnifiedChatCanvasActions(taskId, canvasChatActions); };
    }, [taskId, canvasChatActions]);

    const { stopStreaming } = useChatSSE({
        taskId,
        task,
        processId,
        workspaceId,
        sourceBaseUrl: historyBaseUrl,
        setIsStreaming,
        setTask,
        setProcessDetails,
        setPendingQueue,
        setSuggestions,
        setSessionTokenLimit,
        setSessionCurrentTokens,
        setSessionSystemTokens,
        setSessionToolTokens,
        setSessionConversationTokens,
        setBackgroundTasks,
        setTurnsAndRef,
        refreshConversation,
        onConversationSnapshot: (snapshotTurns, page) => {
            const accepted = historyRef.current?.acceptSnapshot(snapshotTurns, page) ?? snapshotTurns;
            setTurnsAndRef(keepLongerTurns(turnsRef.current, accepted).turns);
        },
        onSendComplete,
        onAskUserBatch: setPendingAskUserBatch,
        onAskUserCleared: () => {
            setPendingAskUserBatch(null);
            setProcessDetails((prev: any) => prev?.pendingAskUser ? { ...prev, pendingAskUser: undefined } : prev);
        },
        onMcpOAuthRequired: mcpOAuth.add,
        onMcpOAuthCompleted: mcpOAuth.completed,
        onPadUpdated: chatPad.applyUpdate,
        onCanvasUpdated: (data) => {
            // Document updates activate their shared-panel tab. Kusto result
            // updates only reconcile mounted views, preserving selection and
            // panel visibility. The chat never grows a canvas column from this.
            //
            // The host is null for a background chat and for a chat with no
            // panel at all (a pop-out, an embedded chat, a note-side chat). Both
            // still publish the event, so a view of that canvas mounted
            // elsewhere reconciles in place — but nothing is opened, and the
            // visible panel's selection and tab are left alone.
            const host = unifiedPanelHostRef.current;
            if (!host) {
                if (workspaceId) publishUnifiedCanvasEvent(workspaceId, data);
                return;
            }
            routeUnifiedCanvasUpdate({
                event: data,
                // The clone whose canvas API served this canvas, not the panel's
                // scope — in a repo group those differ.
                ownerWorkspaceId: workspaceId ?? host.workspaceId,
                scopeWorkspaceId: host.workspaceId,
                // The chat that received the event, never the selected one.
                chatId: taskId,
                workspaces: resolvableWorkspacesRef.current,
            });
        },
    });

    useQueuedTaskPoll({ taskId, task, setTask, setProcessDetails, setTurnsAndRef, workspaceId, readProcess: getOwnerProcess });

    // Keep the live open-view descriptor for the CURRENT chat continuously up to
    // date (restore-open-canvas-on-chat-switch, AC-01). The snapshot effect below
    // reads this ref on switch-away so the remembered surface survives the reset.
    // Surfaces are mutually exclusive, so this collapses to one descriptor.
    useEffect(() => {
        openCanvasDescriptorRef.current = deriveOpenCanvasMemory({
            sourceFileRef: sourceCanvas.fileRef,
            whisperDiffCtx: whisperDiff.ctx,
        });
    }, [sourceCanvas.fileRef, whisperDiff.ctx]);

    // Snapshot the current chat's open view into the session memory map on
    // switch-AWAY (effect cleanup), keyed by the OLD pid captured in closure. The
    // cleanup runs in React's destroy phase — before the switch effect below
    // resets the views in its create phase — so the old chat's descriptor is
    // captured intact and the new chat's record is never clobbered.
    useEffect(() => {
        const pid = canvasPid;
        if (!pid) return;
        return () => {
            openCanvasMemoryRef.current.set(pid, openCanvasDescriptorRef.current);
        };
    }, [canvasPid]);

    // Source/note/folder and whisper-diff views on chat switch
    // (restore-open-canvas-on-chat-switch, AC-02): reset the previous chat's
    // views, then reopen THIS chat's remembered one. A record holding `null` is
    // the explicit "nothing open" state and stays closed; a chat with no record
    // at all also opens nothing. AI canvases are not restored here at all — they
    // are the shared right panel's tabs, restored by its own persistence, so no
    // retired canvas preference can suppress the views below.
    useEffect(() => {
        // Clear the previous chat's transient views first; the branch below
        // reopens the remembered one (if any) in the SAME synchronous commit, so
        // a restored view never flashes closed/empty.
        sourceCanvas.close();
        whisperDiff.close();

        if (!canvasPid) return;
        const remembered = openCanvasMemoryRef.current.get(canvasPid) ?? null;
        if (remembered?.kind === 'source') {
            sourceCanvas.open(remembered.fileRef);
        } else if (remembered?.kind === 'whisper-diff') {
            whisperDiff.open(remembered.ctx);
        }
    }, [taskId, workspaceId, canvasPid]); // eslint-disable-line react-hooks/exhaustive-deps

    // Docked source-file canvas: a full-height sibling column on desktop, a
    // full-height BottomSheet on mobile. Mutually exclusive with the agent
    // canvas above (only one of these columns is ever non-null at a time).
    const sourceCanvasFileRef = sourceCanvas.fileRef;
    const sourceCanvasWsId = sourceCanvasFileRef?.wsId ?? workspaceId ?? null;
    // Notes (`kind: 'note'`) load/save through the embedded NoteEditor and
    // folders (`kind: 'dir'`) walk through `useSourceCanvasTree`, so skip the
    // read-only file fetch for both — it would be unused.
    const sourceCanvasContent = useSourceCanvasContent(
        sourceCanvasFileRef?.kind === 'note' || sourceCanvasFileRef?.kind === 'dir'
            ? null
            : sourceCanvasFileRef,
    );
    const sourceCanvasTree = useSourceCanvasTree(
        sourceCanvasFileRef?.kind === 'dir' ? sourceCanvasFileRef : null,
    );
    // A panel thread is too narrow to split: the file covers the conversation
    // (kept mounted underneath, so ‹ returns to the same scroll spot) unless
    // the user asked for it beside the chat.
    const [fileBeside, setFileBeside] = useState(false);
    useEffect(() => { if (!sourceCanvas.isOpen) setFileBeside(false); }, [sourceCanvas.isOpen]);
    const fileCovers = fileLinksCover && !fileBeside && !isMobile && sourceCanvas.isOpen && !!sourceCanvasFileRef;
    // Back and Escape dismiss the file before the thread under it.
    useHistoryStep(fileCovers, sourceCanvas.close);
    useEffect(() => {
        if (!fileCovers) return;
        const onKey = (event: KeyboardEvent) => {
            if (event.key !== 'Escape' || event.defaultPrevented) return;
            const target = event.target;
            if (target instanceof Element && target.closest('input, textarea, select, [contenteditable="true"], .monaco-editor')) return;
            sourceCanvas.close();
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [fileCovers, sourceCanvas.close]);
    const sourceCanvasCover = fileCovers && sourceCanvasFileRef ? (
        <div className="absolute inset-0 z-20 flex min-h-0 flex-col bg-white dark:bg-[#1e1e1e]" data-testid="chat-file-step">
            <div className="flex flex-none items-center gap-1.5 border-b border-[#e0e0e0] px-2 py-1 text-[12px] text-[#616161] dark:border-[#2b2b2b] dark:text-[#a0a0a0]">
                <button type="button" onClick={sourceCanvas.close} aria-label="Back to the thread" data-testid="chat-file-step-back"
                    className="flex min-w-0 items-center gap-1 rounded-md px-1.5 py-0.5 hover:bg-[#ececec] dark:hover:bg-[#2a2d2e]">
                    <span aria-hidden="true" className="text-[15px] leading-none">‹</span>
                    <span className="truncate">{chatTitle || 'Thread'}</span>
                </button>
                <span className="flex-1" />
                <button type="button" onClick={() => setFileBeside(true)} data-testid="chat-file-step-beside"
                    className="hidden flex-none rounded-md px-1.5 py-0.5 hover:bg-[#ececec] lg:block dark:hover:bg-[#2a2d2e]">
                    Open beside
                </button>
            </div>
            <div className="min-h-0 flex-1">
                <SourceCanvasPanel
                    fileRef={sourceCanvasFileRef}
                    wsId={sourceCanvasWsId}
                    workspaceRootPath={workspaceRootPath}
                    content={sourceCanvasContent}
                    tree={sourceCanvasTree}
                    onNavigate={sourceCanvas.open}
                    sourceFiles={conversationSourceFiles}
                    onClose={sourceCanvas.close}
                />
            </div>
        </div>
    ) : null;
    const sourceCanvasColumn = (sourceCanvas.isOpen && sourceCanvasFileRef && !fileCovers) ? (
        <SourceCanvasDock
            fileRef={sourceCanvasFileRef}
            wsId={sourceCanvasWsId}
            workspaceRootPath={workspaceRootPath}
            content={sourceCanvasContent}
            tree={sourceCanvasTree}
            onNavigate={sourceCanvas.open}
            sourceFiles={conversationSourceFiles}
            isMobile={isMobile}
            onClose={sourceCanvas.close}
            resize={sourceCanvasResize}
        />
    ) : null;

    // The dock host owns the panel scope (a group id for repo-group chats).
    // Outside that host, keep the source-canvas tree for mobile and embedded chats.
    const explorerDock = useWorkspaceDockToggle(unifiedPanelHost?.workspaceId ?? '');
    const explorerTree = useUnifiedPanelTree(unifiedPanelHost?.workspaceId ?? '');
    const sourceExplorerOpen = sourceCanvas.isOpen && sourceCanvasFileRef?.kind === 'dir';
    const explorerOpen = unifiedPanelHost
        ? explorerDock.isOpen && explorerDock.mode === 'explorer' && explorerTree.state.open
        : sourceExplorerOpen;
    const canOpenExplorer = !!workspaceId;
    const handleToggleExplorer = useCallback(() => {
        if (unifiedPanelHost) {
            if (explorerOpen) {
                explorerTree.setOpen(false);
            } else {
                if (!explorerDock.isOpen || explorerDock.mode !== 'explorer') {
                    explorerDock.selectMode('explorer');
                }
                explorerTree.setOpen(true);
                // A reveal, so a host that owns the panel (the Projects view) shows it.
                setWorkspaceDockOpen(unifiedPanelHost.workspaceId, true);
            }
            return;
        }
        if (sourceExplorerOpen) {
            sourceCanvas.close();
            return;
        }
        sourceCanvas.open({
            fullPath: workspaceRootPath || '.',
            kind: 'dir',
            wsId: workspaceId,
        });
    }, [unifiedPanelHost, explorerOpen, explorerTree, explorerDock, sourceExplorerOpen, sourceCanvas, workspaceRootPath, workspaceId]);

    // Transient read-only whisper diff: a full-height sibling column on desktop,
    // a full-height BottomSheet on mobile. Mutually exclusive with the agent
    // canvas + source canvas above (only one right column is non-null at once).
    const whisperDiffColumn = (whisperDiff.isOpen && whisperDiff.ctx) ? (
        <WhisperDiffDock
            state={whisperDiffState}
            workspaceRootPath={workspaceRootPath}
            isMobile={isMobile}
            onClose={whisperDiff.close}
            resize={whisperDiffResize}
        />
    ) : null;

    const { handlePopOut, handleFloat } = useChatWindowActions({ task, taskId, workspaceId, sourceSelectionId, sourceBaseUrl });

    // Fetch skills when workspaceId changes
    useEffect(() => {
        setSkills([]);
        if (!workspaceId) return;
        listSkills(client, workspaceId)
            .then(setSkills)
            .catch(() => { /* ignore */ });
    }, [client, workspaceId]);

    // Fetch full task data for pending tasks (metadata + payload)
    useEffect(() => {
        if (!taskId || !isPending) { setFullTask(null); return; }
        readQueueTask(client, bareTaskId)
            .then((data: any) => setFullTask(data?.task || null))
            .catch(() => setFullTask(null));
    }, [client, taskId, isPending, queueState.refreshVersion, bareTaskId]);

    // Prune stale drafts once on mount
    useEffect(() => { pruneExpired(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

    useEffect(() => {
        if (processId && effectiveStatus === 'cancelled') {
            clearAskUserDraftsForProcess(processId);
        }
    }, [effectiveStatus, processId]);

    // Hydrate pendingAskUserBatch from processDetails.pendingAskUser so that
    // the ask-user widget appears on cold load (or page refresh) without
    // depending on an in-flight SSE `ask-user` event. The executor is the
    // single source of truth: it persists pendingAskUser when the AI asks
    // and clears it on answer/skip/cancel, so we mirror that state directly.
    useEffect(() => {
        setPendingAskUserBatch(prev => hydrateAskUserBatch(processDetails?.pendingAskUser, prev));
    }, [processDetails?.pendingAskUser]);

    // Load task + conversation on mount / taskId change
    useEffect(() => {
        if (pagingEnabled === null) return;
        isInitialLoadRef.current = true;
        const loadId = ++loadCounterRef.current;
        const currentTaskId = taskId;
        const reloading = loadedReadScope.current === readScope;
        loadedReadScope.current = readScope;
        setHydrationScope({ client, key: conversationStateKey });
        setLoading(true);
        // A reload of the same chat keeps its known settings; only a new chat resets them.
        if (!reloading) setRecordSettled(false);
        let revalidating = false;
        if (!reloading) setError(null);
        setReadError(null);
        setSessionExpired(false);
        setTask(null);
        setFullTask(null);
        setTurnsAndRef([]);
        setProcessDetails(null);
        setSuggestions([]);
        setSessionTokenLimit(undefined);
        setSessionCurrentTokens(undefined);
        setSessionSystemTokens(undefined);
        setSessionToolTokens(undefined);
        setSessionConversationTokens(undefined);
        if (!reloading) {
            clearAttachments();
            textPaste.clearPaste();
        }
        stopStreaming();
        closeFollowUpStream();
        queueDispatch({ type: 'SET_FOLLOW_UP_STREAMING', value: false, turnIndex: null });
        setPendingQueue([]);
        setPendingAskUserBatch(null);
        setSending(false);
        setIsStreaming(false);

        if (!reloading) {
            const draft = getDraft(conversationStateKey);
            for (const snapshot of takePendingAttachments(conversationStateKey)) restoreComposerAttachments(snapshot);
            if (draft) {
                setFollowUpInput(draft.text);
                const draftMode = normalizeChatMode(draft.mode);
                if (draftMode) {
                    userModePickRef.current = true;
                    setSelectedMode(draftMode);
                }
            } else {
                setFollowUpInput('');
            }
        }

        (async () => {
            try {
                // If taskId is already a processId (history item or processId-keyed selection),
                // try loading from /processes/ first.
                if (isQueueProcessId(taskId)) {
                    const pid = taskId;

                    // Cache check: if we have a recent snapshot for this session,
                    // paint immediately from the cache and always revalidate in
                    // the background so re-visits (e.g. switching back to a repo)
                    // feel instant. A paged owner caches its latest page only, so
                    // the snapshot must match the owner's current paging mode.
                    const cached = appState.conversationCache[conversationStateKey];
                    const cacheHit = cached && !!cached.paged === pagingEnabled && cached.turns.length > 0
                        && (Date.now() - cached.cachedAt < CACHE_TTL_MS);
                    if (cacheHit) {
                        setTurnsAndRef(cached.turns);
                        setLoading(false);
                        revalidating = true;
                        // Fire-and-forget background revalidation. Bail out if
                        // the user has navigated away or to another session.
                        getOwnerProcess(pid).then((processData: any) => {
                            if (loadCounterRef.current !== loadId) return;
                            setRecordSettled(true);
                            const loadedProcess = processData?.process ?? null;
                            if (!loadedProcess) return;
                            setTask(chatTaskFromProcess(taskId, pid, loadedProcess));
                            const turns = getConversationTurns(processData);
                            setTurnsAndRef(turns);
                            setProcessDetails(loadedProcess);
                            seedSessionTokensFromProcess(loadedProcess);
                            // Re-hydrate the queued follow-ups from the server.
                            // The cache-hit path paints turns from cache and
                            // returns early, so without this a still-running chat
                            // with pending follow-ups would show an empty
                            // "Queued · N" section after a switch-away/return.
                            setPendingQueue(queuedFollowUpsFromProcess(loadedProcess));
                        }).catch(() => {
                            /* best-effort revalidation */
                            if (loadCounterRef.current === loadId) setRecordSettled(true);
                        });
                        return;
                    }

                    const processData = await getOwnerProcess(pid);
                    if (loadCounterRef.current !== loadId) return;
                    const loadedProcess = processData?.process ?? null;

                    if (loadedProcess) {
                        setTask(chatTaskFromProcess(taskId, pid, loadedProcess));
                        const turns = getConversationTurns(processData);
                        setTurnsAndRef(turns);
                        setProcessDetails(loadedProcess);
                        seedSessionTokensFromProcess(loadedProcess);
                        // Re-hydrate the queued follow-ups so a cold processId
                        // load of a still-running chat keeps its "Queued · N"
                        // section instead of clearing it.
                        setPendingQueue(queuedFollowUpsFromProcess(loadedProcess));
                        setLoading(false);
                        return;
                    }
                    // Process not found — may be a pending queue task whose process
                    // hasn't been created yet. Fall through to queue fetch using
                    // the derived bare taskId.
                }

                // Queue fetch path — taskId may be bare or a processId that fell through
                const queueData = await readQueueTask(client, bareTaskId);
                if (loadCounterRef.current !== loadId) return;
                const loadedTask = queueData?.task ?? null;

                if (!loadedTask?.processId && loadedTask?.status === 'queued') {
                    setTask(loadedTask);
                    const prompt = typeof loadedTask?.payload?.prompt === 'string' ? loadedTask.payload.prompt : '';
                    if (prompt) {
                        setTurnsAndRef([{ role: 'user', content: prompt, turnIndex: 0, timeline: [] }]);
                    }
                    return;
                }

                const pid = loadedTask?.processId ?? (isQueueProcessId(taskId) ? taskId : toQueueProcessId(taskId));

                const cached = appState.conversationCache[conversationStateKey];
                if (!pagingEnabled && cached && !cached.paged && (Date.now() - cached.cachedAt < CACHE_TTL_MS)) {
                    setTask(loadedTask);
                    setTurnsAndRef(cached.turns);
                    revalidating = true;
                    // Background-refresh metadata
                    getOwnerProcess(pid)
                        .then((data: any) => {
                            if (loadCounterRef.current !== loadId) {
                                return;
                            }
                            setRecordSettled(true);
                            const loadedProcess = data?.process ?? null;
                            setProcessDetails(loadedProcess);
                            seedSessionTokensFromProcess(loadedProcess);
                            // Merge customTitle/title/lastMessagePreview into task so
                            // the chat header reflects the persisted custom name even
                            // on cached loads where loadedTask lacked these fields.
                            const proc = data?.process;
                            if (proc) {
                                setTask((prev: any) => prev ? {
                                    ...prev,
                                    title: proc.title ?? prev.title,
                                    customTitle: proc.customTitle ?? prev.customTitle,
                                    lastMessagePreview: proc.lastMessagePreview ?? prev.lastMessagePreview,
                                } : prev);
                            }
                            // Sync queued follow-ups from server
                            setPendingQueue(queuedFollowUpsFromProcess(data?.process));
                        })
                        .catch(() => {
                            /* metadata refresh is best-effort */
                            if (loadCounterRef.current === loadId) setRecordSettled(true);
                        });
                } else {
                    const procData = await getOwnerProcess(pid);
                    if (loadCounterRef.current !== loadId) return;

                    // Reconcile: process status is authoritative over queue status.
                    // Also propagate customTitle/lastMessagePreview/title from the
                    // process row — queue.getTask does not include them.
                    const proc = procData?.process;
                    const procStatus = proc?.status;
                    const effectiveTask = (procStatus && procStatus !== loadedTask?.status) || proc
                        ? {
                            ...loadedTask,
                            ...(procStatus ? { status: procStatus } : {}),
                            ...(proc ? {
                                title: proc.title ?? loadedTask?.title,
                                customTitle: proc.customTitle ?? loadedTask?.customTitle,
                                lastMessagePreview: proc.lastMessagePreview ?? loadedTask?.lastMessagePreview,
                            } : {}),
                        }
                        : loadedTask;

                    setTask(effectiveTask);
                    setProcessDetails(procData?.process || null);
                    seedSessionTokensFromProcess(procData?.process);
                    const loadedTurns = getConversationTurns(procData, effectiveTask);
                    if (effectiveTask?.status === 'running') {
                        const lastTurn = loadedTurns[loadedTurns.length - 1];
                        if (lastTurn?.role === 'assistant') {
                            setTurnsAndRef(loadedTurns.map((t: ClientConversationTurn, i: number) =>
                                i === loadedTurns.length - 1 ? { ...t, streaming: true } : t
                            ));
                        } else {
                            const nextIdx = Math.max(0, ...loadedTurns.map((t: ClientConversationTurn) => t.turnIndex ?? -1)) + 1;
                            setTurnsAndRef([...loadedTurns, { role: 'assistant', content: '', streaming: true, timeline: [], turnIndex: nextIdx }]);
                        }
                    } else {
                        setTurnsAndRef(loadedTurns);
                    }

                    // Sync queued follow-ups from server
                    setPendingQueue(queuedFollowUpsFromProcess(procData?.process));
                }
            } catch (err: any) {
                if (loadCounterRef.current !== loadId || err instanceof ObsoleteChatReadError) return;
                setReadError({ scope: readScope, recovery: 'load', message: err?.message ?? 'Failed to load chat' });
                if (isNotFoundError(err)) onNotFoundRef.current?.(taskId);
            } finally {
                if (loadCounterRef.current === loadId) {
                    setLoading(false);
                    if (!revalidating) setRecordSettled(true);
                }
            }
        })();

        return () => {
            ++loadCounterRef.current;
            stopStreaming();
            closeFollowUpStream();
            // Save draft on navigate-away; clear if input is empty
            setDraft(conversationStateKey, followUpInputRef.current, selectedModeRef.current);
        };
    }, [client, taskId, conversationStateKey, getOwnerProcess, pagingEnabled, loadVersion]); // eslint-disable-line react-hooks/exhaustive-deps

    // A page reload skips effect cleanups, so save the follow-up draft on
    // pagehide too; otherwise reloading (e.g. after a server update) drops it.
    useEffect(() => {
        const saveOnPageHide = () => setDraft(conversationStateKey, followUpInputRef.current, selectedModeRef.current);
        window.addEventListener('pagehide', saveOnPageHide);
        return () => window.removeEventListener('pagehide', saveOnPageHide);
    }, [conversationStateKey]);

    // Sync mode selector with the loaded task's mode. Depends on the task
    // object (not just its id): a freshly enqueued chat's first snapshot may
    // be a synthetic process with no mode yet, so the sync must retry when a
    // later snapshot (real process / queue refresh) delivers the mode.
    // `modeSyncDoneRef` makes the sync one-shot so it never overrides a mode
    // the user picked in the composer.
    useLayoutEffect(() => {
        if (!task || modeSyncDoneRef.current) {
            return;
        }
        const draft = getDraft(conversationStateKey);
        if (normalizeChatMode(draft?.mode)) {
            modeSyncDoneRef.current = true;
            return;
        }
        const taskMode = resolveLoadedTaskMode(task);
        if (taskMode) {
            modeSyncDoneRef.current = true;
            setSelectedMode(taskMode);
        }
    }, [task]); // eslint-disable-line react-hooks/exhaustive-deps

    // Follow the conversation's actual mode. The queue payload keeps the
    // first message's mode, so a later turn sent in another mode (from the
    // orchestrator, `send_message`, another tab or a remote sandbox) left the
    // composer on the stale mode while the transcript showed "Switched to
    // Autopilot". The newest user turn's mode wins: on first sight unless the
    // user or a draft already chose a mode, and on every later change, since a
    // new turn in another mode means the conversation really switched.
    const latestTurnMode = useMemo(() => latestUserTurnMode(turns), [turns]);
    const observedTurnModeRef = useRef<ChatMode | undefined>(undefined);
    useEffect(() => {
        if (!latestTurnMode) return;
        const previous = observedTurnModeRef.current;
        observedTurnModeRef.current = latestTurnMode;
        if (previous === latestTurnMode) return;
        if (previous === undefined && userModePickRef.current) return;
        modeSyncDoneRef.current = true;
        setSelectedMode(latestTurnMode);
    }, [latestTurnMode]);

    // Re-fetch conversation when user re-clicks the already-selected task
    // (REFRESH_SELECTED_QUEUE_TASK bumps refreshVersion).
    // NOTE: taskId is constant within a mount (parent uses key={taskId}).
    useEffect(() => {
        const isRefresh = queueState.refreshVersion > 0 &&
            lastRefreshVersionRef.current !== queueState.refreshVersion;
        lastRefreshVersionRef.current = queueState.refreshVersion;
        if (!isRefresh || !taskId) return;
        let active = true;

        (async () => {
            try {
                // For processId-keyed taskIds, try loading process directly first
                if (isQueueProcessId(taskId)) {
                    const procData = await getOwnerProcess(taskId);
                    if (!active) return;
                    if (procData?.process) {
                        setTask(chatTaskFromProcess(taskId, taskId, procData.process));
                        setProcessDetails(procData.process);
                        const refreshedTurns = getConversationTurns(procData);
                        setTurnsAndRef(refreshedTurns);
                        return;
                    }
                    // Fall through to queue fetch with bare taskId
                }

                const queueData = await readQueueTask(client, bareTaskId);
                if (!active) return;
                const refreshedTask = queueData?.task ?? null;

                const pid = refreshedTask?.processId ?? (isQueueProcessId(taskId) ? taskId : toQueueProcessId(taskId));
                if (!refreshedTask?.processId && refreshedTask?.status === 'queued') {
                    setTask(refreshedTask);
                    return;
                }

                const procData = await getOwnerProcess(pid);
                if (!active) return;

                // Reconcile: process status is authoritative over queue status.
                // Also propagate customTitle/lastMessagePreview/title from the
                // process row — queue.getTask does not include them.
                const proc = procData?.process;
                const procStatus = proc?.status;
                const effectiveTask = (procStatus && procStatus !== refreshedTask?.status) || proc
                    ? {
                        ...refreshedTask,
                        ...(procStatus ? { status: procStatus } : {}),
                        ...(proc ? {
                            title: proc.title ?? refreshedTask?.title,
                            customTitle: proc.customTitle ?? refreshedTask?.customTitle,
                            lastMessagePreview: proc.lastMessagePreview ?? refreshedTask?.lastMessagePreview,
                        } : {}),
                    }
                    : refreshedTask;

                setTask(effectiveTask);
                setProcessDetails(procData?.process || null);
                const refreshedTurns = getConversationTurns(procData, effectiveTask);
                setTurnsAndRef(refreshedTurns);
            } catch (err) {
                if (!active || err instanceof ObsoleteChatReadError || !readScope.active || activeReadScope.current !== readScope) return;
                setReadError({ scope: readScope, recovery: 'load',
                    message: err instanceof Error ? err.message : 'Failed to reload chat' });
            }
        })();
        return () => { active = false; };
    }, [client, taskId, queueState.refreshVersion, setTurnsAndRef, getOwnerProcess]); // eslint-disable-line react-hooks/exhaustive-deps

    // Initial positioning precedes the history observer's first intersection.
    useLayoutEffect(() => {
        if (pagingEnabled && !loading && turns.length > 0 && isInitialLoadRef.current && conversationContainerRef.current) {
            isInitialLoadRef.current = false;
            conversationContainerRef.current.scrollTop = conversationContainerRef.current.scrollHeight;
        }
    }, [pagingEnabled, turns, loading]);

    // Scroll to bottom on new turns.
    useEffect(() => {
        if (!loading && turns.length > 0 && conversationContainerRef.current) {
            const el = conversationContainerRef.current;
            if (isInitialLoadRef.current) {
                // Force scroll to bottom when a task is first selected
                isInitialLoadRef.current = false;
                requestAnimationFrame(() => { if (bottomPin.isPinned()) el.scrollTop = el.scrollHeight; });
            } else if (bottomPin.isPinned()) {
                el.scrollTop = el.scrollHeight;
            }
        }
    }, [turns, loading, bottomPin]);

    // Track scroll position
    useEffect(() => {
        const el = conversationContainerRef.current;
        if (!el) return;
        const onScroll = () => {
            const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
            setIsScrolledUp(dist > 100);
        };
        el.addEventListener('scroll', onScroll);
        return () => el.removeEventListener('scroll', onScroll);
    }, [taskId]);

    // Cleanup on unmount
    useEffect(() => () => { stopStreaming(); closeFollowUpStream(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

    const handleCancel = async () => {
        await cancelQueuedTask(chatRpc(client), bareTaskId);
        if (!standalone) queueDispatch({ type: 'SELECT_QUEUE_TASK', id: null, repoId: workspaceId });
        onBack?.();
    };

    const handleMoveToTop = async () => {
        await moveQueuedTaskToTop(chatRpc(client), bareTaskId);
        queueDispatch({ type: 'REFRESH_SELECTED_QUEUE_TASK' });
    };

    const retryLastMessage = () => {
        if (!readScope.active || activeReadScope.current !== readScope || inputDisabled || sending || !lastFailedMessageRef.current) return;
        const content = lastFailedMessageRef.current;
        lastFailedMessageRef.current = '';
        void sendFollowUp(content, 'enqueue', {
            providerOverride: getRetryProvider(turnsRef.current, pendingProvider),
        });
    };
    const retryRead = () => {
        if (!currentReadError || readScope.pending || !readScope.active || activeReadScope.current !== readScope) return;
        if (currentReadError.recovery === 'load') setLoadVersion(version => version + 1);
        else if (currentReadError.processId) void refreshConversation(currentReadError.processId);
    };
    const retryError = currentReadError ? retryRead : error && lastFailedMessageRef.current && !inputDisabled ? retryLastMessage : undefined;
    const retryLabel = currentReadError ? currentReadError.recovery === 'load' ? 'Reload chat' : 'Refresh chat' : 'Retry';

    const stopScope = useMemo(() => ({ abort: new AbortController(), pending: false }), [readScope]);
    const [stopNotice, setStopNotice] = useState<{ scope: typeof stopScope; text: string } | null>(null);
    useEffect(() => {
        stopScope.abort = new AbortController();
        return () => stopScope.abort.abort();
    }, [stopScope]);
    const handleStop = useCallback(async () => {
        if (!processId || stopScope.pending) return;
        stopScope.pending = true;
        setStopNotice(null);
        let restored: string[] = [];
        try {
            restored = await observeChatRequest(stopChatAndCollectRestored(chatRpc(client), processId), () => {
                setStopNotice({ scope: stopScope, text: 'Stop is not confirmed yet. The reply may continue.' });
            }, stopScope.abort.signal);
            if (stopScope.abort.signal.aborted) return;
            setStopNotice(null);
            // Stop ends the background tasks too; do not wait for the stream to say so.
            setBackgroundTasks(null);
        } catch (error) {
            if (!stopScope.abort.signal.aborted) {
                setStopNotice({ scope: stopScope, text: getSpaCocClientErrorMessage(error, 'Could not confirm Stop. Check the reply before trying again.') });
            }
            return;
        } finally {
            stopScope.pending = false;
        }
        // Stop drops the messages the user queued; put their text back in
        // the composer (after any draft) so nothing the user typed is lost.
        if (restored.length > 0) {
            onQueuedMessagesRestored?.(restored);
            const next = composerTextAfterStop(followUpInputRef.current, restored);
            setFollowUpInput(next);
            richTextRef.current?.setValue(next, next.length);
            // Only the user's own queued messages came back; ones CoC queued
            // (thread results, relays) stay queued, so drop just these rows.
            const restoredSet = new Set(restored);
            setPendingQueue(prev => prev.filter(m => !restoredSet.has((m.content ?? '').trim())));
            addToast(stopRestoreNotice(restored.length), 'info');
        }
    }, [client, processId, addToast, stopScope, onQueuedMessagesRestored]);

    // ── Conversation pin (header overflow) ──
    // Persisted state comes from the process record; `undefined` until it loads.
    const conversationPin = useConversationPin({
        processId: processDetails ? processId : null,
        workspaceId,
        persistedPinned: processDetails ? Boolean(processDetails.pinnedAt) : undefined,
        onError: useCallback((err: unknown, pinned: boolean) => {
            addToast(getSpaCocClientErrorMessage(err, pinned ? 'Failed to pin conversation.' : 'Failed to unpin conversation.'), 'error');
        }, [addToast]),
    });

    // ── Conversation archive / delete (header overflow) ──
    const conversationArchive = useConversationArchive({
        processId: processDetails ? processId : null,
        workspaceId,
        persistedArchived: processDetails ? Boolean(processDetails.archived) : undefined,
        onError: useCallback((err: unknown, archived: boolean) => {
            addToast(getSpaCocClientErrorMessage(err, archived ? 'Failed to archive conversation.' : 'Failed to unarchive conversation.'), 'error');
        }, [addToast]),
    });
    // The list offers Archive and Delete only for finished chats, and the
    // server refuses to delete a running or queued one.
    const streamStallMinutes = useStreamStall(turns, effectiveStatus === 'running');
    const cleanupBlocked = isActiveGeneration || effectiveStatus === 'queued';
    const [deleteDialog, setDeleteDialog] = useState<{ pending: boolean; error: string | null } | null>(null);
    const confirmDeleteConversation = useCallback(async () => {
        if (!processId) return;
        setDeleteDialog({ pending: true, error: null });
        try {
            // ChatService.DeleteChat on the chat's owning server (same call as the list's Delete).
            await chatRpc(client).deleteChat({ id: processId });
        } catch (err) {
            setDeleteDialog({ pending: false, error: getSpaCocClientErrorMessage(err, 'Could not delete the chat.') });
            return;
        }
        setDeleteDialog(null);
        onChatDeleted?.(taskId);
    }, [client, workspaceId, processId, taskId, onChatDeleted]);
    const archiveInsteadOfDelete = useCallback(() => {
        setDeleteDialog(null);
        conversationArchive.toggleArchive();
    }, [conversationArchive]);

    // ── Per-turn actions: pin, archive ──
    const { handlePinTurn, handleArchiveTurn } = useTurnPinArchive({ client, processId, turnsRef, historyRef, setTurnsAndRef });

    // "Rewind to here": restore the rewound user message into the composer.
    const restoreComposerFromRewind = useCallback((content: string, atts: ChatAttachment[]) => {
        setFollowUpInput(content);
        richTextRef.current?.setValue(content, content.length);
        restoreAttachments(atts);
        richTextRef.current?.focus();
    }, [restoreAttachments]);
    const handleRewindError = useCallback((message: string) => addToast(message, 'error'), [addToast]);
    const rewind = useRewindTurn({
        client,
        processId,
        restoreComposer: restoreComposerFromRewind,
        refreshConversation,
        onError: handleRewindError,
    });
    // Idle guard (AC-04 UX state): withhold the rewind action while the
    // conversation is sending / generating / has queued messages, which hides
    // the menu item.
    //
    // Codex is also withheld here (AC-07): it has no native rewind primitive, so
    // the action is never offered. This uses `conversationProvider`, not
    // `sessionProvider`, which collapses unrecognized providers onto the user's
    // default and would mislabel a chat. Per-turn anchor eligibility is decided
    // in the bubble (which gets the same value via
    // `rewindProvider`); the backend stays the definitive gate and surfaces an
    // error toast for anything it still rejects.
    const rewindUnsupportedProvider = conversationProvider === 'codex';
    const rewindAction = planChatBusy || rewindUnsupportedProvider ? undefined : rewind.requestRewind;
    const showImplementationBanners = !hidePlanBanners && effectiveConversationMode !== 'sentinel';
    // A project orchestrator runs in a fixed read-only mode but may still move
    // to another provider (e.g. when its provider's quota runs out).
    const workflowOwnsProvider = isProjectOrchestrator
        ? false
        : !!getRalphContext(task)
            || loadedConversationMode === 'ralph'
            || loadedConversationMode === 'sentinel'
            || (selectedMode !== 'ask' && selectedMode !== 'autopilot');
    const providerSwitchDisabledReason = !chatProviderSwitchingEnabled
        ? 'locked to this conversation'
        : workflowOwnsProvider
            ? 'Provider switching is unavailable for workflow conversations'
            : pendingAskUserBatch
                ? 'Answer the pending question before switching provider'
                : isCompacting
                    ? 'Wait for compaction to finish before switching provider'
                    : rewind.pending || rewind.targetIndex !== null
                        ? 'Finish or cancel the rewind before switching provider'
                        : sending || isActiveGeneration || isPending || (pendingQueue?.length ?? 0) > 0
                            ? 'Wait for the conversation to become idle before switching provider'
                            : inputDisabled
                                ? 'Provider switching is unavailable for this conversation'
                                : undefined;

    // Inline "Edit message" editor: at most one turn is in edit mode at a time,
    // so a single index is the whole state — opening a second editor implicitly
    // discards the first. Unlike `rewindAction`, the handler is passed even while
    // the conversation is busy: the bubble renders the pencil disabled with a
    // tooltip rather than making the affordance disappear mid-stream.
    const editTurnDisabledReason = planChatBusy ? EDIT_BUSY_TOOLTIP : undefined;
    const edit = useEditTurn({
        client,
        processId,
        refreshConversation,
        // `includeComposerContext: false` keeps the main composer's draft, paste
        // buffer and attached context out of this send — the editor is the only
        // source — while the editor's own attachments ride along explicitly.
        sendEdited: useCallback(async (text: string, atts: ChatAttachment[]) => {
            lastFailedMessageRef.current = '';
            await sendFollowUp(text, 'enqueue', { includeComposerContext: false, attachmentsOverride: atts });
        }, [sendFollowUp]),
        // `sendFollowUp` surfaces its own error and never rejects; this ref is
        // its record of the last send that failed.
        didSendFail: useCallback(() => lastFailedMessageRef.current !== '', []),
        restoreComposer: restoreComposerFromRewind,
        onError: handleRewindError,
    });

    const renderInlineTurnEditor = useCallback((turnIndex: number) => {
        if (edit.editingTurnIndex !== turnIndex) return null;
        // The two bubble render sites index turns differently (stored
        // `turnIndex` vs. array position), so accept either.
        const turn = turns.find(t => t.turnIndex === turnIndex) ?? turns[turnIndex];
        return (
            <InlineTurnEditor
                initialText={typeof turn?.content === 'string' ? turn.content : ''}
                initialImages={turn?.images}
                workspaceId={workspaceId}
                skills={augmentedSkills}
                pending={edit.pending}
                error={edit.error}
                onCancel={edit.cancelEdit}
                onSubmit={(submission) => { void edit.submitEdit(turnIndex, submission); }}
            />
        );
    }, [edit, turns, workspaceId, augmentedSkills]);

    const handleCancelPendingMessage = useCallback((messageId: string) => {
        if (!processId) return;
        const routeScope = workspaceId ?? effectiveWorkspaceId;
        if (!scopedOwner && resolveCloneRoute(routeScope).kind === 'unresolved-remote') {
            setError('The owning server is unavailable. Reconnect it before removing this message.');
            return;
        }
        let removed: QueuedMessage | undefined;
        setPendingQueue(prev => {
            removed = prev.find(m => m.id === messageId);
            return prev.filter(m => m.id !== messageId);
        });
        deleteQueuedMessage(processId, messageId, chatTargetForClient(scopedOwner ? client : getCocClientForWorkspace(routeScope))).catch(() => {
            if (removed) {
                setPendingQueue(prev => (prev.some(m => m.id === messageId) ? prev : [...prev, removed!]));
            }
        });
    }, [client, processId, workspaceId, effectiveWorkspaceId, owningWorkspaceId, scopedOwner]);

    const handleFork = useCallback(async () => {
        if (!processId || forking) return;
        setForking(true);
        try {
            const forkedId = await forkChat(processId, chatTargetForClient(client));
            if (forkedId && workspaceId) {
                location.hash = '#repos/' + encodeURIComponent(workspaceId) + '/activity/' + encodeURIComponent(forkedId);
            }
        } catch (err: any) {
            console.error('Fork failed:', err);
        } finally {
            setForking(false);
        }
    }, [processId, forking, workspaceId]);

    const openChatProcess = useCallback((targetProcessId: string) => {
        if (onOpenProcess) {
            onOpenProcess(targetProcessId);
            return;
        }
        if (!standalone) {
            queueDispatch({ type: 'SELECT_QUEUE_TASK', id: targetProcessId, repoId: sourceSelectionId ?? workspaceId });
        }
        if (workspaceId) {
            location.hash = '#repos/' + encodeURIComponent(sourceSelectionId ?? workspaceId) + '/activity/' + encodeURIComponent(targetProcessId);
        }
    }, [standalone, workspaceId, sourceSelectionId, onOpenProcess, queueDispatch]);

    // Re-run a failed task from its original payload in a new chat, optionally
    // on another provider. Enqueues a fresh copy server-side and navigates to it.
    const handleRetryTask = useCallback(async (provider?: ConcreteChatProvider) => {
        if (retryingTask) return;
        setRetryingTask(true);
        try {
            const res = await retryQueueTask(client, bareTaskId, provider || undefined);
            const newId = res?.task?.id;
            if (newId) {
                openChatProcess(toQueueProcessId(String(newId)));
            }
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, 'Failed to retry task.'));
        } finally {
            setRetryingTask(false);
        }
    }, [retryingTask, bareTaskId, client, openChatProcess]);
    const handleRetrySameTask = useCallback(() => { void handleRetryTask(); }, [handleRetryTask]);

    // User follow-ups after the first message; a restart re-sends only the first.
    const laterUserMessageCount = Math.max(0, turns.filter(t => t.role === 'user' && !t.deletedAt).length - 1);
    const restartButton = (
        <RestartWithProviderButton
            currentProvider={conversationProvider}
            error={plainChatFailure(processDetails?.error) ?? null}
            laterMessageCount={laterUserMessageCount}
            baseUrl={owningServerBaseUrl}
            quotaTarget={owningServerBaseUrl ?? workspaceId}
            busy={retryingTask}
            onRestart={(provider) => { void handleRetryTask(provider); }}
        />
    );
    const restartAction = canRetryFailedTask ? restartButton : undefined;

    const usageLimitRetry = readUsageLimitRetryState(metadataProcess?.metadata as Record<string, unknown> | undefined);
    // A known retry time: the banner stands in for the error text, the partial notice and the red box.
    const waitingOnUsageLimit = !readOnly && !!usageLimitWaitAt(effectiveStatus, usageLimitRetry);
    const usageLimitRetryBanner = usageLimitRetry && !readOnly ? (
        <UsageLimitRetryBanner
            state={usageLimitRetry}
            actions={waitingOnUsageLimit && canRetryFailedTask ? restartButton : undefined}
            onRetryNow={() => retryUsageLimitNow(processId, chatTargetForClient(client))}
            onCancel={() => chatRpc(client).updateChat({ chat: { id: processId }, updateMask: { paths: ['usage_limit'] } })}
        />
    ) : null;

    // Orchestrator out of quota: continue the same conversation on another
    // provider (behind the follow-up provider switching flag). The failed turn
    // is already in the transcript the new provider receives, so the resend is
    // a short continue prompt rather than a duplicate of the user's message.
    const orchestratorQuotaHit = !!usageLimitRetry
        || (effectiveStatus === 'failed' && isQuotaFailure(processDetails?.error ?? null));
    const orchestratorSwitchBanner = isProjectOrchestrator && orchestratorQuotaHit && !readOnly
        && chatProviderSwitchingEnabled && !providerSwitchDisabledReason ? (
        <div className="mt-2" data-testid="orchestrator-provider-switch">
            <RestartWithProviderButton
                variant="switch"
                currentProvider={conversationProvider}
                error={processDetails?.error ?? 'usage limit'}
                laterMessageCount={0}
                baseUrl={owningServerBaseUrl}
                quotaTarget={owningServerBaseUrl ?? workspaceId}
                busy={sending}
                onRestart={(provider) => {
                    setPendingProvider(null);
                    void sendFollowUp(providerSwitchResendPrompt(conversationProvider), 'enqueue', {
                        includeComposerContext: false,
                        providerOverride: provider,
                    });
                }}
            />
        </div>
    ) : null;

    const restartResume = readPendingRestartResume(metadataProcess?.metadata as Record<string, unknown> | undefined, effectiveStatus);
    const restartResumeBanner = restartResume && !readOnly ? (
        <RestartResumeBanner
            state={restartResume}
            onResumeNow={() => chatRpc(client).retryNow({ chatId: processId })}
            onCancel={() => chatRpc(client).updateChat({ chat: { id: processId }, updateMask: { paths: ['restart_resume'] } })}
        />
    ) : null;

    const restartedAs = metadataProcess?.metadata?.restartedAs as { processId?: string; provider?: string } | undefined;
    const restartedFrom = metadataProcess?.metadata?.restartedFrom as string | undefined;
    const restartLinks = (restartedAs?.processId || restartedFrom) ? (
        <div className="flex flex-wrap gap-3 text-xs" data-testid="restart-links">
            {restartedFrom && (
                <button
                    type="button"
                    className="text-[#5b4bdb] hover:underline"
                    onClick={() => openChatProcess(restartedFrom)}
                    data-testid="restarted-from-link"
                >
                    ← Restarted from previous chat
                </button>
            )}
            {restartedAs?.processId && (
                <button
                    type="button"
                    className="text-[#5b4bdb] hover:underline"
                    onClick={() => openChatProcess(restartedAs.processId!)}
                    data-testid="restarted-as-link"
                >
                    {isConcreteChatProvider(restartedAs.provider)
                        ? `Restarted on ${getProviderLabel(restartedAs.provider)} →`
                        : 'Restarted in a new chat →'}
                </button>
            )}
        </div>
    ) : null;

    const scrollToBottom = () => {
        if (conversationContainerRef.current) {
            conversationContainerRef.current.scrollTop = conversationContainerRef.current.scrollHeight;
        }
    };

    const handleOpenPlanFile = useCallback((filePath: string) => {
        if (!filePath.toLowerCase().endsWith('.md')) return;
        // Same routing as an in-chat plan link: a right side panel note tab when
        // one hosts this chat, otherwise the docked canvas.
        openFileRef({
            fullPath: filePath,
            wsId: workspaceId,
            kind: 'note',
        });
    }, [openFileRef, workspaceId]);

    // Notice shown when a terminal task has no resumable session. For *failed*
    // tasks (e.g. the first message failed before a session existed), offer a
    // one-click retry that re-runs the task from its original payload.
    const noSessionNotice = (
        <div className="border-t border-[#e0e0e0] dark:border-[#3c3c3c] p-3">
            <div className="text-[#848484] text-sm text-center">
                {effectiveStatus === 'failed'
                    ? 'This task failed before a chat session was created.'
                    : 'Follow-up chat is not available for this process type.'}
            </div>
            {effectiveStatus === 'failed' && (
                <div className="mt-2 flex justify-center">
                    {restartButton}
                </div>
            )}
        </div>
    );

    // One bundle feeding both the built-in header and `onHeaderMetadataChange`,
    // so the visible header and the published metadata can never diverge.
    const headerMetadata: ChatHeaderMetadata = useMemo(() => ({
        metadataProcess,
        turnsCount: turns.length,
        isPending,
        onFork: metadataProcess && task?.status === 'completed' ? handleFork : undefined,
        forking,
        onStartFreshSameContext,
        startingFreshSameContext,
    }), [metadataProcess, turns.length, isPending, task?.status, handleFork, forking, onStartFreshSameContext, startingFreshSameContext]);

    const onHeaderMetadataChangeRef = useRef(onHeaderMetadataChange);
    onHeaderMetadataChangeRef.current = onHeaderMetadataChange;
    useEffect(() => {
        if (!hideHeader) return;
        onHeaderMetadataChangeRef.current?.(headerMetadata);
        return () => { onHeaderMetadataChangeRef.current?.(null); };
    }, [hideHeader, headerMetadata, taskId]);

    const showMiniMap = !loading && effectiveConversationMode !== 'sentinel' && variant !== 'floating' && !isMobile;

    return (
        <div className="flex-1 flex flex-col min-h-0" data-testid="activity-chat-detail" {...(workspaceId ? { 'data-ws-id': workspaceId } : {})}>
            {!hideHeader && (
                <ChatHeader
                    task={task}
                    metadataProcess={headerMetadata.metadataProcess}
                    planPath={effectivePlanPath}
                    createdFiles={displayFiles}
                    pinnedFile={pinnedFile}
                    onBack={onBack}
                    variant={variant}
                    isPopOut={isPopOut}
                    loading={loading}
                    turns={turns}
                    isPending={headerMetadata.isPending}
                    copied={copied}
                    setCopied={setCopied}
                    taskId={taskId}
                    onPopOut={handlePopOut}
                    onFloat={handleFloat}
                    title={chatTitle}
                    wsId={workspaceId}
                    turnsContainerRef={turnsContainerRef}
                    isSelecting={selection.isSelecting}
                    onToggleSelecting={selection.toggleSelecting}
                    onToggleExplorer={canOpenExplorer ? handleToggleExplorer : undefined}
                    explorerOpen={explorerOpen}
                    onFork={headerMetadata.onFork}
                    forking={headerMetadata.forking}
                    // A hosted chat lists its crons in the panel's Automation tab instead.
                    cronCount={unifiedPanelHost ? 0 : cronsHook.manageableCount}
                    hasActiveCrons={cronsHook.hasActiveCrons}
                    onToggleCronPanel={() => setCronPanelOpen(v => !v)}
                    onRenameTitle={processId ? () => setRenameOpen(true) : undefined}
                    onStartFreshSameContext={headerMetadata.onStartFreshSameContext}
                    startingFreshSameContext={headerMetadata.startingFreshSameContext}
                    isPinned={conversationPin.isPinned}
                    pinPending={conversationPin.pending}
                    onTogglePin={conversationPin.available && !readOnly ? conversationPin.togglePin : undefined}
                    onShowPad={chatPadEnabled && processId ? chatPadView.reveal : undefined}
                    isArchived={conversationArchive.isArchived}
                    archivePending={conversationArchive.pending}
                    onToggleArchive={conversationArchive.available && !readOnly ? conversationArchive.toggleArchive : undefined}
                    onDelete={onChatDeleted && conversationArchive.available && !readOnly ? () => setDeleteDialog({ pending: false, error: null }) : undefined}
                    cleanupBlocked={cleanupBlocked}
                    viewToggle={hasSubAgents && !loading && !isPending && variant !== 'floating'
                        ? (
                            <AgentTreeMenu
                                root={agentRoot}
                                selectedAgentId={selectedAgentId}
                                mapOpen={effectiveNav.kind === 'map'}
                                onSelectAgent={handleSelectAgent}
                                onOpenMap={handleOpenMap}
                            />
                        )
                        : undefined}
                />
            )}
            {cronPanelOpen && isCronEnabled() && !unifiedPanelHost && (
                <div className="relative">
                    <CronManagementPanel
                        crons={cronsHook.crons}
                        isOpen={cronPanelOpen}
                        onClose={() => setCronPanelOpen(false)}
                        onPause={cronsHook.pause}
                        onResume={cronsHook.resume}
                        onCancel={cronsHook.cancel}
                    />
                </div>
            )}
            <div className="relative flex-1 min-h-0 flex flex-row overflow-hidden min-w-0">
            {/* Left stack: conversation + composer. The canvas (when open) is a
                full-height sibling column to the right of this whole stack. */}
            <div ref={whisperSkillBoundaryRef} className="flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden">
            <WhisperSkillDetailDialogProvider boundaryRef={whisperSkillBoundaryRef} scopeKey={`${workspaceId ?? ''}:${taskId}`}>
            <ChatCommitOpenerContext.Provider value={openCommitInPanel}>
            {!isPending && effectiveNav.kind === 'thread' && (
                <ChatComposerPrChips
                    key={`${effectiveWorkspaceId ?? ''}:${taskId}`}
                    mode={effectiveConversationMode}
                    turns={turns}
                    workspaceId={effectiveWorkspaceId}
                    remoteUrl={workspaceRemoteUrl}
                    taskId={bareTaskId}
                    processId={processId ?? taskId}
                />
            )}
            <div className="relative flex-1 min-h-0 flex flex-col overflow-x-hidden min-w-0">
                <div className="relative flex flex-col min-w-0 overflow-hidden" style={{ flex: '1 1 auto', minHeight: 0 }}>
                    {/* Inner row: ConversationArea + MiniMap, or the Agents canvas */}
                    <div className="relative flex flex-1 min-h-0 overflow-hidden min-w-0">
                    {showAgentDetail && selectedAgentNode ? (
                    <SubAgentDetailView
                        node={selectedAgentNode}
                        path={subAgentPath}
                        turns={subAgentTurns ?? []}
                        onNavigate={handleSelectAgent}
                        task={task}
                        taskId={taskId}
                        wsId={workspaceId}
                        processId={processId ?? bareTaskId}
                        processType={fullTask?.type ?? task?.type}
                        provider={sessionProvider}
                        variant={variant}
                    />
                    ) : effectiveNav.kind === 'map' ? (
                    <AgentCanvas root={agentRoot} onOpenAgentDetail={openAgentDetail} />
                    ) : (
                    <>
                    <DecisionHostProvider value={decisionHost}>
                    <ConversationArea
                        conversationMode={effectiveConversationMode}
                        conversationOwnerKey={JSON.stringify([historyOwner, historyBaseUrl])}
                        sourceSelectionId={sourceSelectionId}
                        sourceBaseUrl={sourceBaseUrl}
                        loading={loading}
                        error={displayedError}
                        turns={turns}
                        historyPaging={pagingEnabled ? historyPaging : undefined}
                        pendingQueue={pendingQueue}
                        backgroundTasks={backgroundTasks}
                        onStopBackgroundTasks={handleStop}
                        streamStallMinutes={streamStallMinutes}
                        pendingAskUserBatch={pendingAskUserBatch}
                        onAskUserAnswered={() => {
                            // Clear the snapshot too (mirrors the server's clear); otherwise any
                            // later processDetails spread re-hydrates the answered batch.
                            setPendingAskUserBatch(null);
                            setProcessDetails((prev: any) => prev?.pendingAskUser ? { ...prev, pendingAskUser: undefined } : prev);
                        }}
                        workspaceId={workspaceId}
                        isScrolledUp={isScrolledUp}
                        scrollRef={conversationContainerRef}
                        turnsContainerRef={turnsContainerRef}
                        onScrollToBottom={scrollToBottom}
                        isPending={isPending}
                        task={task}
                        fullTask={fullTask}
                        onCancel={handleCancel}
                        onMoveToTop={handleMoveToTop}
                        variant={variant}
                        taskId={taskId}
                        wsId={workspaceId}
                        isSelecting={selection.isSelecting}
                        selectedTurns={selection.selectedTurns}
                        onTurnClick={selection.handleTurnClick}
                        onCopySelected={handleCopySelected}
                        onCancelSelection={selection.stopSelecting}
                        onAttachContext={handleAttachContext}
                        onReplyToSelection={replyToSelectionUnavailable ? undefined : handleReplyToSelection}
                        onPinTurn={handlePinTurn}
                        onArchiveTurn={handleArchiveTurn}
                        onRewindTurn={rewindAction}
                        onEditTurn={edit.startEdit}
                        editTurnDisabledReason={editTurnDisabledReason}
                        renderInlineTurnEditor={renderInlineTurnEditor}
                        processId={processId ?? bareTaskId}
                        openNotePath={openNotePath}
                        processType={fullTask?.type ?? task?.type}
                        onCancelPendingMessage={handleCancelPendingMessage}
                        inputRef={richTextRef}
                        onSendInterruptedTurnFollowUp={sendInterruptedTurnFollowUp}
                        mcpOAuth={mcpOAuth}
                        processError={plainChatFailure(processDetails?.error) ?? null}
                        provider={sessionProvider}
                        rewindProvider={conversationProvider}
                        activeProviderSegment={activeProviderSegment}
                        sidenotes={quickAsk.items}
                        onCreateSidenote={quickAsk.createSidenote}
                        onRetrySidenote={quickAsk.retrySidenote}
                        onDeleteSidenote={quickAsk.deleteSidenote}
                        onCopySidenote={(note, text) => { try { void navigator.clipboard?.writeText(text ?? note.answer); } catch { /* ignore */ } }}
                        onFollowUpSidenote={quickAsk.followUpSidenote}
                        onRetrySidenoteTurn={quickAsk.retrySidenoteTurn}
                        postConversationContent={usageLimitRetryBanner || orchestratorSwitchBanner || restartResumeBanner || restartLinks ? <>{usageLimitRetryBanner}{orchestratorSwitchBanner}{restartResumeBanner}{restartLinks}</> : null}
                        restartAction={restartAction}
                        waitingOnUsageLimit={waitingOnUsageLimit}
                        isCompacting={isCompacting}
                        compactionQueued={compactionQueued}
                        compactionError={failedCompactionKey && !compactionErrorDismissed ? persistedCompaction?.error : undefined}
                        onDismissCompactionError={dismissCompactionError}
                        onCancelCompaction={() => {
                            if (!processId) return;
                            void chatRpc(client).compactChat({ chatId: processId, cancel: true })
                                .then(() => refreshConversation(processId))
                                .catch(error => addToast(getSpaCocClientErrorMessage(error, 'Failed to cancel compaction.'), 'error'));
                        }}
                        compactInstructions={compactInstructions}
                        searchHighlightQuery={searchHighlightQuery}
                    />
                    </DecisionHostProvider>
                    {chatPadEnabled && processId && !loading && (
                        <ChatPadCard
                            pad={chatPad.pad}
                            aiChangedRowIds={chatPad.aiChangedRowIds}
                            aiWriteSeq={chatPad.aiWriteSeq}
                            onSave={chatPad.save}
                            mode={chatPadView.mode}
                            onModeChange={chatPadView.setMode}
                            revealed={chatPadView.revealed}
                            mobile={isMobile}
                        />
                    )}
                    {/* Omit the component itself so Sentinel has no rail or minimap effects. */}
                    {showMiniMap && (
                        <ConversationMiniMap
                            turns={turns}
                            scrollContainerRef={conversationContainerRef}
                            turnsContainerRef={turnsContainerRef}
                            pagingEnabled={pagingEnabled === true}
                        />
                    )}
                    </>
                    )}
                    </div>
                    {/* Ralph grilling complete — show Start Ralph panel (thread view only).
                        hidePlanBanners suppresses both launch paths together in embedded
                        surfaces (e.g. NoteChatPanel) alongside the ImplementPlanCard below. */}
                    {effectiveNav.kind === 'thread' && showImplementationBanners && (() => {
                        const ralphCtx = getRalphContext(task);
                        const goalPath = (task?.metadata?.ralphGoal as { path?: string } | undefined)?.path
                            || detectedGoalFile || (task?.metadata?.goalFilePath as string | undefined) || '';
                        // Path 1: traditional grilling-phase → start
                        // Prefer the goal file (authoritative spec) over
                        // extracting from the last assistant turn, which is
                        // often a short synthesis that drops detail.
                        // Managed interviews always project `ralphGoal` (null until the
                        // server validates readiness); unmanaged ones keep the legacy gate.
                        const managedGoalReady = task?.metadata?.ralphGoal === undefined
                            || ((task.metadata.ralphGoal || task.metadata.ralphLaunchedSession) && !task.pendingAskUser);
                        if (ralphCtx && ralphCtx.phase === 'grilling' && task?.status === 'completed' && managedGoalReady) {
                            return (
                                <RalphStartPanel
                                    processId={processId ?? taskId}
                                    workspaceId={workspaceId}
                                    sourceSelectionId={sourceSelectionId}
                                    sourceBaseUrl={sourceBaseUrl}
                                    turns={turns}
                                    goalFilePath={goalPath || undefined}
                                    approvedGoalSpec={task?.metadata?.ralphApprovedGoalSpec as string | undefined}
                                    approvedTargetKey={task?.metadata?.ralphApprovedTargetKey as string | undefined}
                                    goalRevision={(task?.metadata?.ralphGoal as { revision?: string } | undefined)?.revision}
                                    launchedSession={task?.metadata?.ralphLaunchedSession as RalphLaunchedSession | undefined}
                                    onStarted={(newProcessId, executionWorkspaceId) => {
                                        queueDispatch({ type: 'SELECT_QUEUE_TASK', id: newProcessId, repoId: executionWorkspaceId ?? workspaceId });
                                    }}
                                />
                            );
                        }
                        // Path 2: goal.md detected → direct launch (skip grilling)
                        if (
                            goalPath
                            && isRalphEnabled()
                            && !ralphCtx
                            && task?.status === 'completed'
                        ) {
                            return (
                                <RalphStartPanel
                                    processId={processId ?? taskId}
                                    workspaceId={workspaceId}
                                    sourceSelectionId={sourceSelectionId}
                                    sourceBaseUrl={sourceBaseUrl}
                                    turns={turns}
                                    goalFilePath={goalPath}
                                    useLaunchEndpoint
                                    launchedSession={task?.metadata?.ralphLaunchedSession as RalphLaunchedSession | undefined}
                                    onStarted={(newProcessId, executionWorkspaceId) => {
                                        queueDispatch({ type: 'SELECT_QUEUE_TASK', id: newProcessId, repoId: executionWorkspaceId ?? workspaceId });
                                    }}
                                />
                            );
                        }
                        return null;
                    })()}
                    {/* Plan file complete — offer one-click handoff to autopilot (thread view only) */}
                    {effectiveNav.kind === 'thread' && showImplementationBanners && isTerminal && !planChatBusy && resolveLoadedTaskMode(task) === 'ask' && effectivePlanPath && (
                        <ImplementPlanCard
                            planFilePath={effectivePlanPath}
                            planFiles={switchablePlanFiles}
                            planCanvasId={effectivePlanCanvasId}
                            workspaceId={workspaceId}
                            workingDirectory={workingDirectory}
                            sourceIsRemote={sourceRemoteInfo.isRemote}
                            sourceBaseUrl={sourceRemoteInfo.baseUrl}
                            onOpenPlanFile={effectivePlanCanvasId ? undefined : handleOpenPlanFile}
                            existingRuns={resolvedRuns}
                            availableTargets={implementTargets}
                            sourceProcessId={processId ?? undefined}
                            sourceMetadata={task?.metadata}
                            onViewRun={(runProcessId, targetWorkspaceId) => {
                                // Open the run on the server it was dispatched to: a remote
                                // run resolves to its target workspace/server, local runs to
                                // the current repo (AC-05).
                                queueDispatch({ type: 'SELECT_QUEUE_TASK', id: runProcessId, repoId: targetWorkspaceId ?? workspaceId });
                            }}
                            onRecordPersisted={(record) => {
                                setTask((prev: any) => {
                                    if (!prev) return prev;
                                    const prevImpls = Array.isArray(prev.metadata?.implementations)
                                        ? prev.metadata.implementations
                                        : [];
                                    return {
                                        ...prev,
                                        metadata: {
                                            ...prev.metadata,
                                            implementations: [...prevImpls, record],
                                        },
                                    };
                                });
                            }}
                            onImplemented={(newProcessId) => {
                                queueDispatch({ type: 'SELECT_QUEUE_TASK', id: newProcessId, repoId: workspaceId });
                            }}
                        />
                    )}
                </div>
            </div>
            {!isPending && noSessionForFollowUp && !readOnly && effectiveNav.kind !== 'agent' && (
                noSessionNotice
            )}
            {!isPending && !noSessionForFollowUp && !readOnly && effectiveNav.kind !== 'agent' && (
                <>
                {(pendingSend?.slow || stopNotice?.scope === stopScope) && (
                    <div role="status" className="shrink-0 px-3 py-1 text-xs text-amber-700 dark:text-amber-300">
                        {stopNotice?.scope === stopScope
                            ? `${pendingSend?.slow ? 'Send is not confirmed yet. ' : ''}${stopNotice.text}`
                            : 'Send is not confirmed yet. Your message is saved.'}
                    </div>
                )}
                <FollowUpInputArea
                    getDictationContext={getDictationContext}
                    browserOwner={browserWorkspaceId && browserRoutingRef ? { workspaceId: browserWorkspaceId, routingRef: browserRoutingRef } : undefined}
                    browserModeActive={metadataProcess?.metadata?.browserMode === true}
                    onBrowserModeChange={handleBrowserModeChange}
                    getAttachedContext={attachedContext.getItems}
                    attachmentDestinationId={sourceSelectionId}
                    workspaceRoot={workspaceRootPath || undefined}
                    richTextRef={richTextRef}
                    inputDisabled={inputDisabled}
                    sending={sending}
                    isActiveGeneration={isActiveGeneration}
                    isCancelling={isCancelling}
                    error={displayedError}
                    nonRetryableError={nonRetryableFollowUpError}
                    onRetryTask={canRetryFailedTask ? handleRetrySameTask : undefined}
                    retryingTask={retryingTask}
                    disabledPlaceholder={disabledPlaceholder ?? undefined}
                    suggestions={suggestions}
                    followUpInput={followUpInput}
                    setFollowUpInput={setFollowUpInput}
                    selectedMode={selectedMode}
                    setSelectedMode={setSelectedModeFromUser}
                    onSend={sendFollowUpWithPrefix}
                    onRetry={retryError}
                    retryLabel={retryLabel}
                    retrying={!!currentReadError && readPending}
                    onStop={handleStop}
                    skills={augmentedSkills}
                    attachments={attachments}
                    onAttachmentPaste={addFromPaste}
                    onAttachmentRemove={removeAttachment}
                    onAttachmentFiles={addFromFileInput}
                    attachmentError={attachmentError}
                    pastePreview={{
                        pastedContent: textPaste.pastedContent,
                        charCount: textPaste.charCount,
                        previewLines: textPaste.previewLines,
                        onTextPaste: textPaste.addFromPaste,
                        clearPaste: textPaste.clearPaste,
                    }}
                    attachedContext={attachedContext.items}
                    onRemoveAttachedContext={attachedContext.remove}
                    onAttachSessionContext={attachedContext.addSessionContext}
                    workspaceId={workspaceId}
                    currentProcessId={processId ?? taskId}
                    canRetrieveConversations={canRetrieveConversations}
                    task={task}
                    slashCommands={slashCommands}
                    modelCommand={modelCommand}
                    sessionModel={composerSessionModel}
                    hideModeSelector={hideModeSelector || isProjectOrchestrator}
                    settingsPending={composerSettingsPending}
                    allowedModes={effectiveAllowedModes}
                    workingDirectory={workingDirectory}
                    sessionTokenLimit={sessionTokenLimit}
                    sessionCurrentTokens={sessionCurrentTokens}
                    sessionSystemTokens={sessionSystemTokens}
                    sessionToolTokens={sessionToolTokens}
                    sessionConversationTokens={sessionConversationTokens}
                    contextAutoCompact={contextAutoCompact}
                    activeProvider={conversationProvider}
                    selectedProvider={composerProvider}
                    providerOptions={followUpProviderOptions}
                    providerOptionsLoading={followUpProvidersLoading}
                    onProviderChange={handleFollowUpProviderChange}
                    providerSwitchDisabledReason={providerSwitchDisabledReason}
                    effortOverride={effortOverride}
                    effortOptions={effortOptions}
                    effortDisabled={effortPickerDisabled}
                    fixedEffortNote={isProjectOrchestrator ? ORCHESTRATOR_EFFORT_NOTE : undefined}
                    onEffortChange={handleEffortChange}
                    useEffortTierMode={useFollowUpEffortTierMode}
                    effortTierMap={followUpEffortTierMap}
                    selectedEffortTier={selectedFollowUpEffortTier}
                    onEffortTierChange={handleFollowUpEffortTierChange}
                    customModelEffort={activeFollowUpCustom}
                    onCustomModelEffortChange={handleFollowUpCustomModelEffortChange}
                    customModels={pickableModels}
                    chatStyle={chatStyleSelectorEnabled ? followUpChatStyle : undefined}
                    onChatStyleChange={chatStyleSelectorEnabled ? handleFollowUpChatStyleChange : undefined}
                />
                </>
            )}
            </ChatCommitOpenerContext.Provider>
            </WhisperSkillDetailDialogProvider>
            </div>{/* /left stack */}
            {sourceCanvasColumn}
            {whisperDiffColumn}
            {sourceCanvasCover}
            </div>{/* /canvas split row */}
            <RenameDialog
                open={renameOpen}
                currentTitle={(task?.customTitle as string | undefined) || ''}
                onCancel={() => setRenameOpen(false)}
                onConfirm={async (newTitle) => {
                    setRenameOpen(false);
                    if (!processId) return;
                    try {
                        await chatRpc(client).updateChat({ chat: { id: processId, title: newTitle }, updateMask: { paths: ['title'] } });
                    } catch { /* WS will sync eventually */ }
                }}
            />
            <RewindConfirmDialog
                open={rewind.targetIndex !== null}
                pending={rewind.pending}
                onConfirm={rewind.confirm}
                onCancel={rewind.cancel}
            />
            <DeleteChatConfirmDialog
                open={deleteDialog !== null}
                pending={deleteDialog?.pending}
                error={deleteDialog?.error}
                onConfirm={() => { void confirmDeleteConversation(); }}
                onCancel={() => setDeleteDialog(null)}
                onArchiveInstead={conversationArchive.isArchived ? undefined : archiveInsteadOfDelete}
            />
            <ToastContainer toasts={toasts} removeToast={removeToast} />
        </div>
    );
}

/** A read that failed because the chat does not exist (HTTP 404). */
function isNotFoundError(err: unknown): boolean {
    const status = (err as { status?: unknown } | null)?.status;
    return status === 404;
}
