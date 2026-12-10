import { useEffect, useRef, useState, type RefObject } from 'react';
import { Button, SuggestionChips, QueueFollowUpButton } from '../../ui';
import { AttachmentPreviews } from '../../ui/AttachmentPreviews';
import { PastePreview } from '../../ui/PastePreview';
import { useUnifiedPanelHostForChat } from '../repo-detail/unified-right-panel/unifiedPanelHost';
import { openUnifiedPasteTab } from '../repo-detail/unified-right-panel/unifiedPanelOpen';
import { AttachedContextPreviews } from '../../ui/AttachedContextPreviews';
import { cn } from '../../ui/cn';
import { SentinelTargetInput } from './SentinelTargetInput';
import type { RichTextInputHandle } from '../../shared/RichTextInput';
import { SlashCommandMenu } from './SlashCommandMenu';
import { ModelCommandMenu } from './ModelCommandMenu';
import { RepoMentionMenu, repoMentionText } from './RepoMentionMenu';
import { useRepoMentions } from './hooks/useRepoMentions';
import { useRepoMentionEntries } from './hooks/useRepoMentionEntries';
import { FileMentionMenu } from './FileMentionMenu';
import { useFileMentions } from './hooks/useFileMentions';
import { useFileMentionRepos } from './hooks/useFileMentionRepos';
import type { FileMentionResult } from './hooks/useFileMentionSearch';
import { isRepoGroupWorkspaceId } from '../../repos/virtualWorkspaceIds';
import { useRepoGroupMembers } from '../../repos/useRepoGroupMembers';
import { useResolveCloneBaseUrl } from '../../repos/cloneRouting';
import { AgentSelectorChip } from './AgentSelectorChip';
import { ModePillSelector, getVisibleModePillOptions } from './ModePillSelector';
import type { ModePillOption } from './ModePillSelector';
import { EffortPillSelector } from './EffortPillSelector';
import type { EffortLevel, EffortPillOption } from './EffortPillSelector';
import { EffortTierSelector } from './EffortTierSelector';
import type { CustomModelEffort } from './EffortTierSelector';
import { ChatStyleSelector } from './ChatStyleSelector';
import type { ChatStyle } from '@plusplusoneplusplus/coc-client';
import type { EffortTierKey, LocalEffortTiersMap } from '../../hooks/useProviderEffortTiers';
import { ComposerMetaStrip } from './ComposerMetaStrip';
import { BrowserModePill } from './BrowserModePill';
import { useBrowserDemoCapturingChat } from '../../shared/file-path/browser-demo';
import { BrowserAnnotationChips } from '../../shared/file-path/BrowserAnnotationChips';
import { useBrowserToolEnabled } from './hooks/useBrowserMode';
import { useCocClient } from '../../repos/cloneRouting';
import type { ContextAutoCompact } from '../../ui/ContextUsagePopover';
import { useContainerWidth } from './hooks/useContainerWidth';
import { useModifierKey } from '../../hooks/ui/useModifierKey';
import { usePromptAutocomplete } from '../../hooks/usePromptAutocomplete';
import { usePromptAutocompleteEnabled } from '../../hooks/usePromptAutocompleteEnabled';
import { mergeGhostSources, useWordHint } from '../../hooks/useWordHint';
import { useComposerWordHintEnabled } from '../../hooks/feature-flags/useComposerWordHintEnabled';
import { useWarmClientStatus } from './hooks/useWarmClientStatus';
import { useTypingPrewarmClient } from './hooks/useTypingPrewarmClient';
import { WarmIndicatorDot } from './WarmIndicatorDot';
import { useChatPromptHistory } from '../../hooks/useChatPromptHistory';
import { MODE_BORDER_COLORS, MODE_ICONS, MODE_TOOLTIPS, cycleMode } from '../../repos/modeConfig';
import type { ChatMode } from '../../repos/modeConfig';
import type { SkillItem } from './SlashCommandMenu';
import type { ModelInfo } from '../../hooks/useModels';
import type { DeliveryMode } from '@plusplusoneplusplus/coc-agent-sdk';
import {
    cycleConfiguredEffortTier,
    cycleReasoningEffort,
    getComposerArrowCycleDirection,
    isEffortCycleShortcut,
} from '../../utils/composerKeyboardShortcuts';
import type { AttachedContextItem } from './hooks/useAttachedContext';
import type { ChatAttachment } from '../../types/attachments';
import { getPrewarmDebounceMs, isForEachEnabled, isRalphEnabled } from '../../utils/config';
import { SENTINEL_TODO_CONTEXT_DRAG_KIND, type SessionContextAttachmentDragPayload } from './sessionContextDrag';
import { resolveSentinelTodoContext, sentinelTodoContextScopeError } from './sentinelTodoContext';
import { hasSentinelRefrainDrag, readSentinelRefrainDrag, resolveSentinelRefrainInstructions } from './sentinelRefrainDrop';
import { useCommitContextOwner } from './gitCommitContext';
import { sentinelTodoOwnerKey, type SentinelTodoOwner } from '../repo-detail/unified-right-panel/sentinelTodoPanelModel';
import {
    buildFilePathInsertion,
    dataTransferHasAnyData,
    dataTransferHasFilePath,
    dataTransferHasOsFileDrag,
    dataTransferHasSessionContext,
    readFilePathDragPayload,
    readOsFileDropPaths,
    readSessionContextDropPayload,
    useConversationRetrievalCapability,
    validateSessionContextDrop,
} from './sessionContextDrop';
import { isContextComposerVisible, subscribeActiveChatAttach } from './activeChatAttach';
import { findComposerEditable, textOffsetFromPoint } from './filePathDropCaret';
import type { RalphGrillSetup } from '@plusplusoneplusplus/coc-client';
import { RalphGrillSetupPanel } from './RalphGrillSetupPanel';
import type { ConcreteChatProvider } from '../../utils/providerSelection';
import type { AgentSelectorProvider } from '../../utils/providerSelection';
import { ProviderSwitchConfirmDialog } from './conversation/ProviderSwitchConfirmDialog';
import { recordProviderSwitchUiTelemetry } from './providerSwitchTelemetry';
import { VoiceDictationButton } from './voice/VoiceDictationButton';
import { appendDictation } from './voice/wav-encoder';

export interface FollowUpInputAreaProps {
    browserOwner?: { workspaceId: string; routingRef: string };
    browserModeActive?: boolean;
    onBrowserModeChange?: (active: boolean) => void;
    richTextRef: React.RefObject<RichTextInputHandle>;
    inputDisabled: boolean;
    sending: boolean;
    isActiveGeneration: boolean;
    isCancelling: boolean;
    error: string | null;
    /** Inline error that should not expose the retry affordance. */
    nonRetryableError?: string | null;
    /**
     * Re-run the whole task from its original payload. When provided alongside a
     * `nonRetryableError`, a "Retry task" button is shown inside the error block
     * so an un-continuable failed chat still has a one-click recovery path.
     */
    onRetryTask?: () => void;
    /** Disables the "Retry task" button while a retry is in flight. */
    retryingTask?: boolean;
    /** Placeholder to show while disabled for a known non-expiry reason. */
    disabledPlaceholder?: string;
    resumeFeedback: { type: 'success' | 'error'; message: string; command?: string } | null;
    /** Called when the user clicks the dismiss (✕) button on the resume feedback banner. */
    onDismissResumeFeedback?: () => void;
    suggestions: string[];
    sentinelNextStepsEnabled?: boolean;
    followUpInput: string;
    setFollowUpInput: (v: string) => void;
    selectedMode: ChatMode;
    setSelectedMode: (mode: ChatMode) => void;
    onSend: (overrideContent?: string, deliveryMode?: DeliveryMode) => Promise<void>;
    /** Recovery for the displayed error; omit unless that operation can be retried. */
    onRetry?: () => void;
    retryLabel?: string;
    retrying?: boolean;
    onStop?: () => void;
    skills: SkillItem[];
    attachments: ChatAttachment[];
    onAttachmentPaste: (e: React.ClipboardEvent) => void;
    onAttachmentRemove: (id: string) => void;
    onAttachmentFiles: (files: FileList) => void;
    attachmentError: string | null;
    pastePreview: {
        /** Full raw text; preview lines are truncated and cannot open a snapshot. */
        pastedContent?: string | null;
        charCount: number;
        previewLines: string[];
        onTextPaste: (e: React.ClipboardEvent) => void;
        clearPaste: () => void;
    } | null;
    attachedContext?: AttachedContextItem[];
    getAttachedContext?: () => AttachedContextItem[];
    onRemoveAttachedContext?: (id: string) => void;
    onAttachSessionContext?: (payload: SessionContextAttachmentDragPayload) => void;
    /**
     * PR context chips docked inside the composer card, above the textarea
     * (design 01·B). Rendered only in the stacked layout. Pass a connected
     * `<ChatComposerPrChips />`; it self-hides when no PR is associated.
     */
    prComposerChips?: React.ReactNode;
    workspaceId?: string;
    /** Concrete panel owner for editor attachments; payload validation uses workspaceId. */
    attachmentDestinationId?: string;
    currentProcessId?: string | null;
    sentinelTodoOwner?: SentinelTodoOwner | null;
    /** Defaults on; pass false for composers that cannot attach session context. */
    sessionContextAttachmentsEnabled?: boolean;
    canRetrieveConversations?: boolean | null;
    task: any;
    slashCommands: {
        handleInputChange: (val: string, cursor: number) => void;
        handleKeyDown: (e: React.KeyboardEvent) => boolean;
        selectSkill: (
            name: string,
            input: string,
            setInput: (v: string) => void,
            ref?: React.RefObject<RichTextInputHandle>,
        ) => void;
        dismissMenu: () => void;
        menuVisible: boolean;
        menuFilter: string;
        filteredSkills: SkillItem[];
        highlightIndex: number;
        activeCommandHint?: string | null;
    };
    /** Model command state for the /model meta-command */
    modelCommand?: {
        modelMenuVisible: boolean;
        modelFilter: string;
        filteredModels: ModelInfo[];
        modelHighlightIndex: number;
        modelOverride: string | null;
        setModelOverride: (model: string | null) => void;
        handleModelSelect: (modelId: string) => void;
        showModelMenu: (filter?: string) => void;
        dismissModelMenu: () => void;
        handleModelKeyDown: (e: React.KeyboardEvent<HTMLElement>) => boolean;
        setModelFilter: (filter: string) => void;
    };
    /** Current session model ID (for showing checkmark in model picker) */
    sessionModel?: string;
    /** When true, the ask/autopilot mode selector is hidden */
    hideModeSelector?: boolean;
    /** When set, restricts mode selector to only these modes */
    allowedModes?: ChatMode[];
    /** Working directory the chat operates in. Drives the cwd chip in the toolbar's meta strip. */
    workingDirectory?: string;
    /**
     * Absolute root of the workspace this chat belongs to. Used to shorten an
     * OS file drop to a repo-relative path; falls back to `workingDirectory`.
     */
    workspaceRoot?: string;
    /** Total context window size in tokens. Drives the ctx fuel gauge. */
    sessionTokenLimit?: number;
    /** Tokens currently occupying the context. Drives the ctx fuel gauge fill + percent. */
    sessionCurrentTokens?: number;
    /** System-prompt token count (Copilot SDK only). */
    sessionSystemTokens?: number;
    /** Tool-definition token count (Copilot SDK only). */
    sessionToolTokens?: number;
    /** Conversation-history token count (Copilot SDK only). */
    sessionConversationTokens?: number;
    /** Chat auto-compact state and popover section for the context gauge. */
    contextAutoCompact?: ContextAutoCompact;
    /** Provider of the active native session; pending composer selection is kept separate. */
    activeProvider?: 'copilot' | 'codex' | 'claude' | 'opencode' | 'freehand';
    /** Confirmed composer provider. It may differ from activeProvider until Send. */
    selectedProvider?: ConcreteChatProvider;
    /** Concrete providers reported by the server that owns this conversation. */
    providerOptions?: readonly AgentSelectorProvider[];
    providerOptionsLoading?: boolean;
    /** Called only after the cross-provider loss warning is confirmed. */
    onProviderChange?: (provider: ConcreteChatProvider) => void;
    /** When set, the provider menu is unavailable and this reason is announced. */
    providerSwitchDisabledReason?: string;
    /**
     * Current per-turn reasoning-effort override (`'low' | 'medium' | 'high' | 'xhigh'`).
     * `null` means no override — the executor falls back to the persisted
     * per-model effort, then the SDK default. When omitted, the effort pill
     * is rendered as an unselected control. Wired via `onEffortChange`.
     */
    effortOverride?: EffortLevel | null;
    /** Called when the user picks (or clears) a reasoning-effort level. */
    onEffortChange?: (value: EffortLevel | null) => void;
    /** When true, the reasoning-effort pill is visible but not selectable. */
    effortDisabled?: boolean;
    /**
     * Model-specific effort options. Pass `buildEffortOptionsForModel(model.supportedReasoningEfforts)`
     * to show only the efforts supported by the active session model.
     * Defaults to all four options when omitted.
     */
    effortOptions?: readonly EffortPillOption[];
    /**
     * When true, the Effort Tier selector replaces the model picker and effort
     * pill. Requires `effortTierMap`, `selectedEffortTier`, and
     * `onEffortTierChange` to be set.
     */
    useEffortTierMode?: boolean;
    /** Tier map for the active provider. Used when `useEffortTierMode` is true. */
    effortTierMap?: LocalEffortTiersMap;
    /** Currently selected effort tier. Used when `useEffortTierMode` is true. */
    selectedEffortTier?: EffortTierKey;
    /** Called when the user picks a tier. Used when `useEffortTierMode` is true. */
    onEffortTierChange?: (tier: EffortTierKey) => void;
    /** Exact model + effort used instead of a tier for this conversation. */
    customModelEffort?: CustomModelEffort | null;
    /** Enables the selector's "Custom model & effort…" panel. */
    onCustomModelEffortChange?: (custom: CustomModelEffort | null) => void;
    /** The composer provider's model catalog for the custom panel. */
    customModels?: readonly ModelInfo[];
    /**
     * Response style for this conversation. Rendered as a Style chip beside
     * Effort only when both this and `onChatStyleChange` are set — the owner
     * (ChatDetail) resolves the feature flag against the server that owns the
     * process, so this component stays flag-agnostic.
     */
    chatStyle?: ChatStyle;
    /** Called when the user picks a style. Required for the Style chip to render. */
    onChatStyleChange?: (style: ChatStyle) => void;
    /** Enables the gated Ralph multi-agent grill setup UI for promotion. */
    ralphMultiAgentGrillEnabled?: boolean;
    /** Current multi-agent grill setup state for promotion. */
    ralphGrillSetup?: RalphGrillSetup;
    /** Called when the user edits the promotion grill setup. */
    onRalphGrillSetupChange?: (setup: RalphGrillSetup) => void;
    /** Provider inherited by agent rows before the user customizes a row. */
    ralphGrillDefaultProvider?: ConcreteChatProvider;
    /** Model inherited by agent rows before the user customizes a row. */
    ralphGrillDefaultModel?: string;
    /** Reasoning effort inherited by agent rows when effort levels are disabled. */
    ralphGrillDefaultReasoningEffort?: string | null;
    /** Effort tier inherited by agent rows before the user customizes a row. */
    ralphGrillDefaultEffortTier?: EffortTierKey;
    /** Whether effort levels are enabled globally for the grill setup panel. */
    ralphGrillEffortLevelsEnabled?: boolean;
    /** Whether the composer currently resolves model/effort through effort tiers. */
    ralphGrillComposerUsesEffortTierMode?: boolean;
}

export function FollowUpInputArea({
    richTextRef,
    inputDisabled,
    sending,
    isActiveGeneration,
    isCancelling,
    error,
    nonRetryableError = null,
    onRetryTask,
    retryingTask = false,
    disabledPlaceholder,
    resumeFeedback,
    onDismissResumeFeedback,
    suggestions,
    sentinelNextStepsEnabled = false,
    followUpInput,
    setFollowUpInput,
    selectedMode,
    setSelectedMode,
    onSend: send,
    onRetry,
    retryLabel = 'Retry',
    retrying = false,
    onStop,
    skills,
    attachments,
    onAttachmentPaste,
    onAttachmentRemove,
    onAttachmentFiles,
    attachmentError,
    pastePreview,
    attachedContext,
    getAttachedContext,
    onRemoveAttachedContext,
    onAttachSessionContext,
    prComposerChips,
    workspaceId,
    attachmentDestinationId,
    currentProcessId,
    sentinelTodoOwner,
    sessionContextAttachmentsEnabled: sessionContextAttachmentsEnabledProp,
    canRetrieveConversations: canRetrieveConversationsProp,
    task,
    slashCommands,
    modelCommand,
    sessionModel,
    hideModeSelector = false,
    allowedModes,
    workingDirectory,
    workspaceRoot,
    sessionTokenLimit,
    sessionCurrentTokens,
    sessionSystemTokens,
    sessionToolTokens,
    sessionConversationTokens,
    contextAutoCompact,
    activeProvider,
    selectedProvider,
    providerOptions = [],
    providerOptionsLoading = false,
    onProviderChange,
    providerSwitchDisabledReason,
    effortOverride = null,
    onEffortChange,
    effortOptions,
    effortDisabled = false,
    useEffortTierMode = false,
    effortTierMap,
    selectedEffortTier,
    onEffortTierChange,
    customModelEffort,
    onCustomModelEffortChange,
    customModels,
    chatStyle,
    onChatStyleChange,
    ralphMultiAgentGrillEnabled = false,
    ralphGrillSetup,
    onRalphGrillSetupChange,
    ralphGrillDefaultProvider,
    ralphGrillDefaultModel,
    ralphGrillDefaultReasoningEffort,
    ralphGrillDefaultEffortTier,
    ralphGrillEffortLevelsEnabled = true,
    ralphGrillComposerUsesEffortTierMode = false,
    browserModeActive,
    browserOwner,
    onBrowserModeChange,
}: FollowUpInputAreaProps) {
    const sendSuggestionsOnClick = selectedMode === 'sentinel' && sentinelNextStepsEnabled;
    const suggestionSendPending = useRef(false);
    /** Latest draft, so a transcript that lands after more typing appends to it. */
    const followUpInputRef = useRef(followUpInput);
    followUpInputRef.current = followUpInput;
    const [pendingContextReads, setPendingContextReads] = useState(0);
    const contextOwnerKey = sentinelTodoOwner ? sentinelTodoOwnerKey(sentinelTodoOwner) : '';
    const contextOwnerRef = useRef(contextOwnerKey);
    contextOwnerRef.current = contextOwnerKey;
    const pendingTodoReads = useRef(new Set<string>());
    const todoReadEpoch = useRef(0);
    useEffect(() => {
        contextOwnerRef.current = contextOwnerKey;
        todoReadEpoch.current += 1;
        pendingTodoReads.current.clear();
        setPendingContextReads(0);
        setSessionContextDropError(null);
        return () => { contextOwnerRef.current = ''; todoReadEpoch.current += 1; };
    }, [contextOwnerKey]);
    function onSend(content?: string, mode?: DeliveryMode): Promise<void> {
        // The recording note below says why; the draft stays in the composer.
        if (demoCapturing) return Promise.resolve();
        if (pendingTodoReads.current.size > 0) {
            setSessionContextDropError('Wait for the dropped content to finish loading before sending.');
            return Promise.resolve();
        }
        return mode === undefined ? send(content) : send(content, mode);
    }
    const inputWrapperRef = useRef<HTMLDivElement>(null);
    const fileInputRef = useRef<HTMLInputElement>(null);
    // Container-width signal for the compact composer footer: the toolbar
    // measures its OWN width (not the viewport) so it compacts when the
    // composer pane is narrow — e.g. when the reference/note panel is open
    // beside it on a wide screen. Width 0 means "not yet measured" (or SSR /
    // no ResizeObserver), in which case we keep the full/wide layout.
    // The full-label layout (provider · mode · model/effort · tools · cwd/ctx
    // · send) needs ~820px, so anything below the raised wide threshold
    // compacts — not just the 640px `narrow` tier — keeping the toolbar on a
    // single line instead of wrapping. Three tiers of shedding:
    //  - narrow (<820): drop text labels (model chip icon-only, cwd basename,
    //    no "Effort:" prefix); the meta strip's container queries handle its
    //    own fit independently.
    //  - tight (<640): swap in the mobile controls — the segmented mode pills
    //    become the tap-to-cycle button and slash/attach fold into
    //    the "⋯" overflow menu — so a narrow PANE gets the same treatment a
    //    narrow VIEWPORT already does. The narrow-tier row (provider · mode
    //    pills · effort · style · tools · Send) needs ~600px, so the fold
    //    happens before it stops fitting.
    //  - minimal (<380): provider chip and Send go icon-only.
    // The toolbar never wraps: it is `flex-nowrap` at every viewport.
    const toolbarRef = useRef<HTMLDivElement>(null);
    const toolbarWidth = useContainerWidth(toolbarRef, { wideThreshold: 820, mediumThreshold: 640 });
    const isToolbarNarrow = toolbarWidth.width > 0 && !toolbarWidth.isWide;
    const isToolbarTight = toolbarWidth.width > 0 && toolbarWidth.isNarrow;
    const isToolbarMinimal = toolbarWidth.width > 0 && toolbarWidth.width < 380;
    const modHeld = useModifierKey(inputWrapperRef as RefObject<HTMLElement>);
    // Global (unscoped) detection so chips show the "send" state even when input isn't focused.
    const chipsCtrlHeld = useModifierKey();

    const [suggestionsDismissed, setSuggestionsDismissed] = useState(false);
    const [providerSwitchTarget, setProviderSwitchTarget] = useState<ConcreteChatProvider | null>(null);
    const providerChipRef = useRef<HTMLButtonElement>(null);
    const [sessionContextDropError, setSessionContextDropError] = useState<string | null>(null);
    const [sessionContextDragActive, setSessionContextDragActive] = useState(false);
    const [refrainDragActive, setRefrainDragActive] = useState(false);
    const refrainComposerReady = useRef(false);
    refrainComposerReady.current = !inputDisabled && !sending;
    const latestDraftRef = useRef(followUpInput);
    latestDraftRef.current = followUpInput;
    const sessionContextDragDepthRef = useRef(0);
    const rootRef = useRef<HTMLDivElement>(null);
    const activeWorkspaceId = workspaceId ?? task?.metadata?.workspaceId ?? task?.workspaceId ?? task?.payload?.workspaceId;
    const commitContextOwner = useCommitContextOwner(activeWorkspaceId, attachmentDestinationId);
    const activeProcessId = currentProcessId ?? task?.processId ?? task?.id ?? null;
    const browserWorkspaceId = browserOwner?.workspaceId ?? activeWorkspaceId;
    const browserRoutingRef = browserOwner?.routingRef ?? activeWorkspaceId;
    // A chat recording a browser demo takes no AI input until the user stops recording.
    const browserChatOwner = browserWorkspaceId && browserRoutingRef && activeProcessId
        ? { workspaceId: browserWorkspaceId, routingRef: browserRoutingRef, processId: activeProcessId } : null;
    const demoCapturing = useBrowserDemoCapturingChat(browserChatOwner);
    const browserEnabled = useBrowserToolEnabled(browserRoutingRef);
    const browserClient = useCocClient(browserRoutingRef);
    const [browserCleared, setBrowserCleared] = useState(false);
    const persistedBrowserMode = browserModeActive ?? task?.metadata?.browserMode === true;
    const browserModeVisible = browserEnabled && (
        /(?:^|\s)\/browser(?=\s|$)/i.test(followUpInput) || persistedBrowserMode && !browserCleared);
    useEffect(() => { setBrowserCleared(false); }, [activeProcessId, persistedBrowserMode]);
    const clearBrowserMode = async () => {
        if (!activeProcessId || !browserWorkspaceId) return;
        await browserClient.processes.patchMetadata(activeProcessId, { set: { browserMode: false } }, { workspace: browserWorkspaceId });
        setBrowserCleared(true);
        onBrowserModeChange?.(false);
        const text = followUpInput.replace(/(^|\s)\/browser(?=\s|$)/gi, '$1').trim();
        setFollowUpInput(text);
        richTextRef.current?.setValue(text);
    };
    const pastePanelHost = useUnifiedPanelHostForChat(activeProcessId);
    const rawPasteContent = pastePreview?.pastedContent;
    // `#repo_name` mentions: only in a repo-group chat, and only once the
    // group's membership has resolved. Elsewhere `#` is ordinary text.
    const repoMentionsEnabled = isRepoGroupWorkspaceId(activeWorkspaceId);
    const repoMentionBaseUrl = useResolveCloneBaseUrl()(activeWorkspaceId);
    const repoGroupMembers = useRepoGroupMembers(activeWorkspaceId ?? '', repoMentionBaseUrl, repoMentionsEnabled);
    // Remote servers' repos follow the members, inserted as `#repo@server`.
    const repoMentionEntries = useRepoMentionEntries(repoGroupMembers, activeWorkspaceId);
    const repoMentions = useRepoMentions(repoMentionEntries, repoMentionsEnabled);
    // File-path mentions search every repo the chat can see — the group's live
    // members, or the single repo of a plain chat.
    const fileMentionRepos = useFileMentionRepos(activeWorkspaceId, repoGroupMembers);
    const fileMentions = useFileMentions(fileMentionRepos, !inputDisabled);
    const sessionContextAttachmentsEnabled = sessionContextAttachmentsEnabledProp ?? true;
    const localCanRetrieveConversations = useConversationRetrievalCapability(
        activeWorkspaceId,
        sessionContextAttachmentsEnabled && canRetrieveConversationsProp === undefined,
    );
    const canRetrieveConversations = canRetrieveConversationsProp ?? localCanRetrieveConversations;
    const currentProvider = activeProvider ?? 'copilot';
    const composerProvider = selectedProvider ?? currentProvider;
    const cancelProviderSwitch = () => {
        if (providerSwitchTarget) {
            recordProviderSwitchUiTelemetry({
                action: 'cancellation',
                sourceProvider: currentProvider,
                targetProvider: providerSwitchTarget,
                workspaceId: activeWorkspaceId,
                processId: activeProcessId ?? undefined,
            });
        }
        setProviderSwitchTarget(null);
        queueMicrotask(() => providerChipRef.current?.focus());
    };
    const confirmProviderSwitch = () => {
        if (providerSwitchTarget) {
            recordProviderSwitchUiTelemetry({
                action: 'confirmation',
                sourceProvider: currentProvider,
                targetProvider: providerSwitchTarget,
                workspaceId: activeWorkspaceId,
                processId: activeProcessId ?? undefined,
            });
            onProviderChange?.(providerSwitchTarget);
        }
        setProviderSwitchTarget(null);
        queueMicrotask(() => providerChipRef.current?.focus());
    };
    const requestProviderChange = (provider: string) => {
        if (provider === currentProvider) {
            onProviderChange?.(currentProvider);
            return;
        }
        if (provider === 'copilot' || provider === 'codex' || provider === 'claude' || provider === 'opencode' || provider === 'freehand') {
            recordProviderSwitchUiTelemetry({
                action: 'attempt',
                sourceProvider: currentProvider,
                targetProvider: provider,
                workspaceId: activeWorkspaceId,
                processId: activeProcessId ?? undefined,
            });
            setProviderSwitchTarget(provider);
        }
    };

    // Subscribe to the conversation process's real-time warm status, pushed from the
    // backend WarmClientRegistry over a warm-only SSE channel (AC-02). The
    // returned status feeds the tiny warm indicator next to the send
    // button. The subscription stays open across an active turn (so the dot
    // shows green while a reply is generating) and across completion (so it
    // catches the active → warm transition on a finished conversation); only the
    // absence of a process gates it. The stream is the single source of truth for
    // the dot — providers that never warm (e.g. Claude) emit only `cold`.
    const warmStatus = useWarmClientStatus({
        workspaceId: activeWorkspaceId,
        processId: activeProcessId,
        provider: composerProvider,
    });

    // Side-effect half: prewarm the backend client while the user types a
    // follow-up, so a cold completed chat actually warms (and the stream above
    // can then show the transition). Gated off while the session is unavailable
    // or a turn is already in flight; the prewarm response never sets the dot.
    useTypingPrewarmClient({
        input: followUpInput,
        workspaceId: activeWorkspaceId,
        processId: activeProcessId,
        provider: composerProvider,
        enabled: !inputDisabled && !sending && !isActiveGeneration,
        debounceMs: getPrewarmDebounceMs(),
    });

    // Reset dismiss state whenever a new set of suggestions arrives.
    useEffect(() => { setSuggestionsDismissed(false); }, [suggestions]);

    // Mobile/tablet (≤1023px) overflow ("⋯") menu state for the inner
    // toolbar's low-priority tool actions (slash / attach). On
    // desktop (lg+) those actions render inline and this menu is hidden, so
    // the desktop layout is unchanged.
    const [toolsMenuOpen, setToolsMenuOpen] = useState(false);
    const toolsMenuRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (!toolsMenuOpen) return;
        function handleClick(e: MouseEvent) {
            if (toolsMenuRef.current && !toolsMenuRef.current.contains(e.target as Node)) {
                setToolsMenuOpen(false);
            }
        }
        document.addEventListener('mousedown', handleClick);
        return () => document.removeEventListener('mousedown', handleClick);
    }, [toolsMenuOpen]);

    // Sync programmatic followUpInput changes(draft restore, clear after send) to the editor.
    // Guard prevents re-setting when the change originated from the user typing.
    // skipNextSyncRef is set by selectSkill callers so the effect does not overwrite the cursor
    // position that selectSkill already placed synchronously via ref.current.setValue(text, cursor).
    const skipNextSyncRef = useRef(false);
    useEffect(() => {
        if (skipNextSyncRef.current) {
            skipNextSyncRef.current = false;
            return;
        }
        if (richTextRef.current && richTextRef.current.getValue() !== followUpInput) {
            richTextRef.current.setValue(followUpInput);
        }
    }, [followUpInput]); // eslint-disable-line react-hooks/exhaustive-deps

    // ── Inline ghost-text autocomplete ──
    const [followUpCursorPos, setFollowUpCursorPos] = useState(0);
    // False until the editor has reported a caret, so a drop onto a composer
    // that was never focused appends instead of inserting at offset 0.
    const followUpCursorTouchedRef = useRef(false);
    const promptAutocompleteEnabled = usePromptAutocompleteEnabled();
    const autocomplete = usePromptAutocomplete({
        text: followUpInput,
        cursorPos: followUpCursorPos,
        enabled:
            promptAutocompleteEnabled
            && !inputDisabled
            && !slashCommands.menuVisible
            && !(modelCommand?.modelMenuVisible ?? false),
        workspaceId: task?.metadata?.workspaceId,
        processId: task?.id,
        surface: 'follow-up',
    });
    // Client-side English word hint; the server completion wins when present.
    const composerWordHintEnabled = useComposerWordHintEnabled();
    const wordHint = useWordHint({
        text: followUpInput,
        cursorPos: followUpCursorPos,
        enabled:
            composerWordHintEnabled
            && !inputDisabled
            && !slashCommands.menuVisible
            && !(modelCommand?.modelMenuVisible ?? false),
    });
    const ghost = mergeGhostSources(followUpInput, autocomplete, wordHint);

    const pillOptions: ModePillOption[] = (() => {
        return [...getVisibleModePillOptions({
            surface: 'follow-up',
            featureFlags: {
                ralph: isRalphEnabled(),
                'for-each': isForEachEnabled(),
                // Sentinel is not a follow-up surface mode, so it only ever
                // shows up here when `allowedModes` pins it — a sentinel chat,
                // whose locked pill must render regardless of the flag.
                sentinel: true,
            },
            allowedModes,
        })];
    })();

    // ── Bash-style up/down history navigation through past user prompts ──
    const promptHistory = useChatPromptHistory({
        workspaceId: task?.metadata?.workspaceId,
        value: followUpInput,
        cursorPos: followUpCursorPos,
        enabled: !inputDisabled,
        setValue: (next) => {
            setFollowUpInput(next);
            setFollowUpCursorPos(next.length);
            richTextRef.current?.setValue(next, next.length);
        },
    });

    // Shared handler for the editor key events, used by both layouts.
    function handleEditorKeyDown(e: React.KeyboardEvent<HTMLElement>) {
        // Priority 1: model command menu
        if (modelCommand?.handleModelKeyDown(e)) {
            if (e.key === 'Enter' || e.key === 'Tab') {
                const model = modelCommand.filteredModels[modelCommand.modelHighlightIndex];
                if (model) {
                    modelCommand.handleModelSelect(model.id);
                }
            }
            return;
        }
        // Priority 2: slash command menu (skills + /model entry)
        if (slashCommands.handleKeyDown(e)) {
            if (e.key === 'Enter' || e.key === 'Tab') {
                const skill = slashCommands.filteredSkills[slashCommands.highlightIndex];
                if (skill) {
                    if (skill.name === 'model' && modelCommand) {
                        setFollowUpInput('');
                        richTextRef.current?.setValue('');
                        slashCommands.dismissMenu();
                        modelCommand.showModelMenu();
                    } else {
                        skipNextSyncRef.current = true;
                        slashCommands.selectSkill(skill.name, followUpInput, setFollowUpInput, richTextRef);
                    }
                }
            }
            return;
        }
        // Priority 2b: repo-mention menu. Slots in after the slash menu so the
        // existing handlers keep their relative order; it only consumes keys
        // while open.
        if (repoMentions.handleKeyDown(e)) {
            if (e.key === 'Enter' || e.key === 'Tab') {
                const member = repoMentions.filteredMembers[repoMentions.highlightIndex];
                if (member?.name) {
                    skipNextSyncRef.current = true;
                    repoMentions.selectMember(repoMentionText(member), followUpInput, setFollowUpInput, richTextRef);
                }
            }
            return;
        }
        // Priority 2c: file-mention menu. Last of the popups, so it can never
        // take a key from the `/`, model, or `#repo` menus; it consumes
        // Tab/Enter only while open.
        if (fileMentions.handleKeyDown(e)) {
            if (e.key === 'Enter' || e.key === 'Tab') {
                const result = fileMentions.results[fileMentions.highlightIndex];
                if (result) {
                    skipNextSyncRef.current = true;
                    fileMentions.selectResult(result, followUpInput, setFollowUpInput, richTextRef);
                }
            }
            return;
        }
        // Priority 3: inline ghost-text accept (Tab, no modifiers).
        if (
            e.key === 'Tab'
            && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey
            && ghost.completion
        ) {
            e.preventDefault();
            const next = ghost.accept();
            skipNextSyncRef.current = true;
            setFollowUpInput(next);
            richTextRef.current?.setValue(next, next.length);
            setFollowUpCursorPos(next.length);
            ghost.dismiss();
            return;
        }
        if (e.key === 'Escape' && ghost.completion) {
            e.preventDefault();
            ghost.dismiss();
            return;
        }
        // Priority 4: modified-arrow composer shortcuts.
        if (handleEffortShortcut(e)) {
            return;
        }
        // Priority 5: bash-style up/down history navigation.
        if (promptHistory.handleKeyDown(e)) {
            return;
        }
        if (e.key === 'Tab' && e.shiftKey) {
            e.preventDefault();
            setSelectedMode(cycleMode(selectedMode, allowedModes));
            return;
        }
        if (e.key === 'Enter') {
            if (e.ctrlKey || e.metaKey) {
                e.preventDefault();
                void onSend(undefined, 'immediate');
            } else if (!e.shiftKey) {
                e.preventDefault();
                void onSend(undefined, 'enqueue');
            }
        }
    }

    function handleEffortShortcut(e: React.KeyboardEvent<HTMLElement>): boolean {
        if (!isEffortCycleShortcut(e)) {
            return false;
        }
        if (slashCommands.menuVisible || (modelCommand?.modelMenuVisible ?? false)) {
            return false;
        }

        const direction = getComposerArrowCycleDirection(e.key);
        if (direction === null) {
            return false;
        }

        if (useEffortTierMode) {
            if (!selectedEffortTier || !onEffortTierChange || !effortTierMap) {
                return false;
            }
            const next = cycleConfiguredEffortTier(selectedEffortTier, effortTierMap, direction);
            if (next.changed) {
                onEffortTierChange(next.value);
            }
            e.preventDefault();
            return true;
        }

        if (!onEffortChange) {
            return false;
        }
        if (!effortDisabled) {
            const next = cycleReasoningEffort(effortOverride, effortOptions, direction);
            if (next.changed) {
                onEffortChange(next.value);
            }
        }
        e.preventDefault();
        return true;
    }

    function handleEditorChange(val: string, cursorPos: number) {
        setFollowUpInput(val);
        setFollowUpCursorPos(cursorPos);
        followUpCursorTouchedRef.current = true;
        if (modelCommand?.modelMenuVisible) {
            modelCommand.setModelFilter(val);
        } else {
            slashCommands.handleInputChange(val, cursorPos);
            repoMentions.handleInputChange(val, cursorPos);
            fileMentions.handleInputChange(val, cursorPos);
        }
    }

    function handleFileMentionSelect(result: FileMentionResult) {
        skipNextSyncRef.current = true;
        fileMentions.selectResult(result, followUpInput, setFollowUpInput, richTextRef);
        richTextRef.current?.focus();
    }

    function handleRepoMentionSelect(name: string) {
        skipNextSyncRef.current = true;
        repoMentions.selectMember(name, followUpInput, setFollowUpInput, richTextRef);
        richTextRef.current?.focus();
    }

    function handleSlashSelect(name: string) {
        if (name === 'model' && modelCommand) {
            setFollowUpInput('');
            richTextRef.current?.setValue('');
            slashCommands.dismissMenu();
            modelCommand.showModelMenu();
            richTextRef.current?.focus();
        } else {
            skipNextSyncRef.current = true;
            slashCommands.selectSkill(name, followUpInput, setFollowUpInput, richTextRef);
            richTextRef.current?.focus();
        }
    }

    function resetSessionContextDragState() {
        sessionContextDragDepthRef.current = 0;
        setSessionContextDragActive(false);
        setRefrainDragActive(false);
    }

    function getUnsupportedSessionContextDropError(): string {
        const validation = validateSessionContextDrop({
            payload: null,
            featureEnabled: sessionContextAttachmentsEnabled,
            activeWorkspaceId,
            activeRoutingRef: commitContextOwner,
            currentProcessId: activeProcessId,
            existingItems: getAttachedContext?.() ?? attachedContext ?? [],
            canRetrieveConversations,
            sentinelTodoOwner,
        });
        return validation.ok ? 'Drop a supported CoC context item from this workspace to attach it as context.' : validation.error;
    }

    function handleSessionContextDragEnter(e: React.DragEvent<HTMLElement>) {
        // A file-path drag is a plain text insert, so it is accepted regardless
        // of the session-context attachments flag.
        if (!hasSentinelRefrainDrag(e.dataTransfer) && !dataTransferHasFilePath(e.dataTransfer)
            && !dataTransferHasOsFileDrag(e.dataTransfer)
            && (!sessionContextAttachmentsEnabled || !dataTransferHasSessionContext(e.dataTransfer))) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        sessionContextDragDepthRef.current += 1;
        setSessionContextDragActive(true);
        setRefrainDragActive(hasSentinelRefrainDrag(e.dataTransfer));
    }

    function handleSessionContextDragOver(e: React.DragEvent<HTMLElement>) {
        // A file-path drag is a plain text insert, so it is accepted regardless
        // of the session-context attachments flag.
        if (!hasSentinelRefrainDrag(e.dataTransfer) && !dataTransferHasFilePath(e.dataTransfer)
            && !dataTransferHasOsFileDrag(e.dataTransfer)
            && (!sessionContextAttachmentsEnabled || !dataTransferHasSessionContext(e.dataTransfer))) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        setSessionContextDragActive(true);
        setRefrainDragActive(hasSentinelRefrainDrag(e.dataTransfer));
    }

    function handleSessionContextDragLeave(e: React.DragEvent<HTMLElement>) {
        // A file-path drag is a plain text insert, so it is accepted regardless
        // of the session-context attachments flag.
        if (!hasSentinelRefrainDrag(e.dataTransfer) && !dataTransferHasFilePath(e.dataTransfer)
            && !dataTransferHasOsFileDrag(e.dataTransfer)
            && (!sessionContextAttachmentsEnabled || !dataTransferHasSessionContext(e.dataTransfer))) return;
        sessionContextDragDepthRef.current = Math.max(0, sessionContextDragDepthRef.current - 1);
        if (sessionContextDragDepthRef.current === 0) {
            setSessionContextDragActive(false);
            setRefrainDragActive(false);
        }
    }

    /**
     * Insert the dragged Explorer paths at the caret. Returns true when the
     * drop was a file-path drop, so the session-context path (including its
     * unsupported-payload error) never sees it.
     */
    function handleFilePathDrop(e: React.DragEvent<HTMLElement>): boolean {
        // The internal CoC file-path MIME wins; an OS file drop (desktop only)
        // is the fallback, checked before the unsupported-drop error below.
        let paths: readonly string[] | null = null;
        if (dataTransferHasFilePath(e.dataTransfer)) {
            paths = readFilePathDragPayload(e.dataTransfer)?.paths ?? null;
        } else if (dataTransferHasOsFileDrag(e.dataTransfer)) {
            const osPaths = readOsFileDropPaths(e.dataTransfer, workspaceRoot ?? workingDirectory);
            // No resolvable path (browser SPA, or a non-disk File) — leave the
            // drop to whoever else wants it.
            if (osPaths.length === 0) return false;
            paths = osPaths;
        } else {
            return false;
        }
        e.preventDefault();
        resetSessionContextDragState();
        if (!paths || paths.length === 0) return true;
        const current = richTextRef.current?.getValue() ?? followUpInput;
        const editable = findComposerEditable(e.currentTarget);
        const fromPoint = textOffsetFromPoint(editable, e.clientX, e.clientY);
        const fallback = followUpCursorTouchedRef.current ? followUpCursorPos : current.length;
        const next = buildFilePathInsertion(current, fromPoint ?? fallback, paths);
        skipNextSyncRef.current = true;
        setFollowUpInput(next.text);
        richTextRef.current?.setValue(next.text, next.cursorPos);
        setFollowUpCursorPos(next.cursorPos);
        followUpCursorTouchedRef.current = true;
        richTextRef.current?.focus();
        return true;
    }

    function handleSessionContextDrop(e: React.DragEvent<HTMLElement>) {
        if (hasSentinelRefrainDrag(e.dataTransfer)) {
            e.preventDefault();
            e.stopPropagation();
            resetSessionContextDragState();
            const source = readSentinelRefrainDrag(e.dataTransfer);
            if (!source || inputDisabled || sending) {
                setSessionContextDropError(source ? 'The composer is unavailable.' : 'Invalid refrain drag. Drag it again from Refrains.');
                return;
            }
            const key = `refrain:${contextOwnerKey}:${source.refrainId}`;
            if (pendingTodoReads.current.has(key)) return;
            pendingTodoReads.current.add(key);
            setPendingContextReads(pendingTodoReads.current.size);
            setSessionContextDropError(null);
            const epoch = todoReadEpoch.current;
            const ownerKey = contextOwnerKey;
            void resolveSentinelRefrainInstructions(source, sentinelTodoOwner).then(instructions => {
                if (todoReadEpoch.current !== epoch || contextOwnerRef.current !== ownerKey || !refrainComposerReady.current) return;
                // Read at completion so text typed while loading is retained too.
                const current = richTextRef.current?.getValue() ?? latestDraftRef.current;
                const text = current + (current && !current.endsWith('\n') ? '\n\n' : '') + instructions;
                skipNextSyncRef.current = true;
                setFollowUpInput(text);
                richTextRef.current?.setValue(text, text.length);
                setFollowUpCursorPos(text.length);
                followUpCursorTouchedRef.current = true;
                richTextRef.current?.focus();
            }).catch(error => {
                if (todoReadEpoch.current === epoch && contextOwnerRef.current === ownerKey) {
                    setSessionContextDropError(error instanceof Error ? error.message : 'Could not load the refrain instructions.');
                }
            }).finally(() => {
                if (todoReadEpoch.current !== epoch || contextOwnerRef.current !== ownerKey || !pendingTodoReads.current.delete(key)) return;
                setPendingContextReads(pendingTodoReads.current.size);
            });
            return;
        }
        if (handleFilePathDrop(e)) return;
        if (!sessionContextAttachmentsEnabled) return;
        if (!dataTransferHasSessionContext(e.dataTransfer)) {
            if (dataTransferHasAnyData(e.dataTransfer)) {
                e.preventDefault();
                resetSessionContextDragState();
                setSessionContextDropError(getUnsupportedSessionContextDropError());
            }
            return;
        }
        e.preventDefault();
        resetSessionContextDragState();
        const validation = validateSessionContextDrop({
            payload: readSessionContextDropPayload(e.dataTransfer),
            featureEnabled: sessionContextAttachmentsEnabled,
            activeWorkspaceId,
            activeRoutingRef: commitContextOwner,
            currentProcessId: activeProcessId,
            existingItems: getAttachedContext?.() ?? attachedContext ?? [],
            canRetrieveConversations,
            sentinelTodoOwner,
        });
        if (!validation.ok) {
            setSessionContextDropError(validation.error);
            return;
        }
        setSessionContextDropError(null);
        attachValidatedContext(validation.payload);
    }

    const commitContextRef = useRef<(payload: SessionContextAttachmentDragPayload) => void>(() => undefined);
    commitContextRef.current = payload => {
        if (inputDisabled || sending || !isContextComposerVisible(rootRef.current)) {
            setSessionContextDropError('The composer is unavailable. Try attaching context when it is ready.');
            return;
        }
        const validation = validateSessionContextDrop({
            payload, featureEnabled: sessionContextAttachmentsEnabled,
            activeWorkspaceId, currentProcessId: activeProcessId,
            activeRoutingRef: commitContextOwner,
            existingItems: getAttachedContext?.() ?? attachedContext ?? [], canRetrieveConversations, sentinelTodoOwner,
        });
        if (!validation.ok) setSessionContextDropError(validation.error);
        else {
            onAttachSessionContext?.(validation.payload);
            setSessionContextDropError(null);
            richTextRef.current?.focus();
        }
    };

    function attachValidatedContext(payload: SessionContextAttachmentDragPayload) {
        if (payload.kind !== SENTINEL_TODO_CONTEXT_DRAG_KIND) {
            onAttachSessionContext?.(payload);
            return;
        }
        if (inputDisabled || sending) {
            setSessionContextDropError('The composer is unavailable. Try attaching context when it is ready.');
            return;
        }
        if (!sentinelTodoOwner) {
            setSessionContextDropError('Attach this to-do only to its owning Sentinel chat.');
            return;
        }
        const owner = sentinelTodoOwner;
        const key = `${contextOwnerKey}\n${payload.todoItemId}`;
        if (pendingTodoReads.current.has(key)) {
            setSessionContextDropError('This to-do context is already loading.');
            return;
        }
        pendingTodoReads.current.add(key);
        setPendingContextReads(pendingTodoReads.current.size);
        const capturedOwnerKey = contextOwnerKey;
        const capturedEpoch = todoReadEpoch.current;
        void resolveSentinelTodoContext(payload, owner).then(item => {
            if (todoReadEpoch.current !== capturedEpoch || contextOwnerRef.current !== capturedOwnerKey || !pendingTodoReads.current.has(key)) return;
            commitContextRef.current({ ...payload, sourceRoutingRef: owner.ownerRoutingRef ?? null, title: item.title });
        }).catch(error => {
            if (todoReadEpoch.current === capturedEpoch && contextOwnerRef.current === capturedOwnerKey && pendingTodoReads.current.has(key)) {
                setSessionContextDropError(error instanceof Error ? error.message : 'Could not load the to-do context.');
            }
        }).finally(() => {
            if (todoReadEpoch.current !== capturedEpoch || contextOwnerRef.current !== capturedOwnerKey || !pendingTodoReads.current.delete(key)) return;
            setPendingContextReads(pendingTodoReads.current.size);
        });
    }

    // Accept selections attached from a Monaco editor pill in this repo view
    // ("Attach as context"). The handler is read through a ref so the single
    // subscription always validates against the latest attached items.
    function handleActiveChatAttach(payload: SessionContextAttachmentDragPayload): boolean {
        if (!isContextComposerVisible(rootRef.current)) return false;
        if (payload.kind === SENTINEL_TODO_CONTEXT_DRAG_KIND
            && sentinelTodoContextScopeError(payload, sentinelTodoOwner)) return false;
        const validation = validateSessionContextDrop({
            payload,
            featureEnabled: sessionContextAttachmentsEnabled,
            activeWorkspaceId,
            activeRoutingRef: commitContextOwner,
            currentProcessId: activeProcessId,
            existingItems: getAttachedContext?.() ?? attachedContext ?? [],
            canRetrieveConversations,
            sentinelTodoOwner,
        });
        if (!validation.ok) {
            setSessionContextDropError(validation.error);
        } else {
            setSessionContextDropError(null);
            attachValidatedContext(validation.payload);
        }
        richTextRef.current?.focus();
        return true;
    }
    const activeChatAttachHandlerRef = useRef(handleActiveChatAttach);
    activeChatAttachHandlerRef.current = handleActiveChatAttach;
    const activeChatAttachBumpRef = useRef<(() => void) | null>(null);
    const canAttachFromEditor = Boolean(onAttachSessionContext) && sessionContextAttachmentsEnabled;
    const activeAttachmentDestinationId = attachmentDestinationId ?? activeWorkspaceId;
    const todoAttachmentDestinationId = sentinelTodoOwner
        ? sentinelTodoOwner.ownerRoutingRef ?? sentinelTodoOwner.ownerWorkspaceId : undefined;
    useEffect(() => {
        if (!activeWorkspaceId || !activeAttachmentDestinationId || !canAttachFromEditor) return;
        const destinations = new Set([activeAttachmentDestinationId, ...(todoAttachmentDestinationId ? [todoAttachmentDestinationId] : [])]);
        const subscriptions = [...destinations].map(destination => subscribeActiveChatAttach(destination, payload => activeChatAttachHandlerRef.current(payload)));
        activeChatAttachBumpRef.current = () => subscriptions.forEach(sub => sub.bump());
        return () => {
            subscriptions.forEach(sub => sub.unsubscribe());
            activeChatAttachBumpRef.current = null;
        };
    }, [activeWorkspaceId, activeAttachmentDestinationId, todoAttachmentDestinationId, canAttachFromEditor]);

    function focusInputAndInsertSlash() {
        const cur = richTextRef.current?.getValue() ?? followUpInput;
        const next = cur.endsWith('/') || cur === '' ? (cur === '' ? '/' : cur) : cur + ' /';
        skipNextSyncRef.current = true;
        setFollowUpInput(next);
        richTextRef.current?.setValue(next, next.length);
        setFollowUpCursorPos(next.length);
        richTextRef.current?.focus();
        slashCommands.handleInputChange(next, next.length);
    }

    const stopButton = (
        <button
            type="button"
            className={cn(
                'shrink-0 rounded bg-[#f14c4c] text-white font-medium hover:bg-[#d93636] disabled:opacity-60 disabled:cursor-not-allowed disabled:hover:bg-[#f14c4c]',
                'h-8 px-2 lg:h-[24px] lg:px-1.5 text-[11px]',
            )}
            onClick={() => {
                if (!isCancelling) onStop?.();
            }}
            disabled={isCancelling}
            data-testid="activity-chat-stop-btn"
            title={isCancelling ? 'Stopping generation' : 'Stop generation'}
        >
            {isCancelling ? 'Stopping...' : 'Stop'}
        </button>
    );

    // While a turn runs the Send button is replaced by Stop, so this pill
    // shows what Enter will do: queue by default, steer while Ctrl/Cmd is held.
    const deliveryModeHint = (
        <span
            role="status"
            className={cn(
                'shrink-0 inline-flex items-center gap-1 rounded-md h-[22px] px-1.5 mr-1 self-center text-[10px] font-medium border',
                modHeld
                    ? 'bg-[#e8912d] text-white border-transparent'
                    : 'text-[#5a5a5a] dark:text-[#999999] border-[#d0d0d0] dark:border-[#3c3c3c]',
            )}
            data-testid="follow-up-delivery-mode-hint"
            data-mode={modHeld ? 'steer' : 'queue'}
            title={modHeld
                ? 'Enter steers the running turn · release Ctrl/Cmd to queue'
                : 'Enter queues for after this turn · hold Ctrl/Cmd to steer'}
        >
            <span aria-hidden="true">{modHeld ? '⚡' : '↵'}</span>
            <span className={isToolbarMinimal ? 'sr-only' : undefined}>{modHeld ? 'Steer' : 'Queue'}</span>
        </span>
    );

    const stackedPlaceholder = inputDisabled && !isActiveGeneration
        ? (disabledPlaceholder ?? 'Session expired.')
        : 'Reply to CoC, or type / for commands...';

    const hiddenFileInput = (
        <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            data-testid="follow-up-file-input-hidden"
            onChange={(e) => {
                if (e.target.files && e.target.files.length > 0) {
                    onAttachmentFiles(e.target.files);
                }
                e.target.value = '';
            }}
        />
    );

    return (
        <div
            ref={rootRef}
            onFocusCapture={() => activeChatAttachBumpRef.current?.()}
            className={cn(
                'border-t border-[#e0e0e0] dark:border-[#3c3c3c]',
                'px-3 py-2 space-y-1.5',
            )}
        >
            {resumeFeedback && (
                <div className={`flex items-start gap-1 text-xs ${resumeFeedback.type === 'error' ? 'text-[#f14c4c]' : 'text-[#6a9955] dark:text-[#89d185]'}`}>
                    <span className="flex-1">
                        {resumeFeedback.message}
                        {resumeFeedback.command && (
                            <div className="mt-1 rounded border border-[#e0e0e0] dark:border-[#3c3c3c] bg-[#f3f3f3] dark:bg-[#252526] px-2 py-1 font-mono text-[11px] break-all text-[#1e1e1e] dark:text-[#cccccc]">
                                {resumeFeedback.command}
                            </div>
                        )}
                    </span>
                    {onDismissResumeFeedback && (
                        <button
                            type="button"
                            className="shrink-0 text-[#848484] hover:text-[#1e1e1e] dark:hover:text-[#cccccc] cursor-pointer leading-none"
                            onClick={onDismissResumeFeedback}
                            aria-label="Dismiss"
                            title="Dismiss"
                        >✕</button>
                    )}
                </div>
            )}
            {nonRetryableError && (
                <div
                    className="chat-error-bubble bubble-error text-xs text-[#f14c4c]"
                    data-testid="follow-up-inline-error"
                >
                    <div>{nonRetryableError}</div>
                    {onRetryTask && (
                        <button
                            type="button"
                            data-testid="retry-task-button"
                            onClick={onRetryTask}
                            disabled={retryingTask}
                            className="mt-2 px-3 py-1.5 text-sm rounded bg-[#0e639c] hover:bg-[#1177bb] text-white disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                            {retryingTask ? 'Retrying…' : 'Retry task'}
                        </button>
                    )}
                </div>
            )}
            {!nonRetryableError && error && <div className="chat-error-bubble bubble-error text-xs text-[#f14c4c]">{error}</div>}
            {!nonRetryableError && error && onRetry && (
                <Button
                    variant="danger"
                    size="sm"
                    data-testid="retry-btn"
                    loading={sending || retrying}
                    disabled={sending || retrying}
                    onClick={onRetry}
                >
                    {retryLabel}
                </Button>
            )}
            {suggestions.length > 0 && !sending && !isActiveGeneration && !suggestionsDismissed && (
                <SuggestionChips
                    suggestions={suggestions}
                    onSelect={(text, e) => {
                        if (sendSuggestionsOnClick) {
                            if (inputDisabled || sending || isActiveGeneration || suggestionSendPending.current) return;
                            suggestionSendPending.current = true;
                            void onSend(text).finally(() => { suggestionSendPending.current = false; });
                        } else if (e.ctrlKey || e.metaKey) {
                            void onSend(text);
                        } else {
                            setFollowUpInput(text);
                            richTextRef.current?.setValue(text);
                            richTextRef.current?.focus();
                        }
                    }}
                    disabled={inputDisabled}
                    ctrlHeld={sendSuggestionsOnClick || chipsCtrlHeld}
                    onDismiss={() => setSuggestionsDismissed(true)}
                />
            )}
            {attachedContext && onRemoveAttachedContext && (
                <AttachedContextPreviews items={attachedContext} onRemove={id => {
                    onRemoveAttachedContext(id);
                    setSessionContextDropError(null);
                }} />
            )}
            <BrowserAnnotationChips owner={browserChatOwner} />
            {sessionContextDropError && (
                <div role="alert" className="text-xs text-[#f14c4c]" data-testid="follow-up-session-context-error">{sessionContextDropError}</div>
            )}
            {demoCapturing && (
                <div role="status" className="flex items-center gap-1.5 text-xs text-[#616161] dark:text-[#9d9d9d]" data-testid="follow-up-demo-recording">
                    <span aria-hidden="true" className="inline-block h-2 w-2 rounded-full bg-[#d13438]" />
                    Recording a browser demo for this chat. Stop recording in the browser tab to send.
                </div>
            )}
            {pendingContextReads > 0 && (
                <div role="status" className="text-xs text-[#616161] dark:text-[#9d9d9d]">Loading dropped content…</div>
            )}
            {attachmentError && (
                <div className="text-xs text-[#f14c4c]" data-testid="follow-up-attachment-error">{attachmentError}</div>
            )}
            <AttachmentPreviews attachments={attachments} onRemove={onAttachmentRemove} />
            {pastePreview && pastePreview.charCount > 0 && (
                <PastePreview
                    charCount={pastePreview.charCount}
                    previewLines={pastePreview.previewLines}
                    onDismiss={pastePreview.clearPaste}
                    onOpenInPanel={pastePanelHost && activeWorkspaceId && rawPasteContent != null
                        ? () => openUnifiedPasteTab(pastePanelHost.workspaceId, rawPasteContent, {
                            ownerWorkspaceId: activeWorkspaceId,
                            ownerRoutingRef: attachmentDestinationId ?? activeWorkspaceId,
                            chatId: activeProcessId,
                        })
                        : undefined}
                />
            )}
            {/* ── Stacked layout (the single follow-up-composer path shared by
                 every embedded chat, incl. the narrow Notes side panel): an
                 input card whose bottom toolbar holds the mode pill selector
                 (first), model picker, slash/attach buttons, and the
                 QueueFollowUpButton. On a narrow container it collapses
                 responsively — mode pills → tap-to-cycle button, slash/attach
                 → "⋯" overflow menu, meta strip hidden — via the container
                 queries below, so no caller-specific layout is needed.
                 Visual style mirrors the OpenDesign chats.html reference:
                 uniform h-[26px] ctool buttons with rounded-sm corners,
                 subtle hover, and a darker focus-within ring. ── */}
                <div className="space-y-1" data-testid="chat-input-stack">
                    {hiddenFileInput}
                    {selectedMode === 'ralph' && (
                        <div
                            className="text-[11px] text-purple-600 dark:text-purple-400 px-1"
                            data-testid="follow-up-ralph-hint"
                        >
                            Promotes this chat to a Ralph session. Optional: type a one-line hint to focus the goal.
                        </div>
                    )}
                    {selectedMode === 'ralph' && ralphMultiAgentGrillEnabled && ralphGrillSetup && onRalphGrillSetupChange && (
                        <RalphGrillSetupPanel
                            value={ralphGrillSetup}
                            onChange={onRalphGrillSetupChange}
                            defaultProvider={ralphGrillDefaultProvider}
                            defaultModel={ralphGrillDefaultModel}
                            defaultReasoningEffort={ralphGrillDefaultReasoningEffort}
                            defaultEffortTier={ralphGrillDefaultEffortTier}
                            effortLevelsEnabled={ralphGrillEffortLevelsEnabled}
                            composerUsesEffortTierMode={ralphGrillComposerUsesEffortTierMode}
                            workspaceId={activeWorkspaceId}
                            disabled={sending || inputDisabled}
                            testIdPrefix="follow-up-ralph-grill"
                        />
                    )}
                    <div
                        ref={inputWrapperRef}
                        data-testid="chat-input-bar"
                        onDragEnter={handleSessionContextDragEnter}
                        onDragOver={handleSessionContextDragOver}
                        onDragLeave={handleSessionContextDragLeave}
                        onDragEnd={resetSessionContextDragState}
                        onDrop={handleSessionContextDrop}
                        className={cn(
                            'relative flex flex-col rounded-lg border bg-white dark:bg-[#1f1f1f] focus-within:ring-2 transition-[box-shadow,border-color]',
                            MODE_BORDER_COLORS[selectedMode].border,
                            MODE_BORDER_COLORS[selectedMode].ring,
                            sessionContextDragActive && 'border-[#0078d4] ring-2 ring-[#0078d4]/60 shadow-sm',
                        )}
                    >
                        {sessionContextDragActive && (
                            <div
                                className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-lg border-2 border-dashed border-[#0078d4]/70 bg-[#eaf4ff]/80 text-xs font-medium text-[#005a9e] dark:bg-[#06314f]/80 dark:text-[#9cdcfe]"
                                data-testid="session-context-drop-hint"
                            >
                                {refrainDragActive ? 'Drop to copy saved refrain instructions into this draft' : 'Drop to copy context'}
                            </div>
                        )}
                        {prComposerChips}
                        {browserModeVisible && <div className="px-2 pt-1">
                            <BrowserModePill active onRemove={() => { void clearBrowserMode().catch(() => {}); }} />
                        </div>}
                        <SentinelTargetInput
                            ref={richTextRef}
                            sentinel={selectedMode === 'sentinel'}
                            ownerRef={browserOwner?.routingRef ?? attachmentDestinationId ?? workspaceId}
                            disabled={inputDisabled}
                            value={followUpInput}
                            // Backticked file paths (from a mention or a file drop) are
                            // painted as pills by the overlay; the text itself stays plain
                            // (AC-04).
                            pillPaths
                            // Ghost text is suppressed while the file popup is open
                            // so Tab means exactly one thing (AC-05).
                            ghostText={fileMentions.menuVisible ? undefined : (slashCommands.activeCommandHint ?? ghost.completion)}
                            placeholder={stackedPlaceholder}
                            // border-transparent + focus:ring-transparent neutralize the
                            // base RichTextInput's 1px gray border and default blue
                            // focus:ring-2, so the inner contenteditable adds no visible
                            // border or ring inside the outer card. The card itself
                            // owns the visible mode-coloured focus-within ring (see
                            // chat-input-bar above), and the toolbar above carries
                            // the only horizontal divider via its own border-t.
                            className="w-full min-h-[28px] max-h-40 overflow-y-auto rounded-t-lg border-transparent bg-transparent px-3 pt-2 pb-1 text-[13.5px] leading-[1.55] text-[#1e1e1e] dark:text-[#cccccc] focus:outline-none focus:ring-transparent disabled:opacity-60"
                            onChange={handleEditorChange}
                            onKeyDown={handleEditorKeyDown}
                            onPaste={(e: React.ClipboardEvent) => {
                                onAttachmentPaste(e);
                                pastePreview?.onTextPaste(e);
                            }}
                            data-testid="activity-chat-input"
                        />
                        <div
                            ref={toolbarRef}
                            className="flex flex-nowrap items-center gap-x-px pl-2 pr-1.5 py-1 border-t border-[#e0e0e0] dark:border-[#3c3c3c]"
                            data-testid="chat-input-toolbar"
                        >
                            {/* The active session stays unchanged until Send. A different
                                 composer selection is accepted only through the warning. */}
                            <AgentSelectorChip
                                providers={providerOptions}
                                loading={providerOptionsLoading}
                                selected={composerProvider}
                                onChange={requestProviderChange}
                                disabled={!onProviderChange || !!providerSwitchDisabledReason}
                                disabledReason={providerSwitchDisabledReason ?? 'locked to this conversation'}
                                mobileTapTarget={true}
                                iconOnly={isToolbarMinimal}
                                buttonRef={providerChipRef}
                            />
                            <span aria-hidden="true" data-testid="chat-toolbar-divider-provider" className="inline-block w-px h-[14px] bg-[#e0e0e0] dark:bg-[#3c3c3c] mx-1 self-center shrink-0" />
                            {/* Mode pill selector — desktop (≥1024px viewport) with
                                 a pane wide enough for the segmented control. When
                                 the toolbar's own container is tight, the pills give
                                 way to the same cycle button phones use. */}
                            {!hideModeSelector && !isToolbarTight && (
                                <div data-testid="mode-selector" className="shrink-0 mr-0.5 hidden lg:flex">
                                    <ModePillSelector
                                        options={pillOptions}
                                        value={selectedMode}
                                        onChange={(m) => setSelectedMode(m)}
                                    />
                                </div>
                            )}
                            {/* Compact mode cycle button — mobile/tablet (≤1023px)
                                 or a container-tight pane on desktop. The segmented
                                 ModePillSelector is too wide for a single row in
                                 either case, so it collapses to a single
                                 tap-to-cycle button here. */}
                            {!hideModeSelector && (
                                <button
                                    type="button"
                                    onClick={() => setSelectedMode(cycleMode(selectedMode, allowedModes))}
                                    className={cn(
                                        'ctool shrink-0 inline-flex items-center gap-0.5 h-8 px-2 lg:h-[22px] lg:px-1.5 mr-0.5 rounded-sm border border-[#d0d0d0] dark:border-[#3c3c3c] bg-white dark:bg-[#1f1f1f] text-[11px] text-[#5a5a5a] dark:text-[#cccccc] hover:bg-[#f3f3f3] dark:hover:bg-[#2a2d2e] hover:text-[#1e1e1e] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0078d4]/50 transition-colors',
                                        !isToolbarTight && 'lg:hidden',
                                    )}
                                    data-testid="mode-cycle-btn-compact"
                                    aria-label={`Mode: ${selectedMode}. Tap to switch.`}
                                    title={MODE_TOOLTIPS[selectedMode] + ' (tap to cycle)'}
                                >
                                    <span>{MODE_ICONS[selectedMode]}</span>
                                    <span className="text-[10px] text-[#848484] leading-none" aria-hidden="true">▾</span>
                                </button>
                            )}
                            {/* Divider between the mode zone and the model/tier zone. */}
                            {!hideModeSelector && (modelCommand || useEffortTierMode) && (
                                <span aria-hidden="true" data-testid="chat-toolbar-divider-mode" className="inline-block w-px h-[14px] bg-[#e0e0e0] dark:bg-[#3c3c3c] mx-1 self-center shrink-0" />
                            )}
                            {/* Effort Tier selector — shown when effortLevels.enabled is true
                                 and the active provider has at least one configured tier.
                                 Replaces the model picker chip and effort pill. */}
                            {useEffortTierMode && selectedEffortTier && onEffortTierChange && effortTierMap && (
                                <EffortTierSelector
                                    workspaceId={attachmentDestinationId ?? browserRoutingRef}
                                    provider={selectedProvider ?? activeProvider}
                                    tiers={effortTierMap}
                                    selectedTier={selectedEffortTier}
                                    onChange={onEffortTierChange}
                                    custom={customModelEffort}
                                    onCustomChange={onCustomModelEffortChange}
                                    models={customModels}
                                    data-testid="follow-up-effort-tier-selector"
                                    mobileTapTarget={true}
                                    compact={isToolbarNarrow}
                                />
                            )}
                            {/* Style chip — how the response is written. Presentation
                                 only; never affects model, effort, tools, or permissions. */}
                            {chatStyle && onChatStyleChange && (
                                <ChatStyleSelector
                                    selectedStyle={chatStyle}
                                    onChange={onChatStyleChange}
                                    data-testid="follow-up-chat-style-selector"
                                    mobileTapTarget={true}
                                    compact={isToolbarNarrow}
                                />
                            )}
                            {/* Model selector chip — shows the active model
                                 (override or session). Hidden when tier mode is active. */}
                            {!useEffortTierMode && modelCommand && (
                                <div className="relative shrink-0" data-testid="model-picker-chip-container">
                                    <button
                                        type="button"
                                        className="ctool inline-flex items-center gap-1 h-8 px-2 lg:h-[22px] lg:px-1.5 rounded-sm text-[11px] text-[#5a5a5a] dark:text-[#cccccc] hover:bg-[#f3f3f3] dark:hover:bg-[#2a2d2e] hover:text-[#1e1e1e] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0078d4]/50 min-w-0 max-w-[40vw] sm:max-w-[180px] transition-colors"
                                        onClick={() => {
                                            if (modelCommand.modelMenuVisible) {
                                                modelCommand.dismissModelMenu();
                                            } else {
                                                modelCommand.showModelMenu();
                                            }
                                        }}
                                        title={modelCommand.modelOverride
                                            ? `Override active: ${modelCommand.modelOverride} (click to change or clear)`
                                            : (sessionModel ? `Session model: ${sessionModel}` : 'Pick a model')}
                                        data-testid="model-picker-chip"
                                        aria-haspopup="listbox"
                                        aria-expanded={modelCommand.modelMenuVisible}
                                        // Keep the full model name as the accessible name in both
                                        // states — when narrow the text label is hidden and only the
                                        // hexagon icon remains, so aria-label carries the name.
                                        aria-label={`Model: ${modelCommand.modelOverride || sessionModel || 'model'}`}
                                    >
                                        <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true" className="shrink-0">
                                            <polygon
                                                points="8,1 14,4.5 14,11.5 8,15 2,11.5 2,4.5"
                                                stroke="currentColor"
                                                strokeWidth="1.2"
                                                strokeLinejoin="round"
                                            />
                                        </svg>
                                        {!isToolbarNarrow && (
                                            <span
                                                data-testid="model-picker-chip-label"
                                                className="truncate font-mono text-[10.5px] font-medium text-[#848484] dark:text-[#999]"
                                            >
                                                {modelCommand.modelOverride || sessionModel || 'model'}
                                            </span>
                                        )}
                                        {/* Mirrors AgentSelectorChip: chevron
                                             only, no inline ✕ clear. The
                                             override is cleared via the "Use
                                             default" entry rendered at the top
                                             of ModelCommandMenu when an
                                             override is set. */}
                                        <svg
                                            width="7" height="7"
                                            viewBox="0 0 8 6"
                                            fill="none"
                                            aria-hidden="true"
                                            className="shrink-0 opacity-60"
                                        >
                                            <path d="M1 1l3 3 3-3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                                        </svg>
                                    </button>
                                    <ModelCommandMenu
                                        models={modelCommand.filteredModels}
                                        filter={modelCommand.modelFilter}
                                        onSelect={(modelId) => {
                                            modelCommand.handleModelSelect(modelId);
                                            richTextRef.current?.focus();
                                        }}
                                        onDismiss={modelCommand.dismissModelMenu}
                                        visible={modelCommand.modelMenuVisible}
                                        highlightIndex={modelCommand.modelHighlightIndex}
                                        currentModelId={modelCommand.modelOverride || sessionModel}
                                        onClearOverride={modelCommand.modelOverride
                                            ? () => modelCommand.setModelOverride(null)
                                            : undefined}
                                    />
                                </div>
                            )}
                            {/* Effort pill — picks the per-turn
                                 `reasoningEffort` sent with this follow-up.
                                 Hidden when the parent has not wired
                                 `onEffortChange` or when tier mode is active. */}
                            {!useEffortTierMode && onEffortChange && (
                                <EffortPillSelector
                                    value={effortOverride}
                                    onChange={onEffortChange}
                                    options={effortOptions}
                                    disabled={effortDisabled}
                                    disabledTitle="This model does not support reasoning effort selection"
                                    className="ml-0.5"
                                />
                            )}
                            {/* Flexible middle — hosts the live metadata (cwd +
                                 context-window fuel gauge) right-aligned. Its
                                 flex-basis is 0 so the wrapping algorithm sees a
                                 zero hypothetical size: the meta strip can never
                                 push the toolbar onto a second line. It grows
                                 into the free space and shrinks by truncating
                                 the cwd path (min-w-0 chain). Because basis-0
                                 makes its width equal the toolbar's free space
                                 regardless of content, it doubles as an
                                 inline-size @container: the strip's fixed-width
                                 pieces (ctx gauge, cwd chip) collapse or hide via
                                 container queries when the free space can't fit them —
                                 they must never overlap the tools/send zone.
                                 The numeric ctx percentage remains visible until
                                 even its compact 44px footprint cannot fit. */}
                            <div
                                className="flex-1 basis-0 min-w-0 [container-type:inline-size] flex items-center justify-end"
                                data-testid="chat-toolbar-flex-middle"
                            >
                                <div className="flex items-center min-w-0">
                                    {/* Fit gate: compact context usage is ~44px of
                                         unshrinkable content. Below that free space
                                         the strip hides rather than bleeding over
                                         the tools/send zone. */}
                                    <div
                                        className="flex items-center min-w-0 [@container_(max-width:43px)]:hidden"
                                        data-testid="chat-toolbar-meta-fit-gate"
                                    >
                                        <ComposerMetaStrip
                                            className="mx-1"
                                            compact={isToolbarNarrow}
                                            workingDirectory={workingDirectory}
                                            sessionTokenLimit={sessionTokenLimit}
                                            sessionCurrentTokens={sessionCurrentTokens}
                                            sessionModel={sessionModel}
                                            sessionSystemTokens={sessionSystemTokens}
                                            sessionToolTokens={sessionToolTokens}
                                            sessionConversationTokens={sessionConversationTokens}
                                            autoCompact={contextAutoCompact}
                                        />
                                    </div>
                                </div>
                            </div>
                            {/* Tools zone — slash/attach live on the
                                 right of the flexible middle (matches the OpenDesign
                                 composer ordering: mode · model · tools · send).
                                 On mobile/tablet (≤1023px) or a container-tight pane
                                 these collapse into a single overflow ("⋯") menu so
                                 the toolbar stays on one row; otherwise they render
                                 inline. */}
                            <div ref={toolsMenuRef} className={cn('relative shrink-0', !isToolbarTight && 'lg:hidden')} data-testid="chat-toolbar-overflow">
                                <button
                                    type="button"
                                    className="ctool inline-flex items-center justify-center h-8 w-8 lg:h-[22px] lg:w-[22px] rounded-sm text-[#5a5a5a] dark:text-[#999999] hover:bg-[#f3f3f3] dark:hover:bg-[#2a2d2e] hover:text-[#1e1e1e] dark:hover:text-[#cccccc] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0078d4]/50 transition-colors"
                                    onClick={() => setToolsMenuOpen(o => !o)}
                                    aria-label="More actions"
                                    title="More actions (slash, attach)"
                                    aria-haspopup="menu"
                                    aria-expanded={toolsMenuOpen}
                                    data-testid="chat-toolbar-overflow-btn"
                                >
                                    <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                                        <circle cx="3" cy="8" r="1.4" />
                                        <circle cx="8" cy="8" r="1.4" />
                                        <circle cx="13" cy="8" r="1.4" />
                                    </svg>
                                </button>
                                {toolsMenuOpen && (
                                    <div
                                        className="absolute bottom-full mb-1 right-0 z-[10000] min-w-[160px] py-0.5 rounded-md shadow-lg bg-white dark:bg-[#252526] border border-[#e0e0e0] dark:border-[#3c3c3c]"
                                        role="menu"
                                        aria-label="More composer actions"
                                        data-testid="chat-toolbar-overflow-menu"
                                    >
                                        <button
                                            type="button"
                                            role="menuitem"
                                            className="w-full flex items-center gap-2 px-2.5 py-2 text-left text-[12px] text-[#1e1e1e] dark:text-[#cccccc] hover:bg-[#f3f3f3] dark:hover:bg-[#2a2d2e] cursor-pointer"
                                            onClick={() => { focusInputAndInsertSlash(); setToolsMenuOpen(false); }}
                                            data-testid="chat-toolbar-overflow-slash"
                                        >
                                            <span aria-hidden="true" className="font-mono text-[12px] w-4 text-center text-[#848484]">/</span>
                                            Slash command
                                        </button>
                                        <button
                                            type="button"
                                            role="menuitem"
                                            disabled={inputDisabled}
                                            className="w-full flex items-center gap-2 px-2.5 py-2 text-left text-[12px] text-[#1e1e1e] dark:text-[#cccccc] hover:bg-[#f3f3f3] dark:hover:bg-[#2a2d2e] disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                                            onClick={() => { fileInputRef.current?.click(); setToolsMenuOpen(false); }}
                                            data-testid="chat-toolbar-overflow-attach"
                                        >
                                            <span aria-hidden="true" className="w-4 text-center text-[#848484]">＋</span>
                                            Attach files
                                        </button>
                                    </div>
                                )}
                            </div>
                            {/* Inline tool buttons — desktop only, and only while
                                 the pane isn't container-tight (tight panes use the
                                 overflow menu above instead). */}
                            {!isToolbarTight && <>
                            <button
                                type="button"
                                className="ctool shrink-0 hidden lg:inline-flex items-center gap-0.5 h-[22px] px-1.5 rounded-sm text-[11px] text-[#5a5a5a] dark:text-[#999999] hover:bg-[#f3f3f3] dark:hover:bg-[#2a2d2e] hover:text-[#1e1e1e] dark:hover:text-[#cccccc] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0078d4]/50 transition-colors"
                                onClick={focusInputAndInsertSlash}
                                aria-label="Insert slash command"
                                title="Insert slash command (/)"
                                data-testid="chat-toolbar-slash-btn"
                            >
                                <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                                    <path d="M6 13l4-10" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                                </svg>
                                <span aria-hidden="true" className="font-mono text-[9px] text-[#848484]">/</span>
                            </button>
                            <button
                                type="button"
                                disabled={inputDisabled}
                                onClick={() => fileInputRef.current?.click()}
                                className="ctool shrink-0 hidden lg:inline-flex items-center justify-center h-[22px] w-[22px] rounded-sm text-[#5a5a5a] dark:text-[#999999] hover:bg-[#f3f3f3] dark:hover:bg-[#2a2d2e] hover:text-[#1e1e1e] dark:hover:text-[#cccccc] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0078d4]/50 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                                data-testid="follow-up-attach-btn"
                                aria-label="Attach file"
                                title="Attach files"
                            >
                                <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                                    <path
                                        d="M10.5 4.5 5 10a2 2 0 0 0 2.83 2.83L13 7.66a3.5 3.5 0 0 0-4.95-4.95L3 7.76"
                                        stroke="currentColor"
                                        strokeWidth="1.2"
                                        strokeLinecap="round"
                                        strokeLinejoin="round"
                                    />
                                </svg>
                            </button>
                            <VoiceDictationButton
                                disabled={inputDisabled}
                                testIdPrefix="follow-up"
                                onTranscript={(text) => setFollowUpInput(appendDictation(followUpInputRef.current, text))}
                            />
                            </>}
                            <span aria-hidden="true" data-testid="chat-toolbar-divider-send" className="inline-block w-px h-[14px] bg-[#e0e0e0] dark:bg-[#3c3c3c] mx-1 self-center shrink-0" />
                            <WarmIndicatorDot status={warmStatus} className="mr-1 self-center" />
                            {isActiveGeneration && deliveryModeHint}
                            {isActiveGeneration ? stopButton : (
                                <QueueFollowUpButton
                                    disabled={inputDisabled || sending || pendingContextReads > 0}
                                    ctrlHeld={modHeld}
                                    onSend={(dm) => { void onSend(undefined, dm); }}
                                    label={selectedMode === 'ralph' ? 'Promote to Ralph' : 'Send'}
                                    mobileTapTarget={true}
                                    iconOnly={isToolbarMinimal}
                                />
                            )}
                        </div>
                        <ProviderSwitchConfirmDialog
                            source={currentProvider}
                            target={providerSwitchTarget}
                            onConfirm={confirmProviderSwitch}
                            onCancel={cancelProviderSwitch}
                        />
                        <SlashCommandMenu
                            skills={skills}
                            filter={slashCommands.menuFilter}
                            onSelect={handleSlashSelect}
                            onDismiss={slashCommands.dismissMenu}
                            visible={slashCommands.menuVisible}
                            highlightIndex={slashCommands.highlightIndex}
                        />
                        <RepoMentionMenu
                            members={repoMentions.filteredMembers}
                            onSelect={handleRepoMentionSelect}
                            onDismiss={repoMentions.dismissMenu}
                            visible={repoMentions.menuVisible}
                            highlightIndex={repoMentions.highlightIndex}
                        />
                        <FileMentionMenu
                            results={fileMentions.results}
                            onSelect={handleFileMentionSelect}
                            onDismiss={fileMentions.dismissMenu}
                            visible={fileMentions.menuVisible}
                            highlightIndex={fileMentions.highlightIndex}
                        />
                    </div>
                </div>
        </div>
    );
}
