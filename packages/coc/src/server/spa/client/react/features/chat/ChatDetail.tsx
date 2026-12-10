/**
 * ChatDetail — unified detail surface for the Activity tab.
 *
 * Orchestrates data loading, SSE streaming, follow-up messaging, scroll
 * management, and draft persistence. Delegates rendering to ChatHeader,
 * ConversationArea, and FollowUpInputArea, and behaviour to useChatSSE,
 * useSendMessage, useQueuedTaskPoll, and useChatWindowActions.
 */

import { useChatMcpOAuthPrompts } from './hooks/useChatMcpOAuthPrompts';
import { useEffect, useLayoutEffect, useRef, useState, useMemo, useCallback } from 'react';
import { getCocClientFor, getSpaCocClientErrorMessage } from '../../api/cocClient';
import type { AIProcess } from '@plusplusoneplusplus/coc-client';
import { useCloneBaseUrl, useCocClient } from '../../repos/cloneRouting';
import { patchSeenState } from '../../hooks/preferences/seenStateApi';
import { useWorkspaceOwner } from '../../repos/workspaceOwnerContext';
import { useSentinelNextStepsEnabled } from '../../hooks/feature-flags/useSentinelNextStepsEnabled';
import { useChatStyleSelectorEnabled } from '../../hooks/feature-flags/useChatStyleSelectorEnabled';
import { useChatProviderSwitchingEnabled } from '../../hooks/feature-flags/useChatProviderSwitchingEnabled';
import { useBotControlUpdates } from './hooks/useBotControlUpdates';
import { useToolInventoryUpdates } from './hooks/useToolInventoryUpdates';
import { isChatStyle, type ChatStyle, type ProcessAutoCompactState } from '@plusplusoneplusplus/coc-client';
import { getCocClientForWorkspace, lookupCloneBaseUrl, resolveCloneRoute } from '../../repos/cloneRegistry';
import { buildRemoteCloneKey, parseRemoteCloneKey } from '../../repos/cloneIdentity';
import { useBrowserControlScope } from '../../shared/file-path/browser-control-scope';
import { isRemoteWorkspace } from '../../repos/remoteWorkspaceAggregation';
import { useWorkspaceRemoteUrl } from '../../repos/useWorkspaceRemoteUrl';
import { getConversationTurns, getRetryProvider } from './conversation/chatConversationUtils';
import { getSessionIdFromProcess } from './conversation/ConversationMetadataPopover';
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
import { scanTurnsForCreatedFiles, scanTurnsForPlanCanvas } from '../../utils/conversationScan';
import { toQueueProcessId, isQueueProcessId, toTaskId } from '../../utils/queue-process-id';
import type { ClientConversationTurn } from '../../types/dashboard';
import { getDraft, setDraft, pruneExpired } from './hooks/useDraftStore';
import { clearAskUserDraftsForProcess } from './hooks/useAskUserDraftStore';
import { buildMetadataProcess } from '../../utils/chatUtils';
import { resolveChatWorkspaceId } from '../../utils/resolveChatWorkspaceId';
import type { QueuedMessage } from '../../utils/chatUtils';
import { useChatSSE } from './hooks/useChatSSE';
import type { RalphGrillPlanningProgress } from './hooks/useChatSSE';
import { SourceCanvasDock, useConversationSourceFiles, useSourceCanvasState, useSourceCanvasContent, useSourceCanvasTree } from './source-canvas';
import { deriveOpenCanvasMemory, type OpenCanvasMemory } from './openCanvasMemory';
import { WhisperDiffDock, useWhisperDiffPanelState, useWhisperDiffState, WHISPER_DIFF_EVENT } from './whisper-diff';
import type { WhisperDiffOpenContext } from './conversation/tool-calls/WhisperCollapsedGroup';
import { useUnifiedPanelHostForChat } from '../repo-detail/unified-right-panel/unifiedPanelHost';
import { useWorkspaceDockToggle } from '../repo-detail/WorkspaceDockToggle';
import { useUnifiedPanelTree } from '../repo-detail/unified-right-panel/unifiedPanelTree';
import { openUnifiedPanelTab } from '../repo-detail/unified-right-panel/unifiedPanelOpen';
import { publishUnifiedCanvasEvent, routeUnifiedCanvasUpdate } from '../repo-detail/unified-right-panel/unifiedCanvasEvents';
import { publishUnifiedChatCanvasActions, withdrawUnifiedChatCanvasActions, type UnifiedChatCanvasActions } from '../repo-detail/unified-right-panel/unifiedChatCanvasActions';
import { usePublishBrowserAnnotationSend } from '../../shared/file-path/browser-annotation-chips';
import { usePublishCurrentChatSend } from '../repo-detail/unified-right-panel/currentChatSend';
import { whisperDiffTabInput } from '../repo-detail/unified-right-panel/unifiedDiffSources';
import { publishUnifiedChatChanges, withdrawUnifiedChatChanges } from '../repo-detail/unified-right-panel/unifiedChatChanges';
import { publishSentinelTodoChat, withdrawSentinelTodoChat } from '../repo-detail/unified-right-panel/sentinelTodoChats';
import { useSentinelResponseLinks } from './hooks/useSentinelResponseLinks';
import { SentinelTodoOriginBar } from '../repo-detail/unified-right-panel/SentinelTodoOriginBar';
import { buildChatChangesContext } from './conversation/tool-calls/chatChangesModel';
import { resolveChatFileLink, OPEN_PANEL_DIRECTORY_EVENT } from '../repo-detail/unified-right-panel/resolveChatFileLink';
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
import { ConversationMiniMap, CONVERSATION_MINIMAP_WIDTH } from './conversation/ConversationMiniMap';
import { AgentCanvas, AgentTreeMenu, SubAgentDetailView, buildAgentRunTreeFromTurns, buildSubAgentTurns, findAgentNode, pathToAgent, readAgentNavFromHash, applyAgentNavToHash } from './agent-canvas';
import type { AgentNav, AgentRunNode } from './agent-canvas';
import { useConversationSelection } from './hooks/useConversationSelection';
import { snapshotConversation, embedMathCssForCopy } from '../../utils/snapshot-copy-utils';
import { copyHtmlToClipboard, copyToClipboard, formatConversationAsText } from '../../utils/format';
import { useScratchpadEnabled } from '../../hooks/feature-flags/useScratchpadEnabled';
import { useChatPadEnabled } from '../../hooks/feature-flags/useChatPadEnabled';
import { useChatPad } from './pad/useChatPad';
import { useChatPadView } from './pad/chat-pad-view-state';
import { ChatPadCard } from './pad/ChatPadCard';
import { useDisplaySettings } from '../../hooks/preferences/useDisplaySettings';
import { useScratchpadState } from './scratchpad/useScratchpadState';
import { ScratchpadDivider } from './scratchpad/ScratchpadDivider';
import { ScratchpadPanel } from './scratchpad/ScratchpadPanel';
import { MobileScratchpadTabBar } from './scratchpad/MobileScratchpadTabBar';
import { buildScratchpadCandidates } from './scratchpad/scratchpadCandidates';
import { resolveLoadedTaskMode } from './chatMode';
import { isJobManagedChat, useChatAutoCompact } from './AutoCompactPanel';
import { normalizeChatMode } from '../../repos/modeConfig';
import { isRalphEnabled, isRalphMultiAgentGrillEnabled, isCanvasEnabled, isCronEnabled, getDefaultProvider, isEffortLevelsEnabled, isSessionContextAttachmentsEnabled, getDefaultChatStyle } from '../../utils/config';
import type { ChatMode } from '../../repos/modeConfig';
import { useProviderReasoningEfforts } from '../../hooks/useProviderReasoningEfforts';
import { useProviderEffortTiers } from '../../hooks/useProviderEffortTiers';
import type { EffortTierKey } from '../../hooks/useProviderEffortTiers';
import type { CustomModelEffort } from './EffortTierSelector';
import { resolveEffortTier, resolveEffectiveTier } from '../../utils/resolveEffortTier';
import { deriveEffort } from '../../utils/effortUtils';
import { RalphStartPanel, type RalphLaunchedSession } from './RalphStartPanel';
import { ImplementPlanCard } from './ImplementPlanCard';
import type { ImplementationRecord, ExistingRun, RunLiveStatus } from './ImplementPlanCard';
import {
    mergeImplementationPrAnnotations,
    parseImplementationPrAnnotation,
} from './implementation-pr-sync';
import { resolveSwitchablePlanFiles } from './implementPlanFiles';
import { buildImplementTargets } from './implementTargets';
import { ForEachPlanReviewCard, type ForEachGenerationMetadata } from './ForEachPlanReviewCard';
import { MapReducePlanReviewCard, type MapReduceGenerationMetadata } from './MapReducePlanReviewCard';
import { getRalphContext } from '@plusplusoneplusplus/coc-client';
import { getStoppedChatResumeUnavailableMessage } from '@plusplusoneplusplus/coc-client';
import { useCrons } from './hooks/useCrons';
import { CronManagementPanel } from './CronManagementPanel';
import { RenameDialog } from '../../ui/RenameDialog';
import { ToastContainer, useToast } from '../../ui/Toast';
import { useConversationPin } from './hooks/useConversationPin';
import { RewindConfirmDialog } from './conversation/RewindConfirmDialog';
import { InlineTurnEditor } from './conversation/InlineTurnEditor';
import { useEditTurn } from './hooks/useEditTurn';
import { useRewindTurn } from './hooks/useRewindTurn';
import { EDIT_BUSY_TOOLTIP } from './hooks/rewindCapability';
import { getProviderLabel, type ChatProvider } from './ProviderBadge';
import type { ChatAttachment } from '../../types/attachments';
import { useConversationRetrievalCapability } from './sessionContextDrop';
import type { RalphGrillSetup } from '@plusplusoneplusplus/coc-client';
import { popOutOpened } from '../../utils/popOutWindow';
import { isConcreteChatProvider, resolveActiveChatProvider, type AgentSelectorProvider, type ConcreteChatProvider } from '../../utils/providerSelection';
import { RestartWithProviderButton } from './RestartWithProviderButton';
import { useChatHistoryPagingEnabled } from './hooks/useChatHistoryPagingEnabled';
import { ObsoleteChatReadError, scrollToTurnElement, useChatHistoryPaging } from './hooks/useChatHistoryPaging';

const CACHE_TTL_MS = 60 * 60 * 1000;

function chatTaskFromProcess(taskId: string, processId: string, process: AIProcess) {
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
        displayName: process.customTitle || process.title,
    };
}

export interface ChatDetailProps {
    taskId: string;
    onBack?: () => void;
    workspaceId?: string;
    /** Clone-qualified dashboard identity for launches and editor attachment routing. */
    sourceSelectionId?: string;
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
     * When true, forces the scratchpad off regardless of the global display setting.
     * Use in embedded chat contexts (e.g. NoteChatPanel) where the scratchpad is
     * redundant or would conflict with the host UI.
     */
    disableScratchpad?: boolean;
    /**
     * Text prefix to prepend to the next follow-up message (e.g. note reference text).
     * Automatically prepended when the user sends and then cleared via onClearPendingPrefix.
     */
    pendingPrefix?: string;
    /** Called after pendingPrefix has been consumed (prepended and sent). */
    onClearPendingPrefix?: () => void;
    /** Reports each accepted process snapshot without issuing another request. */
    onProcessLoaded?: (process: AIProcess) => void;
    /** Opens the reviewed For Each parent-run pane after approval. */
    onOpenForEachRun?: (runId: string) => void;
    /** Opens the reviewed Map Reduce parent-run pane after approval. */
    onOpenMapReduceRun?: (runId: string) => void;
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
}

export function ChatDetail({ taskId, onBack, workspaceId, sourceSelectionId, sourceBaseUrl, isPopOut = false, openNotePath, variant = 'inline', standalone = false, title, hideModeSelector = false, allowedModes, readOnly = false, disableScratchpad = false, pendingPrefix, onClearPendingPrefix, onProcessLoaded, onOpenForEachRun, onOpenMapReduceRun, onStartFreshSameContext, startingFreshSameContext = false, searchHighlightQuery, targetTurnIndex, hideHeader = false, onHeaderMetadataChange, hidePlanBanners = false }: ChatDetailProps) {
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
    const displayedError = currentReadError?.message ?? error;
    const [sessionExpired, setSessionExpired] = useState(false);
    const [isStreaming, setIsStreaming] = useState(false);
    const [suggestions, setSuggestions] = useState<string[]>([]);
    const [isScrolledUp, setIsScrolledUp] = useState(false);
    const [followUpInput, setFollowUpInput] = useState('');
    const [resumeLaunching, setResumeLaunching] = useState(false);
    const [forking, setForking] = useState(false);
    const [retryingTask, setRetryingTask] = useState(false);
    const [resumeFeedback, setResumeFeedback] = useState<{ type: 'success' | 'error'; message: string; command?: string } | null>(null);
    const [processDetails, setProcessDetails] = useState<any>(null);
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
    const [ralphGrillSetup, setRalphGrillSetup] = useState<RalphGrillSetup>({ enabled: true, depth: 'standard', agents: [] });
    const [skills, setSkills] = useState<SkillItem[]>([]);
    const [sessionTokenLimit, setSessionTokenLimit] = useState<number | undefined>(undefined);
    const [sessionCurrentTokens, setSessionCurrentTokens] = useState<number | undefined>(undefined);
    const [sessionSystemTokens, setSessionSystemTokens] = useState<number | undefined>(undefined);
    const [sessionToolTokens, setSessionToolTokens] = useState<number | undefined>(undefined);
    const [sessionConversationTokens, setSessionConversationTokens] = useState<number | undefined>(undefined);
    const [pendingQueue, setPendingQueue] = useState<QueuedMessage[]>([]);
    const [invalidScratchpadPaths, setInvalidScratchpadPaths] = useState<Set<string>>(() => new Set());
    const [backgroundTasks, setBackgroundTasks] = useState<import('./hooks/useChatSSE').BackgroundTasksState | null>(null);
    const [ralphGrillPlanningProgress, setRalphGrillPlanningProgress] = useState<RalphGrillPlanningProgress | null>(null);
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
    const [nav, setNav] = useState<AgentNav>(() => (hashViewSync ? readAgentNavFromHash(window.location.hash) : { kind: 'thread' }));
    const [noteEdits, setNoteEdits] = useState<Array<{
        editId: string; notePath: string; preEditContent: string;
        postEditContent?: string; timestamp: string; turnIndex: number; tooLarge?: boolean;
    }>>([]);
    // Ref to capture latest followUpInput value for stale-closure-safe draft saves
    const followUpInputRef = useRef<string>('');
    const richTextRef = useRef<RichTextInputHandle>(null);
    const selectedModeRef = useRef<ChatMode>('ask');
    // True once the mode selector has been synced from the loaded task (or the
    // user has picked a mode). Lets the sync effect re-run across task
    // snapshots — the first snapshot of a freshly enqueued chat can be a
    // synthetic process without a mode — while never clobbering a user pick.
    const modeSyncDoneRef = useRef(false);
    const setSelectedModeFromUser = useCallback((mode: ChatMode) => {
        modeSyncDoneRef.current = true;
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
    const scratchpadContainerRef = useRef<HTMLDivElement>(null);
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

    const { attachments, images, addFromPaste, addFromFileInput, addScreenshotDataUrl, removeAttachment, clearAttachments, restoreAttachments, error: attachmentError, toPayload } = useFileAttachments();
    // AC-04: receive desktop-shell screenshot pushes into this conversation's draft.
    useDesktopScreenshotAttach(addScreenshotDataUrl);
    const { toasts, addToast, removeToast } = useToast();
    const textPaste = useTextPaste();
    const attachedContext = useAttachedContext();
    useEffect(() => {
        for (const item of attachedContext.getItems()) {
            // Turn snippets reference this conversation's turnIndex; never carry them to another chat.
            if (item.kind === 'sentinel-todo' || item.kind === 'turn') attachedContext.remove(item.id);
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
    const toolInventoryRevision = useToolInventoryUpdates(
        historyBaseUrl, browserWorkspaceId, processDetails?.id,
    );
    const browserSourceClone = parseRemoteCloneKey(historyOwner) ?? parseRemoteCloneKey(owningWorkspaceId);
    const browserRoutingRef = browserWorkspaceId
        ? browserSourceClone ? buildRemoteCloneKey(browserSourceClone.serverId, browserWorkspaceId) : browserWorkspaceId
        : undefined;
    const forEachGeneration = metadataProcess?.metadata?.forEach?.kind === 'generation'
        ? metadataProcess.metadata.forEach as ForEachGenerationMetadata
        : null;
    const mapReduceGeneration = metadataProcess?.metadata?.mapReduce?.kind === 'generation'
        ? metadataProcess.metadata.mapReduce as MapReduceGenerationMetadata
        : null;
    // `/compact` in-progress state (AC-02). The triggering tab uses the optimistic
    // local flag (the compact POST is blocking); reloads and other tabs derive it
    // from the persisted process metadata fetched via processes.get.
    const persistedCompaction = metadataProcess?.metadata?.compaction as
        { state?: string; customInstructions?: string; error?: string } | undefined;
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
    // Preserve the display fallback for OpenCode; capability and catalog lookups
    // use the concrete conversation/composer provider.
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
    const { models: activeProviderModels } = useModels(conversationProvider, owningServerBaseUrl);
    const { models: availableModels } = useModels(composerProvider, owningServerBaseUrl);
    // Per-provider, per-model reasoning-effort preferences for mid-conversation model-swap re-derive.
    const reasoningEfforts = useProviderReasoningEfforts(composerProvider, owningServerBaseUrl);
    const { tiers: followUpEffortTierMap, loading: followUpEffortTiersLoading } = useProviderEffortTiers(composerProvider, owningServerBaseUrl);
    const followUpHasTiers = !followUpEffortTiersLoading && (['low', 'medium', 'high'] as EffortTierKey[]).some(k => !!followUpEffortTierMap[k]?.model);
    const useFollowUpEffortTierMode = isEffortLevelsEnabled() && followUpHasTiers;
    const pickableModels = selectPickableModels(availableModels);
    const modelCommand = useModelCommand(pickableModels);
    const { providers: rawFollowUpProviders, loading: followUpProvidersLoading } = useAgentProviders(owningServerBaseUrl);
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
    const browserEnabled = useBrowserToolEnabled(browserRoutingRef);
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

    const scratchpadEnabled = useScratchpadEnabled() && !disableScratchpad;
    const { scratchpadLayout } = useDisplaySettings();
    const bareTaskId = isQueueProcessId(taskId) ? toTaskId(taskId) : taskId;
    // Conversation identity used to key the per-chat open-view memory and the
    // quick-ask sidenotes: `processId ?? bareTaskId`, so a chat is one identity
    // whether or not its process has resolved yet.
    const canvasPid = processId ?? bareTaskId;
    const quickAsk = useQuickAskSidenotes(canvasPid ?? undefined, workspaceId);
    const scratchpad = useScratchpadState(scratchpadContainerRef, scratchpadLayout, bareTaskId);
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
    const sentinelNextStepsEnabled = useSentinelNextStepsEnabled(sourceRemoteInfo.baseUrl)
        && (!sourceRemoteInfo.isRemote || !!sourceRemoteInfo.baseUrl);
    const chatProviderSwitchingEnabled = useChatProviderSwitchingEnabled(owningServerBaseUrl);
    useEffect(() => {
        if (!chatProviderSwitchingEnabled) setPendingProvider(null);
    }, [chatProviderSwitchingEnabled]);

    const sessionContextAttachmentsEnabled = isSessionContextAttachmentsEnabled();
    const canRetrieveConversations = useConversationRetrievalCapability(workspaceId, sessionContextAttachmentsEnabled);

    // ── Docked source-file canvas (right panel) ─────────────────────────────
    // Mutually exclusive with the scratchpad and the whisper diff: opening it
    // closes those, and opening either of those closes it (one chat-side view at
    // a time). AI canvases are not in this set — they are tabs in the shared
    // right panel and never take width from the conversation.
    const sourceCanvas = useSourceCanvasState({
        onOpen: () => {
            scratchpad.close();
            whisperDiff.close();
        },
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
    // with the scratchpad and the source canvas — opening it closes those, and
    // opening either of those closes it (one chat-side view at a time).
    const whisperDiff = useWhisperDiffPanelState({
        onOpen: () => {
            scratchpad.close();
            sourceCanvas.close();
        },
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

    // A hosted Sentinel publishes its to-do ledger owner — the chat's parent
    // workspace and process — so the panel can offer and auto-open its To-do
    // tab. The panel applies the feature flag; withdrawal follows the host.
    const sentinelTodoOwnerWorkspaceId = effectiveConversationMode === 'sentinel' && processId
        ? parseRemoteCloneKey(owningWorkspaceId ?? '')?.workspaceId
            ?? owningWorkspaceId ?? workspaceId ?? unifiedPanelHost?.workspaceId ?? null
        : null;
    const sentinelTodoOwner = useMemo(() => sentinelTodoOwnerWorkspaceId && processId ? {
        ownerWorkspaceId: sentinelTodoOwnerWorkspaceId,
        ownerRoutingRef: scopedOwner
            ? (parseRemoteCloneKey(scopedOwner.selectionId) ? scopedOwner.selectionId : null)
            : resolveCloneRoute(historyOwner).kind === 'local' ? null : historyOwner,
        processId,
    } : null, [sentinelTodoOwnerWorkspaceId, processId, historyOwner, scopedOwner]);
    const chatTitle: string | undefined = (task?.customTitle as string | undefined) || title || task?.title || task?.displayName;
    useEffect(() => {
        if (chatChangesScopeId === null || sentinelTodoOwnerWorkspaceId === null || !processId) return;
        publishSentinelTodoChat(chatChangesScopeId, taskId, { ownerWorkspaceId: sentinelTodoOwnerWorkspaceId, processId, title: chatTitle });
        return () => withdrawSentinelTodoChat(chatChangesScopeId, taskId);
    }, [chatChangesScopeId, taskId, sentinelTodoOwnerWorkspaceId, processId, chatTitle]);

    // Hosted file links use the workspace panel. Async group/folder resolution
    // belongs to the initiating chat; a later selection must not claim it.
    // Mobile and embedded chats without a matching host keep the source dock.
    const openSourceCanvas = sourceCanvas.open;
    const fileLinkRequest = useRef<AbortController | null>(null);
    useEffect(() => () => fileLinkRequest.current?.abort(),
        [taskId, sourceSelectionId, unifiedPanelHost?.workspaceId, unifiedPanelHost?.chatId]);
    const openFileRef = useCallback((fileRef: Parameters<typeof openSourceCanvas>[0], forceSourceViewer = false) => {
        fileLinkRequest.current?.abort();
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
    }, [openSourceCanvas, unifiedPanelHost, resolvableWorkspaces, sourceSelectionId, taskId, workspaceId, addToast]);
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
            openFileRef(fileRef, detail.forceSourceViewer === true);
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
    const isCancelling = effectiveStatus === 'cancelling';
    const isPending = effectiveStatus === 'queued';
    const isTerminal = effectiveStatus === 'completed' || effectiveStatus === 'failed' || effectiveStatus === 'cancelled';
    const planChatBusy = sending || isActiveGeneration || (pendingQueue?.length ?? 0) > 0;
    const resumeSessionId = getSessionIdFromProcess(processDetails) || getSessionIdFromProcess(task);
    const savedSdkSessionId = [processDetails?.sdkSessionId, task?.sdkSessionId]
        .find((value): value is string => typeof value === 'string' && value.trim().length > 0)
        ?.trim() ?? null;
    const stoppedChatResumeUnavailableError =
        getStoppedChatResumeUnavailableMessage(processDetails)
        ?? getStoppedChatResumeUnavailableMessage(task);
    const cancelledWithoutResumeSession = effectiveStatus === 'cancelled' && processDetails !== null && !savedSdkSessionId;
    const nonRetryableFollowUpError = stoppedChatResumeUnavailableError ?? (cancelledWithoutResumeSession
        ? 'This stopped chat cannot be continued because no SDK session was saved. Start a new chat manually.'
        : null);
    const inputDisabled = loading || isPending || isCancelling || sessionExpired || !!nonRetryableFollowUpError;
    const isCanonicalFork = typeof processDetails?.metadata?.forkSourceId === 'string';
    const noSessionForFollowUp = isTerminal
        && effectiveStatus !== 'cancelled'
        && processDetails !== null
        && !resumeSessionId
        && !isCanonicalFork
        && !nonRetryableFollowUpError;

    const createdFiles = useMemo(() => scanTurnsForCreatedFiles(turns), [turns]);
    const conversationSourceFiles = useConversationSourceFiles(turns, workspaceId);

    // ── Agents view: spatial tree of this chat's recursive sub-agent runs ──
    const agentRoot = useMemo<AgentRunNode>(() => buildAgentRunTreeFromTurns(turns, {
        id: 'root',
        title: (task?.customTitle as string | undefined) || title || task?.title || task?.displayName,
        status: effectiveStatus,
    }), [turns, task?.customTitle, task?.title, task?.displayName, title, effectiveStatus]);

    // Agent navigation only makes sense once this chat has spawned sub-agents.
    // With none, hide the header control and pin rendering to the thread, so a
    // stale `?view=agents` deep-link cannot strand the user on an empty map.
    const hasSubAgents = agentRoot.children.length > 0;
    const rawSelectedAgentId = nav.kind === 'agent' ? nav.id : null;
    const selectedAgentNode = useMemo(
        () => (rawSelectedAgentId ? findAgentNode(agentRoot, rawSelectedAgentId) : null),
        [agentRoot, rawSelectedAgentId],
    );
    const effectiveNav: AgentNav = !hasSubAgents || (nav.kind === 'agent' && !selectedAgentNode)
        ? { kind: 'thread' }
        : nav;
    const selectedAgentId = effectiveNav.kind === 'agent' ? effectiveNav.id : null;
    const showAgentDetail = effectiveNav.kind === 'agent' && selectedAgentNode != null;
    const subAgentTurns = useMemo(
        () => (showAgentDetail && selectedAgentId ? buildSubAgentTurns(turns, selectedAgentId) : null),
        [showAgentDetail, turns, selectedAgentId],
    );
    const subAgentPath = useMemo(
        () => (selectedAgentNode && selectedAgentId ? pathToAgent(agentRoot, selectedAgentId) : []),
        [agentRoot, selectedAgentNode, selectedAgentId],
    );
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

    const handleSelectAgent = useCallback((agentId: string | null) => {
        setNav(agentId ? { kind: 'agent', id: agentId } : { kind: 'thread' });
    }, []);

    const handleOpenMap = useCallback(() => {
        setNav({ kind: 'map' });
    }, []);

    const openAgentDetail = useCallback((node: AgentRunNode) => {
        handleSelectAgent(node.isRoot ? null : node.id);
    }, [handleSelectAgent]);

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

    // Detect .plan.md created mid-conversation and elevate to planPath slot
    const detectedPlanFile = useMemo(
        () => createdFiles.find(f => f.filePath.endsWith('.plan.md'))?.filePath ?? '',
        [createdFiles],
    );
    // Detect ALL .plan.md files (AC-01), preserving conversation scan order. The
    // first equals `detectedPlanFile` (default effective plan); the rest power the
    // Implement banner's plan-file selector when 2+ plans exist.
    const detectedPlanFiles = useMemo(
        () => createdFiles.filter(f => f.filePath.endsWith('.plan.md')).map(f => f.filePath),
        [createdFiles],
    );
    // Detect a canvas written with purpose 'plan' as an alternative plan source
    // when no .plan.md file was created (file-based plans take precedence).
    const detectedPlanCanvas = useMemo(
        () => scanTurnsForPlanCanvas(turns),
        [turns],
    );
    // The canvas title is only a display label; the canvasId drives content reads.
    const effectivePlanPath = planPath || detectedPlanFile || detectedPlanCanvas?.title || '';
    const persistedPlanCanvasId = typeof task?.metadata?.planCanvasId === 'string'
        ? task.metadata.planCanvasId
        : undefined;
    // A real file-based plan takes precedence; only treat as canvas-backed when
    // no .plan.md file was detected/persisted for this task.
    const effectivePlanCanvasId = detectedPlanFile || (planPath && !persistedPlanCanvasId)
        ? undefined
        : (detectedPlanCanvas?.canvasId ?? persistedPlanCanvasId);
    // Keep every auto-detected plan switchable even after the first path is
    // persisted to metadata. Only a path supplied by the task itself, or a
    // canvas-backed plan, intentionally keeps the banner single-file.
    const switchablePlanFiles = useMemo(
        () => resolveSwitchablePlanFiles({
            detectedPlanFiles,
            explicitPlanPath,
            effectivePlanCanvasId,
        }),
        [detectedPlanFiles, explicitPlanPath, effectivePlanCanvasId],
    );

    // Detect goal.md or *.goal.md created mid-conversation for direct Ralph launch
    const detectedGoalFile = useMemo(
        () => createdFiles.find(f => {
            const lower = f.filePath.toLowerCase();
            if (lower.endsWith('.goal.md')) return true;
            const sep = lower.lastIndexOf('/') >= 0 ? '/' : '\\';
            const base = lower.slice(lower.lastIndexOf(sep) + 1);
            return base === 'goal.md';
        })?.filePath ?? '',
        [createdFiles],
    );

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

    // Deduplicate: remove the detected plan file from the regular files list;
    // also remove .md files already tracked in the scratchpad tabs so they
    // don't appear in both the References dropdown AND the scratchpad divider.
    const displayFiles = useMemo(() => {
        let files = effectivePlanPath
            ? createdFiles.filter(f => f.filePath !== effectivePlanPath)
            : createdFiles;
        if (scratchpadEnabled && scratchpad.knownFiles.length > 0) {
            const tabPaths = new Set(scratchpad.knownFiles.map(p => p.toLowerCase()));
            files = files.filter(f => !tabPaths.has(f.filePath.toLowerCase()));
        }
        return files;
    }, [createdFiles, effectivePlanPath, scratchpadEnabled, scratchpad.knownFiles]);

    // Persist detected plan path to process metadata (fire at most once per load)
    const planPatchedRef = useRef(false);
    useEffect(() => {
        if (planPatchedRef.current) return;
        if (!detectedPlanFile || planPath || task?.metadata?.planFilePath || !processId) return;
        planPatchedRef.current = true;
        client.processes.patchMetadata(processId, { set: { planFilePath: detectedPlanFile } })
            .then((data: any) => {
                if (data?.process) setTask((prev: any) => prev ? { ...prev, metadata: data.process.metadata } : prev);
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
        client.processes.patchMetadata(processId, {
            set: { planCanvasId: detectedPlanCanvas.canvasId, planFilePath: detectedPlanCanvas.title },
        })
            .then((data: any) => {
                if (data?.process) setTask((prev: any) => prev ? { ...prev, metadata: data.process.metadata } : prev);
            })
            .catch(() => { /* best-effort persist */ });
    }, [detectedPlanCanvas, detectedPlanFile, planPath, task?.metadata?.planCanvasId, processId]); // eslint-disable-line react-hooks/exhaustive-deps

    // Persist detected goal file path to process metadata (fire at most once per load)
    const goalPatchedRef = useRef(false);
    useEffect(() => {
        if (goalPatchedRef.current) return;
        if (!detectedGoalFile || task?.metadata?.goalFilePath || !processId) return;
        goalPatchedRef.current = true;
        client.processes.patchMetadata(processId, { set: { goalFilePath: detectedGoalFile } })
            .then((data: any) => {
                if (data?.process) setTask((prev: any) => prev ? { ...prev, metadata: data.process.metadata } : prev);
            })
            .catch(() => { /* best-effort persist */ });
    }, [detectedGoalFile, task?.metadata?.goalFilePath, processId]); // eslint-disable-line react-hooks/exhaustive-deps

    // Fetch note edit snapshots for note-chat processes (needed for NoteEditCard)
    useEffect(() => {
        if (!processId || !isTerminal) return;
        // Only fetch for note-chat processes
        if (task?.metadata?.notePath === undefined) return;
        client.notes.listNoteEdits(processId)
            .then((edits: any) => {
                if (Array.isArray(edits) && edits.length > 0) setNoteEdits(edits);
            })
            .catch(() => { /* best-effort */ });
    }, [processId, isTerminal, task?.metadata?.notePath]);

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
        setInvalidScratchpadPaths(new Set());
        setCompacting(false);
        setLocalCompactInstructions(undefined);
    }, [taskId]);

    // Reset agent navigation when switching chats, but honor a deep-linked nav
    // on first mount (the useState initializer already read it from the hash).
    const viewResetMountRef = useRef(true);
    useEffect(() => {
        if (viewResetMountRef.current) {
            viewResetMountRef.current = false;
            return;
        }
        setNav(hashViewSync ? readAgentNavFromHash(window.location.hash) : { kind: 'thread' });
    }, [taskId]); // eslint-disable-line react-hooks/exhaustive-deps

    // Mirror the active agent navigation into the chat hash so it can be
    // shared/bookmarked. replaceState avoids history spam and doesn't refire
    // the router's hashchange handler.
    useEffect(() => {
        if (!hashViewSync || !window.location.hash) return;
        const next = applyAgentNavToHash(window.location.hash, nav);
        if (next !== window.location.hash) {
            window.history.replaceState(null, '', next);
        }
    }, [nav, hashViewSync]);

    // A stale `?agent=<id>` (or a sub-agent that vanished after a refresh)
    // resolves to no node — clear it so the user lands on the thread rather
    // than an empty detail pane.
    useEffect(() => {
        if (nav.kind === 'agent' && !selectedAgentNode) {
            setNav({ kind: 'thread' });
        }
    }, [nav, selectedAgentNode]);

    // ── Resolve existing implementation runs from task metadata ─────────
    const rawImplementations: ImplementationRecord[] = useMemo(() => {
        const impls = task?.metadata?.implementations;
        return Array.isArray(impls) ? impls : [];
    }, [task?.metadata?.implementations]);

    useEffect(() => {
        if (!processId) return;
        const gatedRuns = rawImplementations.filter(run =>
            run.prGateChainId && run.prState !== 'merged',
        );
        if (gatedRuns.length === 0) return;

        let cancelled = false;
        let syncing = false;
        const syncPrRecords = async () => {
            if (syncing) return;
            syncing = true;
            try {
                const annotations = await Promise.all(gatedRuns.map(async (run) => {
                    const runClient = run.isRemoteTarget
                        ? getCocClientForWorkspace(run.targetWorkspaceId)
                        : client;
                    try {
                        const data = await runClient.processes.get(run.processId, { exclude: 'conversation' });
                        return parseImplementationPrAnnotation(data?.process?.metadata?.implementationPr);
                    } catch (error) {
                        console.warn(`Failed to read implementation PR state for ${run.processId}:`, error);
                        return undefined;
                    }
                }));
                if (cancelled) return;

                const byProcessId = Object.fromEntries(gatedRuns.flatMap((run, index) => {
                    const annotation = annotations[index];
                    return annotation ? [[run.processId, annotation]] : [];
                }));
                if (Object.keys(byProcessId).length === 0) return;

                const source = await client.processes.get(processId, { exclude: 'conversation' });
                const current = Array.isArray(source?.process?.metadata?.implementations)
                    ? source.process.metadata.implementations as ImplementationRecord[]
                    : rawImplementations;
                const updated = mergeImplementationPrAnnotations(current, byProcessId);
                if (updated === current || cancelled) return;

                const response = await client.processes.patchMetadata(processId, {
                    set: { implementations: updated },
                });
                if (!cancelled) {
                    setTask((prev: any) => prev ? {
                        ...prev,
                        metadata: response?.process?.metadata ?? {
                            ...prev.metadata,
                            implementations: updated,
                        },
                    } : prev);
                }
            } catch (error) {
                console.warn('Failed to synchronize implementation PR record:', error);
            } finally {
                syncing = false;
            }
        };

        void syncPrRecords();
        const timer = setInterval(() => { void syncPrRecords(); }, 60_000);
        return () => {
            cancelled = true;
            clearInterval(timer);
        };
    }, [client, processId, rawImplementations]);

    // Resolve live status for each recorded implementation from the queue context
    const existingRuns: ExistingRun[] = useMemo(() => {
        if (rawImplementations.length === 0) return [];
        const allTasks = scopedOwner ? [] : [...queueState.queued, ...queueState.running, ...queueState.history];
        return rawImplementations.map((rec) => {
            const bareId = rec.processId.startsWith('queue_') ? rec.processId.slice(6) : rec.processId;
            const found = allTasks.find((t: any) => t.id === bareId || t.id === rec.processId);
            let liveStatus: RunLiveStatus = 'unknown';
            if (found) {
                const s = found.status as string;
                if (s === 'queued' || s === 'running' || s === 'completed' || s === 'failed' || s === 'cancelled') {
                    liveStatus = s;
                }
            }
            return { ...rec, liveStatus };
        });
    }, [rawImplementations, queueState.queued, queueState.running, queueState.history, scopedOwner]);

    // One-time fetch for implementation runs not found in queue state
    const implFetchedRef = useRef(false);
    useEffect(() => {
        if (implFetchedRef.current || rawImplementations.length === 0) return;
        const unknown = existingRuns.filter(r => r.liveStatus === 'unknown');
        if (unknown.length === 0) return;
        implFetchedRef.current = true;
        Promise.all(
            unknown.map(async (run) => {
                // Remote runs live on the target server, so resolve their status via
                // the target-routed client; local runs use the default client (AC-05).
                const runClient = run.isRemoteTarget
                    ? getCocClientForWorkspace(run.targetWorkspaceId)
                    : client;
                try {
                    const data = await runClient.processes.get(run.processId, { exclude: 'conversation' });
                    return { processId: run.processId, status: data?.process?.status as RunLiveStatus ?? 'unknown' };
                } catch {
                    return { processId: run.processId, status: 'unknown' as RunLiveStatus };
                }
            }),
        ).then((results) => {
            const statusMap = Object.fromEntries(results.map(r => [r.processId, r.status]));
            setTask((prev: any) => {
                if (!prev) return prev;
                const impls = Array.isArray(prev.metadata?.implementations) ? prev.metadata.implementations : [];
                const updatedImpls = impls.map((rec: ImplementationRecord) => ({
                    ...rec,
                    _resolvedStatus: statusMap[rec.processId] ?? undefined,
                }));
                return { ...prev, metadata: { ...prev.metadata, implementations: updatedImpls, _implStatusMap: statusMap } };
            });
        });
    }, [rawImplementations, existingRuns]); // eslint-disable-line react-hooks/exhaustive-deps

    // Merge fetched statuses into existingRuns
    const resolvedRuns: ExistingRun[] = useMemo(() => {
        const statusMap = task?.metadata?._implStatusMap as Record<string, RunLiveStatus> | undefined;
        if (!statusMap) return existingRuns;
        return existingRuns.map(run => ({
            ...run,
            liveStatus: run.liveStatus === 'unknown' ? (statusMap[run.processId] ?? 'unknown') : run.liveStatus,
        }));
    }, [existingRuns, task?.metadata?._implStatusMap]);

    // Reset impl-fetch guard when switching tasks
    useEffect(() => { implFetchedRef.current = false; }, [taskId]);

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
        client.processes.patchMetadata(processId, { set: { afterEffortTier: tier }, ...(hadCustom ? { unset: ['afterCustomModelEffort'] } : {}) })
            .then((data: any) => {
                if (data?.process) {
                    setProcessDetails((prev: any) => (prev ? { ...prev, metadata: data.process.metadata } : prev));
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
        client.processes.patchMetadata(processId, custom ? { set: { afterCustomModelEffort: { ...custom } } } : { unset: ['afterCustomModelEffort'] })
            .then((data: any) => {
                if (data?.process) {
                    setProcessDetails((prev: any) => (prev ? { ...prev, metadata: data.process.metadata } : prev));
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
            appDispatch({ type: 'CACHE_CONVERSATION', processId: conversationStateKey, turns: historyRef.current?.cacheTurns(resolved) ?? resolved, ...(pagingEnabled ? { paged: true } : {}) });
        }
    }, [taskId, conversationStateKey, appDispatch, pagingEnabled]);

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

    const refreshConversation = useCallback(async (pid: string, accept?: () => boolean) => {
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
            const refreshedTurns = getConversationTurns(data);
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
            const serverPending = Array.isArray(data?.process?.pendingMessages) ? data.process.pendingMessages : [];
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
    useEffect(() => {
        if ((!scopedOwner && !historyBaseUrl) || !processId) return;
        let active = true;
        let generation = 0;
        let scheduled = false;
        const ownerBaseUrl = scopedOwner?.baseUrl ?? historyBaseUrl;
        const ownerWorkspaceId = scopedOwner?.workspaceId ?? workspaceId;
        const eventName = ownerBaseUrl ? 'coc-remote-ws-message' : 'coc-local-ws-message';
        const handle = (event: Event) => {
            const detail = (event as CustomEvent).detail;
            if (ownerBaseUrl && detail?.baseUrl !== ownerBaseUrl) return;
            const message = ownerBaseUrl ? detail?.message : detail;
            if (message?.type !== 'process-added' && message?.type !== 'process-updated') return;
            if (message.process?.id !== processId || message.process?.workspaceId !== ownerWorkspaceId) return;
            ++generation;
            if (scheduled) return;
            scheduled = true;
            queueMicrotask(() => {
                scheduled = false;
                if (!active) return;
                const request = generation;
                void refreshConversation(processId, () => active && request === generation);
            });
        };
        window.addEventListener(eventName, handle);
        return () => { active = false; window.removeEventListener(eventName, handle); };
    }, [scopedOwner, historyBaseUrl, workspaceId, processId, refreshConversation]);

    // Auto-compact control in the context-usage popover, shared by every chat
    // mode. The owning server persists the setting and runs every check and
    // compaction.
    const handleAutoCompactState = useCallback((autoCompact: ProcessAutoCompactState) => {
        setProcessDetails((prev: any) => prev ? { ...prev, metadata: { ...prev.metadata, autoCompact } } : prev);
    }, []);
    const cancelQueuedAutoCompaction = useCallback(async () => {
        if (!processId) return;
        await client.processes.cancelCompaction(processId, owningWorkspaceId ? { workspace: owningWorkspaceId } : undefined);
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
    const ralphMultiAgentGrillEnabled = isRalphMultiAgentGrillEnabled();

    const { sendFollowUp, compactNow, closeFollowUpStream, onSendComplete } = useSendMessage({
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
        ralphGrillSetup: selectedMode === 'ralph' && ralphMultiAgentGrillEnabled ? ralphGrillSetup : undefined,
        sessionContextAttachmentsEnabled,
        conversationRetrievalAvailable: canRetrieveConversations,
        sentinelTodoOwner,
        // After a successful Ralph promotion the follow-up area's `allowedModes`
        // recomputes (the chat now has a ralph context) and the Ralph pill
        // disappears; reset the selector to a value that still exists so we
        // don't show a "selected pill that no longer exists" UI glitch.
        onPromotedToRalph: () => setSelectedModeFromUser('ask'),
        // `/compact` surfaces its result (or error) as a transient toast; the
        // displayed transcript is never rewritten.
        compactClient: client,
        messageClient: historyOwnerAvailable ? client : undefined,
        compactDisabled: !historyOwnerAvailable || readOnly || isCompacting || compactionQueued || conversationProvider === 'opencode' || conversationProvider === 'freehand',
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
        providerUnsupported: conversationProvider === 'opencode' || conversationProvider === 'freehand',
        processId,
        workspaceId: owningWorkspaceId,
        client,
        metadata: metadataProcess?.metadata,
        usedTokens: sessionCurrentTokens,
        tokenLimit: sessionTokenLimit,
        manualCompact: {
            onCompact: compactNow,
            disabled: !historyOwnerAvailable || readOnly || !processId || inputDisabled || sending || isActiveGeneration || isCompacting || compactionQueued || conversationProvider === 'opencode' || conversationProvider === 'freehand',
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

    const reviewAutopilotUnavailable = selectedMode === 'ask' && (
        !(effectiveAllowedModes ?? ['ask', 'autopilot']).includes('autopilot')
        || !!forEachGeneration || !!mapReduceGeneration || !!getRalphContext(task)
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
        setRalphGrillPlanningProgress,
        setTurnsAndRef,
        refreshConversation,
        onConversationSnapshot: (snapshotTurns, page) => {
            setTurnsAndRef(historyRef.current?.acceptSnapshot(snapshotTurns, page) ?? snapshotTurns);
        },
        onSendComplete,
        onAskUserBatch: (batch) => {
            setRalphGrillPlanningProgress(null);
            setPendingAskUserBatch(batch);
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

    useEffect(() => {
        setRalphGrillPlanningProgress(null);
    }, [taskId]);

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
    const sourceCanvasColumn = (sourceCanvas.isOpen && sourceCanvasFileRef) ? (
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
        client.skills.listAllWorkspace(workspaceId)
            .then((data: any) => {
                if (data?.merged && Array.isArray(data.merged)) {
                    setSkills(data.merged);
                } else if (data?.skills && Array.isArray(data.skills)) {
                    setSkills(data.skills);
                }
            })
            .catch(() => { /* ignore */ });
    }, [client, workspaceId]);

    // Fetch full task data for pending tasks (metadata + payload)
    useEffect(() => {
        if (!taskId || !isPending) { setFullTask(null); return; }
        client.queue.getTask(bareTaskId)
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
        if (!reloading) setError(null);
        setReadError(null);
        setSessionExpired(false);
        setTask(null);
        setFullTask(null);
        setTurnsAndRef([]);
        setProcessDetails(null);
        setSuggestions([]);
        setResumeFeedback(null);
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
            if (draft) {
                setFollowUpInput(draft.text);
                const draftMode = normalizeChatMode(draft.mode);
                if (draftMode) {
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
                    // paint immediately from the cache and revalidate in the
                    // background so re-visits feel instant. Most clicks land on
                    // a session the user has already viewed in this tab.
                    const cached = appState.conversationCache[conversationStateKey];
                    const cacheHit = !pagingEnabled && cached && !cached.paged && (Date.now() - cached.cachedAt < CACHE_TTL_MS);
                    if (cacheHit) {
                        setTurnsAndRef(cached.turns);
                        setLoading(false);
                        // Fire-and-forget background revalidation. Bail out if
                        // the user has navigated away or to another session.
                        getOwnerProcess(pid).then((processData: any) => {
                            if (loadCounterRef.current !== loadId) return;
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
                            const serverPending = Array.isArray(loadedProcess.pendingMessages) ? loadedProcess.pendingMessages : [];
                            setPendingQueue(serverPending.map((m: any) => ({
                                id: m.id,
                                content: m.content,
                                status: 'queued' as const,
                            })));
                        }).catch(() => { /* best-effort revalidation */ });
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
                        const serverPending = Array.isArray(loadedProcess.pendingMessages) ? loadedProcess.pendingMessages : [];
                        setPendingQueue(serverPending.map((m: any) => ({
                            id: m.id,
                            content: m.content,
                            status: 'queued' as const,
                        })));
                        setLoading(false);
                        return;
                    }
                    // Process not found — may be a pending queue task whose process
                    // hasn't been created yet. Fall through to queue fetch using
                    // the derived bare taskId.
                }

                // Queue fetch path — taskId may be bare or a processId that fell through
                const queueData = await client.queue.getTask(bareTaskId);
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
                    // Background-refresh metadata
                    getOwnerProcess(pid)
                        .then((data: any) => {
                            if (loadCounterRef.current !== loadId) {
                                return;
                            }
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
                            const serverPending: any[] = data?.process?.pendingMessages ?? [];
                            setPendingQueue(serverPending.map((m: any) => ({
                                id: m.id,
                                content: m.content,
                                status: 'queued' as const,
                            })));
                        })
                        .catch(() => { /* metadata refresh is best-effort */ });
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
                    const serverPending = Array.isArray(procData?.process?.pendingMessages) ? procData.process.pendingMessages : [];
                    setPendingQueue(serverPending.map((m: any) => ({
                        id: m.id,
                        content: m.content,
                        status: 'queued' as const,
                    })));
                }
            } catch (err: any) {
                if (loadCounterRef.current !== loadId || err instanceof ObsoleteChatReadError) return;
                setReadError({ scope: readScope, recovery: 'load', message: err?.message ?? 'Failed to load chat' });
            } finally {
                if (loadCounterRef.current === loadId) setLoading(false);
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

    // Sync mode selector with the loaded task's mode. Depends on the task
    // object (not just its id): a freshly enqueued chat's first snapshot may
    // be a synthetic process with no mode yet, so the sync must retry when a
    // later snapshot (real process / queue refresh) delivers the mode.
    // `modeSyncDoneRef` makes the sync one-shot so it never overrides a mode
    // the user picked in the composer.
    useEffect(() => {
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

                const queueData = await client.queue.getTask(bareTaskId);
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
                requestAnimationFrame(() => { el.scrollTop = el.scrollHeight; });
            } else {
                const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
                if (!isScrolledUp || dist < 100) el.scrollTop = el.scrollHeight;
            }
        }
    }, [turns, loading, isScrolledUp]);

    // Register all .md files from created files into the scratchpad tab list,
    // including the plan file so it appears as a scratchpad tab (AC-01, AC-03).
    useEffect(() => {
        if (!scratchpadEnabled) return;
        const mdPaths = createdFiles
            .map(f => f.filePath)
            .filter(p => p.endsWith('.md'));
        if (mdPaths.length > 0) {
            scratchpad.registerFiles(mdPaths);
        }
    }, [createdFiles, scratchpadEnabled]); // eslint-disable-line react-hooks/exhaustive-deps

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
        await client.queue.cancel(bareTaskId);
        if (!standalone) queueDispatch({ type: 'SELECT_QUEUE_TASK', id: null, repoId: workspaceId });
        onBack?.();
    };

    const handleMoveToTop = async () => {
        await client.queue.moveToTop(bareTaskId);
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

    const handleStop = useCallback(async () => {
        if (!processId) return;
        try {
            await client.processes.cancel(processId);
        } catch { /* best-effort: SSE will reflect the actual state */ }
    }, [client, processId]);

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

    // ── Per-turn actions: pin, archive ──
    const handlePinTurn = useCallback((turnIndex: number, pinned: boolean) => {
        if (!processId) return;
        const previousTurn = turnsRef.current.find(t => t.turnIndex === turnIndex);
        const optimisticPinnedAt = new Date().toISOString();
        setTurnsAndRef(prev => prev.map(t =>
            t.turnIndex === turnIndex
                ? { ...t, pinnedAt: pinned ? optimisticPinnedAt : undefined, archived: pinned ? false : t.archived }
                : t
        ));
        client.processes.pinTurn(processId, turnIndex, pinned).then((result: any) => {
            setTurnsAndRef(prev => prev.map(t =>
                t.turnIndex === turnIndex
                    ? {
                        ...t,
                        pinnedAt: result?.pinnedAt === null
                            ? undefined
                            : (typeof result?.pinnedAt === 'string' ? result.pinnedAt : (pinned ? optimisticPinnedAt : undefined)),
                        archived: typeof result?.archived === 'boolean' ? result.archived : t.archived,
                    }
                    : t
            ));
            historyRef.current?.refreshPins();
        }).catch(() => {
            setTurnsAndRef(prev => prev.map(t =>
                t.turnIndex === turnIndex
                    ? { ...t, pinnedAt: previousTurn?.pinnedAt, archived: previousTurn?.archived }
                    : t
            ));
        });
    }, [client, processId, setTurnsAndRef]);

    const handleArchiveTurn = useCallback((turnIndex: number, archived: boolean) => {
        if (!processId) return;
        const previousTurn = turnsRef.current.find(t => t.turnIndex === turnIndex);
        setTurnsAndRef(prev => prev.map(t =>
            t.turnIndex === turnIndex ? { ...t, archived } : t
        ));
        client.processes.archiveTurn(processId, turnIndex, archived).then((result: any) => {
            if (typeof result?.archived !== 'boolean') return;
            setTurnsAndRef(prev => prev.map(t =>
                t.turnIndex === turnIndex ? { ...t, archived: result.archived } : t
            ));
        }).catch(() => {
            setTurnsAndRef(prev => prev.map(t =>
                t.turnIndex === turnIndex ? { ...t, archived: previousTurn?.archived } : t
            ));
        });
    }, [client, processId, setTurnsAndRef]);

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
    // default and would mislabel an opencode chat. Per-turn anchor eligibility
    // is decided in the bubble (which gets the same value via
    // `rewindProvider`); the backend stays the definitive gate and surfaces an
    // error toast for anything it still rejects.
    const rewindUnsupportedProvider = conversationProvider === 'codex';
    const rewindAction = planChatBusy || rewindUnsupportedProvider ? undefined : rewind.requestRewind;
    const followSentinelResponseLink = useSentinelResponseLinks(
        !loading && historyOwnerAvailable && effectiveConversationMode === 'sentinel' && sentinelTodoOwner && chatChangesScopeId !== null
            && !task?.archived && !metadataProcess?.archived
            ? { owner: sentinelTodoOwner, scopeWorkspaceId: chatChangesScopeId, chatId: taskId,
                title: chatTitle ?? null } : null,
        message => addToast(message, 'error'),
        JSON.stringify([historyOwner, historyBaseUrl]),
    );
    const showImplementationBanners = !hidePlanBanners && effectiveConversationMode !== 'sentinel';
    const workflowOwnsProvider = !!getRalphContext(task)
        || !!forEachGeneration
        || !!mapReduceGeneration
        || loadedConversationMode === 'ralph'
        || loadedConversationMode === 'for-each'
        || loadedConversationMode === 'map-reduce'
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
        const wireWorkspaceId = typeof owningWorkspaceId === 'string'
            ? parseRemoteCloneKey(owningWorkspaceId)?.workspaceId ?? owningWorkspaceId : undefined;
        let removed: QueuedMessage | undefined;
        setPendingQueue(prev => {
            removed = prev.find(m => m.id === messageId);
            return prev.filter(m => m.id !== messageId);
        });
        (scopedOwner ? client : getCocClientForWorkspace(routeScope)).processes.deletePendingMessage(
            processId, messageId, wireWorkspaceId ? { workspace: wireWorkspaceId } : undefined,
        ).catch(() => {
            if (removed) {
                setPendingQueue(prev => (prev.some(m => m.id === messageId) ? prev : [...prev, removed!]));
            }
        });
    }, [client, processId, workspaceId, effectiveWorkspaceId, owningWorkspaceId, scopedOwner]);

    const launchInteractiveResume = async () => {
        if (!processId || !resumeSessionId) return;
        setResumeLaunching(true);
        setResumeFeedback(null);
        try {
            const body = await client.processes.resumeCli(processId);
            const launched = body.launched !== false;
            setResumeFeedback({
                type: 'success',
                message: launched ? 'Opened terminal with resume command.' : 'Auto-launch unavailable. Run this command manually.',
                command: !launched && typeof body?.command === 'string' ? body.command : undefined,
            });
        } catch (err) {
            setResumeFeedback({ type: 'error', message: getSpaCocClientErrorMessage(err, 'Failed to launch resume command.') });
        } finally {
            setResumeLaunching(false);
        }
    };

    // Copy a bare, paste-ready resume invocation (no `cd`) to the clipboard. The
    // command string is resolved by the server (`launch: false`) so the provider
    // and any remote/WSL path translation match the session — we never build it
    // in the browser.
    const copyResumeCommand = async () => {
        if (!processId || !resumeSessionId) return;
        setResumeFeedback(null);
        try {
            const body = await client.processes.resumeCli(processId, { launch: false });
            const command = typeof body?.command === 'string' ? body.command : '';
            if (!command) throw new Error('No resume command was returned.');
            await copyToClipboard(command);
            setResumeFeedback({ type: 'success', message: 'Copied resume command.', command });
        } catch (err) {
            setResumeFeedback({ type: 'error', message: getSpaCocClientErrorMessage(err, 'Failed to copy resume command.') });
        }
    };

    const handleFork = useCallback(async () => {
        if (!processId || forking) return;
        setForking(true);
        try {
            const data = await client.processes.fork(processId);
            if (data?.process?.id && workspaceId) {
                location.hash = '#repos/' + encodeURIComponent(workspaceId) + '/activity/' + encodeURIComponent(data.process.id);
            }
        } catch (err: any) {
            console.error('Fork failed:', err);
        } finally {
            setForking(false);
        }
    }, [processId, forking, workspaceId]);

    const openChatProcess = useCallback((targetProcessId: string) => {
        if (!standalone) {
            queueDispatch({ type: 'SELECT_QUEUE_TASK', id: targetProcessId, repoId: workspaceId });
        }
        if (workspaceId) {
            location.hash = '#repos/' + encodeURIComponent(workspaceId) + '/activity/' + encodeURIComponent(targetProcessId);
        }
    }, [standalone, workspaceId, queueDispatch]);

    // Re-run a failed task from its original payload in a new chat, optionally
    // on another provider. Enqueues a fresh copy server-side and navigates to it.
    const handleRetryTask = useCallback(async (provider?: ConcreteChatProvider) => {
        if (retryingTask) return;
        setRetryingTask(true);
        try {
            const res = await client.queue.retry(bareTaskId, provider ? { provider } : undefined);
            const newId = res?.task?.id;
            if (newId) {
                openChatProcess(toQueueProcessId(String(newId)));
            }
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, 'Failed to retry task.'));
        } finally {
            setRetryingTask(false);
        }
    }, [retryingTask, bareTaskId, openChatProcess]);
    const handleRetrySameTask = useCallback(() => { void handleRetryTask(); }, [handleRetryTask]);

    // User follow-ups after the first message; a restart re-sends only the first.
    const laterUserMessageCount = Math.max(0, turns.filter(t => t.role === 'user' && !t.deletedAt).length - 1);
    const restartButton = (
        <RestartWithProviderButton
            currentProvider={conversationProvider}
            error={processDetails?.error ?? null}
            laterMessageCount={laterUserMessageCount}
            baseUrl={owningServerBaseUrl}
            quotaTarget={owningServerBaseUrl ?? workspaceId}
            busy={retryingTask}
            onRestart={(provider) => { void handleRetryTask(provider); }}
        />
    );
    const restartAction = canRetryFailedTask ? restartButton : undefined;

    const restartedAs = metadataProcess?.metadata?.restartedAs as { processId?: string; provider?: string } | undefined;
    const restartedFrom = metadataProcess?.metadata?.restartedFrom as string | undefined;
    const restartLinks = (restartedAs?.processId || restartedFrom) ? (
        <div className="flex flex-wrap gap-3 text-xs" data-testid="restart-links">
            {restartedFrom && (
                <button
                    type="button"
                    className="text-[#0078d4] hover:underline"
                    onClick={() => openChatProcess(restartedFrom)}
                    data-testid="restarted-from-link"
                >
                    ← Restarted from previous chat
                </button>
            )}
            {restartedAs?.processId && (
                <button
                    type="button"
                    className="text-[#0078d4] hover:underline"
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

    const isVerticalScratchpad = scratchpadEnabled && scratchpad.isOpen && scratchpadLayout === 'vertical';
    /** On mobile, when the scratchpad is open, switch to full-screen tab mode. */
    const isMobileScratchpad = isMobile && scratchpadEnabled && scratchpad.isOpen;
    const scratchpadCandidates = useMemo(() => buildScratchpadCandidates({
        linkedNotePath: scratchpad.linkedNotePath,
        knownFiles: scratchpad.knownFiles,
        createdFiles,
        effectivePlanPath,
        invalidPaths: invalidScratchpadPaths,
    }), [scratchpad.linkedNotePath, scratchpad.knownFiles, createdFiles, effectivePlanPath, invalidScratchpadPaths]);

    const showScratchpadButton = scratchpadEnabled
        && !scratchpad.isOpen
        && scratchpadCandidates.length > 0;

    const handleOpenScratchpad = useCallback(() => {
        sourceCanvas.close();
        whisperDiff.close();
        scratchpad.open(scratchpadCandidates[0]);
    }, [sourceCanvas, whisperDiff, scratchpad, scratchpadCandidates]);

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

    const handleScratchpadNotFound = useCallback(() => {
        const missingPath = scratchpad.linkedNotePath;
        if (!missingPath) {
            scratchpad.close();
            return;
        }

        const missingKey = missingPath.toLowerCase();
        const nextPath = scratchpadCandidates.find(path => path.toLowerCase() !== missingKey);
        setInvalidScratchpadPaths(prev => {
            const next = new Set(prev);
            next.add(missingKey);
            return next;
        });
        scratchpad.unregisterFile(missingPath);
        if (nextPath) {
            scratchpad.open(nextPath);
        } else {
            scratchpad.close();
        }
    }, [scratchpad, scratchpadCandidates]);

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

    const planReviewCards = (
        <>
            {forEachGeneration && (
                <ForEachPlanReviewCard
                    workspaceId={workspaceId ?? forEachGeneration.workspaceId}
                    processId={processId}
                    metadataProcess={metadataProcess}
                    forEach={forEachGeneration}
                    turns={turns}
                    provider={sessionProvider}
                    model={sessionModel}
                    reasoningEffort={sessionReasoningEffort}
                    onApprovedRun={onOpenForEachRun}
                />
            )}
            {mapReduceGeneration && (
                <MapReducePlanReviewCard
                    workspaceId={workspaceId ?? mapReduceGeneration.workspaceId}
                    processId={processId}
                    metadataProcess={metadataProcess}
                    mapReduce={mapReduceGeneration}
                    turns={turns}
                    provider={sessionProvider}
                    model={sessionModel}
                    reasoningEffort={sessionReasoningEffort}
                    onApprovedRun={onOpenMapReduceRun}
                />
            )}
        </>
    );

    // One bundle feeding both the built-in header and `onHeaderMetadataChange`,
    // so the visible header and the published metadata can never diverge.
    const toolInventoryTarget = useMemo(() => {
        if (loading || !historyOwnerAvailable || !browserWorkspaceId || !processDetails?.id
            || hydrationScope?.client !== client
            || hydrationScope?.key !== conversationStateKey) return undefined;
        return { client, workspaceId: browserWorkspaceId, processId: processDetails.id as string, refreshKey: toolInventoryRevision };
    }, [loading, historyOwnerAvailable, browserWorkspaceId, processDetails?.id, client, conversationStateKey, hydrationScope, toolInventoryRevision]);
    const isSentinelChat = resolveLoadedTaskMode(task) === 'sentinel' || metadataProcess?.metadata?.mode === 'sentinel';
    // Same exact-owner guard as the tool inventory: edits never resolve a fallback server.
    const additionalInstructionsTarget = useMemo(() => {
        if (!isSentinelChat || !toolInventoryTarget) return undefined;
        const { client: ownerClient, workspaceId: ownerWorkspaceId, processId: ownerProcessId } = toolInventoryTarget;
        return { client: ownerClient, workspaceId: ownerWorkspaceId, processId: ownerProcessId };
    }, [isSentinelChat, toolInventoryTarget?.client, toolInventoryTarget?.workspaceId, toolInventoryTarget?.processId]);
    const headerMetadata: ChatHeaderMetadata = useMemo(() => ({
        metadataProcess,
        toolInventoryTarget,
        additionalInstructionsTarget,
        turnsCount: turns.length,
        isPending,
        resumeSessionId,
        resumeLaunching,
        onLaunchInteractiveResume: () => { void launchInteractiveResume(); },
        onCopyResumeCommand: () => { void copyResumeCommand(); },
        onFork: metadataProcess && task?.status === 'completed' ? handleFork : undefined,
        forking,
        onStartFreshSameContext,
        startingFreshSameContext,
        // Deps deliberately omit launchInteractiveResume / copyResumeCommand:
        // both are plain functions re-created every render, so including them
        // would rebuild the bundle — and re-emit it — on every poll.
    }), [metadataProcess, toolInventoryTarget, additionalInstructionsTarget, turns.length, isPending, resumeSessionId, resumeLaunching, task?.status, handleFork, forking, onStartFreshSameContext, startingFreshSameContext]);

    const onHeaderMetadataChangeRef = useRef(onHeaderMetadataChange);
    onHeaderMetadataChangeRef.current = onHeaderMetadataChange;
    useEffect(() => {
        if (!hideHeader) return;
        onHeaderMetadataChangeRef.current?.(headerMetadata);
        return () => { onHeaderMetadataChangeRef.current?.(null); };
    }, [hideHeader, headerMetadata, taskId]);

    const showMiniMap = !loading && effectiveConversationMode !== 'sentinel' && variant !== 'floating' && !isMobile;

    return (
        <div onClickCapture={followSentinelResponseLink} className="flex-1 flex flex-col min-h-0" data-testid="activity-chat-detail" {...(workspaceId ? { 'data-ws-id': workspaceId } : {})}>
            {chatChangesScopeId !== null && (
                <SentinelTodoOriginBar scopeWorkspaceId={chatChangesScopeId} chatId={taskId} title={chatTitle ?? null} />
            )}
            {!hideHeader && (
                <ChatHeader
                    task={task}
                    metadataProcess={headerMetadata.metadataProcess}
                    toolInventoryTarget={headerMetadata.toolInventoryTarget}
                    additionalInstructionsTarget={headerMetadata.additionalInstructionsTarget}
                    planPath={effectivePlanPath}
                    createdFiles={displayFiles}
                    pinnedFile={pinnedFile}
                    onBack={onBack}
                    variant={variant}
                    isPopOut={isPopOut}
                    loading={loading}
                    turns={turns}
                    resumeLaunching={headerMetadata.resumeLaunching}
                    resumeSessionId={headerMetadata.resumeSessionId}
                    isPending={headerMetadata.isPending}
                    copied={copied}
                    setCopied={setCopied}
                    taskId={taskId}
                    onLaunchInteractiveResume={headerMetadata.onLaunchInteractiveResume}
                    onCopyResumeCommand={headerMetadata.onCopyResumeCommand}
                    onPopOut={handlePopOut}
                    onFloat={handleFloat}
                    title={chatTitle}
                    wsId={workspaceId}
                    turnsContainerRef={turnsContainerRef}
                    isSelecting={selection.isSelecting}
                    onToggleSelecting={selection.toggleSelecting}
                    showScratchpadButton={showScratchpadButton}
                    onOpenScratchpad={handleOpenScratchpad}
                    onToggleExplorer={canOpenExplorer ? handleToggleExplorer : undefined}
                    explorerOpen={explorerOpen}
                    onFork={headerMetadata.onFork}
                    forking={headerMetadata.forking}
                    cronCount={cronsHook.manageableCount}
                    hasActiveCrons={cronsHook.hasActiveCrons}
                    onToggleCronPanel={() => setCronPanelOpen(v => !v)}
                    onRenameTitle={processId ? () => setRenameOpen(true) : undefined}
                    onStartFreshSameContext={headerMetadata.onStartFreshSameContext}
                    startingFreshSameContext={headerMetadata.startingFreshSameContext}
                    isPinned={conversationPin.isPinned}
                    pinPending={conversationPin.pending}
                    onTogglePin={conversationPin.available && !readOnly ? conversationPin.togglePin : undefined}
                    onShowPad={chatPadEnabled && processId ? chatPadView.reveal : undefined}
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
            {cronPanelOpen && isCronEnabled() && (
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
            <div ref={scratchpadContainerRef}className={`relative flex-1 min-h-0 flex ${isVerticalScratchpad ? 'flex-row' : 'flex-col'} overflow-x-hidden min-w-0`}>
                {/* Chat column: in vertical split, also contains the follow-up input */}
                <div
                    className={`relative flex flex-col min-w-0 overflow-hidden ${isVerticalScratchpad ? 'min-h-0' : ''}${isMobileScratchpad && scratchpad.activeMobileTab !== 'chat' ? ' hidden' : ''}`}
                    style={scratchpadEnabled && scratchpad.isOpen && !isMobileScratchpad
                        ? { flex: `0 0 ${scratchpad.topHeightPct}%`, ...(isVerticalScratchpad ? { minWidth: 0 } : { minHeight: 0 }) }
                        : { flex: '1 1 auto', minHeight: 0 }
                    }
                >
                    {/* Inner row: ConversationArea + MiniMap, or the Agents canvas */}
                    <div className="relative flex flex-1 min-h-0 overflow-hidden min-w-0">
                    {showAgentDetail ? (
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
                        pendingAskUserBatch={pendingAskUserBatch}
                        ralphGrillPlanningProgress={ralphGrillPlanningProgress}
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
                        onPinTurn={handlePinTurn}
                        onArchiveTurn={handleArchiveTurn}
                        onRewindTurn={rewindAction}
                        onEditTurn={edit.startEdit}
                        editTurnDisabledReason={editTurnDisabledReason}
                        renderInlineTurnEditor={renderInlineTurnEditor}
                        noteEdits={noteEdits}
                        processId={processId ?? bareTaskId}
                        openNotePath={openNotePath}
                        processType={fullTask?.type ?? task?.type}
                        onCancelPendingMessage={handleCancelPendingMessage}
                        inputRef={richTextRef}
                        onSendInterruptedTurnFollowUp={sendInterruptedTurnFollowUp}
                        mcpOAuth={mcpOAuth}
                        processError={processDetails?.error ?? null}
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
                        postConversationContent={<>{restartLinks}{planReviewCards}</>}
                        restartAction={restartAction}
                        isCompacting={isCompacting}
                        compactionQueued={compactionQueued}
                        compactionError={persistedCompaction?.state === 'failed' ? persistedCompaction.error : undefined}
                        onCancelCompaction={() => {
                            if (!processId) return;
                            void client.processes.cancelCompaction(processId,
                                workspaceId ? { workspace: workspaceId } : undefined)
                                .then(() => refreshConversation(processId))
                                .catch(error => addToast(getSpaCocClientErrorMessage(error, 'Failed to cancel compaction.'), 'error'));
                        }}
                        compactInstructions={compactInstructions}
                        searchHighlightQuery={searchHighlightQuery}
                    />
                    {chatPadEnabled && processId && !loading && (
                        <ChatPadCard
                            pad={chatPad.pad}
                            aiChangedRowIds={chatPad.aiChangedRowIds}
                            aiWriteSeq={chatPad.aiWriteSeq}
                            onSave={chatPad.save}
                            mode={chatPadView.mode}
                            onModeChange={chatPadView.setMode}
                            revealed={chatPadView.revealed}
                            rightInset={showMiniMap ? CONVERSATION_MINIMAP_WIDTH : 0}
                            mobile={isMobile}
                        />
                    )}
                    {/* Omit the component itself so Sentinel has no rail or minimap effects. */}
                    {showMiniMap && (
                        <ConversationMiniMap
                            turns={turns}
                            scrollContainerRef={conversationContainerRef}
                            turnsContainerRef={turnsContainerRef}
                            isStreaming={task?.status === 'running'}
                            pagingEnabled={pagingEnabled === true}
                            hasMore={historyPaging.history?.hasMore}
                            onNavigateToTurn={pagingEnabled ? historyPaging.navigateToTurn : undefined}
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
                    {isVerticalScratchpad && !isPending && noSessionForFollowUp && !readOnly && effectiveNav.kind !== 'agent' && (
                        noSessionNotice
                    )}
                    {isVerticalScratchpad && !isPending && !noSessionForFollowUp && !readOnly && effectiveNav.kind !== 'agent' && (
                        <FollowUpInputArea
                            browserOwner={browserWorkspaceId && browserRoutingRef ? { workspaceId: browserWorkspaceId, routingRef: browserRoutingRef } : undefined}
                            browserModeActive={metadataProcess?.metadata?.browserMode === true}
                            onBrowserModeChange={handleBrowserModeChange}
                            getAttachedContext={attachedContext.getItems}
                            sentinelTodoOwner={sentinelTodoOwner}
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
                            disabledPlaceholder={nonRetryableFollowUpError ? 'Cannot continue this stopped chat.' : undefined}
                            resumeFeedback={resumeFeedback}
                            onDismissResumeFeedback={() => setResumeFeedback(null)}
                            suggestions={suggestions}
                            sentinelNextStepsEnabled={sentinelNextStepsEnabled}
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
                            prComposerChips={
                                <ChatComposerPrChips
                                    mode={effectiveConversationMode}
                                    turns={turns}
                                    workspaceId={effectiveWorkspaceId}
                                    remoteUrl={workspaceRemoteUrl}
                                    taskId={bareTaskId}
                                    processId={processId ?? taskId}
                                />
                            }
                            workspaceId={workspaceId}
                            currentProcessId={processId ?? taskId}
                            sessionContextAttachmentsEnabled={sessionContextAttachmentsEnabled}
                            canRetrieveConversations={canRetrieveConversations}
                            task={task}
                            slashCommands={slashCommands}
                            modelCommand={modelCommand}
                            sessionModel={composerSessionModel}
                            hideModeSelector={hideModeSelector}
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
                            ralphMultiAgentGrillEnabled={ralphMultiAgentGrillEnabled}
                            ralphGrillSetup={ralphGrillSetup}
                            onRalphGrillSetupChange={setRalphGrillSetup}
                            ralphGrillDefaultProvider={sessionProvider}
                            ralphGrillDefaultModel={chatEffectiveModelId}
                            ralphGrillDefaultReasoningEffort={effectiveFollowUpEffort}
                            ralphGrillDefaultEffortTier={selectedFollowUpEffortTier}
                            ralphGrillEffortLevelsEnabled={isEffortLevelsEnabled()}
                            ralphGrillComposerUsesEffortTierMode={useFollowUpEffortTierMode}
                        />
                    )}
                </div>
                {scratchpadEnabled && scratchpad.isOpen && (
                    <>
                        {/* Desktop only: resize divider / header bar */}
                        {!isMobileScratchpad && (
                        <ScratchpadDivider
                            linkedNotePath={scratchpad.linkedNotePath}
                            expandMode={scratchpad.expandMode}
                            isDragging={scratchpad.isDragging}
                            onMouseDown={scratchpad.handleDividerMouseDown}
                            onOpenFilePicker={() => { /* no-op: files are discovered from conversation */ }}
                            onExpandTop={() => scratchpad.setExpandMode('top')}
                            onExpandBottom={() => scratchpad.setExpandMode('bottom')}
                            onSplitReset={() => scratchpad.setExpandMode('split')}
                            onClose={scratchpad.close}
                            files={scratchpad.knownFiles}
                            onSelectFile={scratchpad.setLinkedNotePath}
                            workspaceRootPath={workspaceRootPath}
                            layout={scratchpadLayout}
                            renderMode={isVerticalScratchpad ? 'drag-handle' : 'header-bar'}
                        />
                        )}
                        <div className={isMobileScratchpad && scratchpad.activeMobileTab !== 'scratchpad' ? 'hidden' : 'contents'}>
                        <ScratchpadPanel
                            notePath={scratchpad.linkedNotePath}
                            workspaceId={workspaceId ?? ''}
                            onClose={scratchpad.close}
                            onNotFound={handleScratchpadNotFound}
                            height="auto"
                            headerBar={isVerticalScratchpad ? {
                                expandMode: scratchpad.expandMode,
                                isDragging: scratchpad.isDragging,
                                onExpandTop: () => scratchpad.setExpandMode('top'),
                                onExpandBottom: () => scratchpad.setExpandMode('bottom'),
                                onSplitReset: () => scratchpad.setExpandMode('split'),
                                files: scratchpad.knownFiles,
                                onSelectFile: scratchpad.setLinkedNotePath,
                                workspaceRootPath,
                            } : isMobileScratchpad ? {
                                expandMode: scratchpad.expandMode,
                                isDragging: scratchpad.isDragging,
                                onExpandTop: () => scratchpad.setExpandMode('top'),
                                onExpandBottom: () => scratchpad.setExpandMode('bottom'),
                                onSplitReset: () => scratchpad.setExpandMode('split'),
                                files: scratchpad.knownFiles,
                                onSelectFile: scratchpad.setLinkedNotePath,
                                workspaceRootPath,
                                hideModeControls: true,
                            } : undefined}
                        />
                        </div>
                    </>
                )}
            </div>
            {/* Mobile tab bar — shown when isMobileScratchpad, positioned below follow-up input */}
            {!isVerticalScratchpad && !isPending && noSessionForFollowUp && !readOnly && effectiveNav.kind !== 'agent' && (!isMobileScratchpad || scratchpad.activeMobileTab === 'chat') && (
                noSessionNotice
            )}
            {!isVerticalScratchpad && !isPending && !noSessionForFollowUp && !readOnly && effectiveNav.kind !== 'agent' && (!isMobileScratchpad || scratchpad.activeMobileTab === 'chat') && (
                <FollowUpInputArea
                    browserOwner={browserWorkspaceId && browserRoutingRef ? { workspaceId: browserWorkspaceId, routingRef: browserRoutingRef } : undefined}
                    browserModeActive={metadataProcess?.metadata?.browserMode === true}
                    onBrowserModeChange={handleBrowserModeChange}
                    getAttachedContext={attachedContext.getItems}
                    sentinelTodoOwner={sentinelTodoOwner}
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
                    disabledPlaceholder={nonRetryableFollowUpError ? 'Cannot continue this stopped chat.' : undefined}
                    resumeFeedback={resumeFeedback}
                    onDismissResumeFeedback={() => setResumeFeedback(null)}
                    suggestions={suggestions}
                    sentinelNextStepsEnabled={sentinelNextStepsEnabled}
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
                    prComposerChips={
                        <ChatComposerPrChips
                            mode={effectiveConversationMode}
                            turns={turns}
                            workspaceId={effectiveWorkspaceId}
                            remoteUrl={workspaceRemoteUrl}
                            taskId={bareTaskId}
                            processId={processId ?? taskId}
                        />
                    }
                    workspaceId={workspaceId}
                    currentProcessId={processId ?? taskId}
                    sessionContextAttachmentsEnabled={sessionContextAttachmentsEnabled}
                    canRetrieveConversations={canRetrieveConversations}
                    task={task}
                    slashCommands={slashCommands}
                    modelCommand={modelCommand}
                    sessionModel={composerSessionModel}
                    hideModeSelector={hideModeSelector}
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
                    ralphMultiAgentGrillEnabled={ralphMultiAgentGrillEnabled}
                    ralphGrillSetup={ralphGrillSetup}
                    onRalphGrillSetupChange={setRalphGrillSetup}
                    ralphGrillDefaultProvider={sessionProvider}
                    ralphGrillDefaultModel={chatEffectiveModelId}
                    ralphGrillDefaultReasoningEffort={effectiveFollowUpEffort}
                    ralphGrillDefaultEffortTier={selectedFollowUpEffortTier}
                    ralphGrillEffortLevelsEnabled={isEffortLevelsEnabled()}
                    ralphGrillComposerUsesEffortTierMode={useFollowUpEffortTierMode}
                />
            )}
            {isMobileScratchpad && (
                <MobileScratchpadTabBar
                    activeTab={scratchpad.activeMobileTab}
                    onTabChange={scratchpad.setActiveMobileTab}
                    onClose={scratchpad.close}
                />
            )}
            </ChatCommitOpenerContext.Provider>
            </WhisperSkillDetailDialogProvider>
            </div>{/* /left stack */}
            {sourceCanvasColumn}
            {whisperDiffColumn}
            </div>{/* /canvas split row */}
            <RenameDialog
                open={renameOpen}
                currentTitle={(task?.customTitle as string | undefined) || ''}
                onCancel={() => setRenameOpen(false)}
                onConfirm={async (newTitle) => {
                    setRenameOpen(false);
                    if (!processId) return;
                    try {
                        await client.processes.update(processId, { customTitle: newTitle });
                    } catch { /* WS will sync eventually */ }
                }}
            />
            <RewindConfirmDialog
                open={rewind.targetIndex !== null}
                pending={rewind.pending}
                onConfirm={rewind.confirm}
                onCancel={rewind.cancel}
            />
            <ToastContainer toasts={toasts} removeToast={removeToast} />
        </div>
    );
}
