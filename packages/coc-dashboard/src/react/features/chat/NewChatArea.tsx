/**
 * NewChatArea — empty-state chat component shown when no task is selected
 * on the Activity tab. Lets the user type a message and start a new conversation.
 *
 * Visual layout matches the FollowUpInputArea redesign: a horizontal mode
 * pill row above an input card whose bottom toolbar holds the model picker,
 * inline tool buttons, and the "Send" button.
 */

import type { BrowserDemoOwner } from '../../shared/file-path/browser-bridge';
import { BrowserAnnotationChips } from '../../shared/file-path/BrowserAnnotationChips';
import { acknowledgeBrowserAnnotationChips, buildBrowserAnnotationAttachments, formatBrowserAnnotationChips,
    getBrowserAnnotationChips, newChatBrowserAnnotationOwner, useBrowserAnnotationChips, usePublishBrowserAnnotationSend } from '../../shared/file-path/browser-annotation-chips';

import { useEffect, useMemo, useRef, useState } from 'react';
import { SentinelTargetInput } from './SentinelTargetInput';
import { validateSentinelTargetSend } from './sentinelTargetDiscovery';
import { targetSpans } from '@plusplusoneplusplus/coc-client';
import { getCocClientFor } from '../../api/cocClient';
import type { RichTextInputHandle } from '../../shared/RichTextInput';
import { AttachmentPreviews } from '../../ui/AttachmentPreviews';
import { cn } from '../../ui/cn';
import { MODE_BORDER_COLORS, cycleMode, normalizeChatMode } from '../../repos/modeConfig';
import type { ChatMode } from '../../repos/modeConfig';
import { useQueue } from '../../contexts/QueueContext';
import { useApp } from '../../contexts/AppContext';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { useCocClient, useResolveCloneBaseUrl } from '../../repos/cloneRouting';
import { useFileAttachments } from './hooks/useFileAttachments';
import { useDesktopScreenshotAttach } from './hooks/useDesktopScreenshotAttach';
import { isQueueProcessId, toQueueProcessId } from '../../utils/queue-process-id';
import { useModels } from '../../hooks/useModels';
import { useDefaultModelForMode } from '../../hooks/useDefaultModelForMode';
import { useRepoPreferences } from '../../hooks/preferences/useRepoPreferences';
import { patchRepoPreferences } from '../../api/repoPreferences';
import { useSlashCommands } from './hooks/useSlashCommands';
import { useModelCommand, selectPickableModels } from './hooks/useModelCommand';
import { SlashCommandMenu, getMetaSkillItems, mergeSkillsWithMeta, type SkillItem } from './SlashCommandMenu';
import { useBrowserToolEnabled } from './hooks/useBrowserMode';
import { BrowserModePill } from './BrowserModePill';
import { ModelCommandMenu } from './ModelCommandMenu';
import { RepoMentionMenu, repoMentionText } from './RepoMentionMenu';
import { useRepoMentions } from './hooks/useRepoMentions';
import { useRepoMentionEntries } from './hooks/useRepoMentionEntries';
import { FileMentionMenu } from './FileMentionMenu';
import { useFileMentions } from './hooks/useFileMentions';
import { useFileMentionRepos } from './hooks/useFileMentionRepos';
import { isRepoGroupWorkspaceId } from '../../repos/virtualWorkspaceIds';
import { useRepoGroupMembers } from '../../repos/useRepoGroupMembers';
import { ModePillSelector, getVisibleModePillOptions } from './ModePillSelector';
import { EffortPillSelector, buildEffortOptionsForModel } from './EffortPillSelector';
import type { EffortLevel } from './EffortPillSelector';
import { useOnboardingPreferences } from '../../hooks/useOnboardingPreferences';
import { usePromptAutocomplete } from '../../hooks/usePromptAutocomplete';
import { usePromptAutocompleteEnabled } from '../../hooks/usePromptAutocompleteEnabled';
import { mergeGhostSources, useWordHint } from '../../hooks/useWordHint';
import { VoiceDictationButton } from './voice/VoiceDictationButton';
import { appendDictation } from './voice/wav-encoder';
import { useComposerWordHintEnabled } from '../../hooks/feature-flags/useComposerWordHintEnabled';
import { useChatPromptHistory } from '../../hooks/useChatPromptHistory';
import { isRalphEnabled, isRalphMultiAgentGrillEnabled, isForEachEnabled, isMapReduceEnabled, isSentinelEnabled, isCanvasEnabled, isCronEnabled, isEffortLevelsEnabled, isSessionContextAttachmentsEnabled, getDefaultChatStyle } from '../../utils/config';
import { useProviderEffortTiers } from '../../hooks/useProviderEffortTiers';
import type { EffortTierKey } from '../../hooks/useProviderEffortTiers';
import { EffortTierSelector } from './EffortTierSelector';
import type { CustomModelEffort } from './EffortTierSelector';
import { ChatStyleSelector } from './ChatStyleSelector';
import type { ChatStyle } from '@plusplusoneplusplus/coc-client';
import { useChatStyleSelectorEnabled } from '../../hooks/feature-flags/useChatStyleSelectorEnabled';
import { resolveEffortTier, resolveEffectiveTier } from '../../utils/resolveEffortTier';
import { getDraft, setDraft, clearDraft, newChatDraftKey } from './hooks/useDraftStore';
import { saveAttachmentDraft, loadAttachmentDraft, clearAttachmentDraft } from './hooks/attachmentDraftStore';
import { useAgentProviders } from '../../hooks/useAgentProviders';
import { AgentSelectorChip } from './AgentSelectorChip';
import type { ChatProvider } from './AgentSelectorChip';
import { useProviderReasoningEfforts } from '../../hooks/useProviderReasoningEfforts';
import { deriveEffort } from '../../utils/effortUtils';
import {
    AUTO_EFFORT_TIER_MAP,
    getAgentSelectorProviders,
    getConcreteProviderForClientHooks,
    getSelectableComposerDefaultProvider,
    isChatProvider,
    isSelectableProvider,
    mergeAutoProviderRoutingContext,
    shouldSendProviderOverride,
} from '../../utils/providerSelection';
import {
    cycleChatProvider,
    cycleConfiguredEffortTier,
    cycleReasoningEffort,
    getComposerArrowCycleDirection,
    isEffortCycleShortcut,
    isProviderCycleShortcut,
} from '../../utils/composerKeyboardShortcuts';
import { RalphLaunchDialog } from '../../shared/RalphLaunchDialog';
import type { ResolvedModalJobAiSelection } from '../../shared/ModalJobAiControls';
import { buildRalphGrillingSubmission } from '@plusplusoneplusplus/coc-client';
import type { RalphGrillSetup } from '@plusplusoneplusplus/coc-client';
import { RalphGrillSetupPanel } from './RalphGrillSetupPanel';
import { AttachedContextPreviews } from '../../ui/AttachedContextPreviews';
import { formatAttachedContext, useAttachedContext } from './hooks/useAttachedContext';
import { useCommitContextOwner } from './gitCommitContext';
import type { AttachmentPayload } from '../../types/attachments';
import {
    buildFilePathInsertion,
    dataTransferHasAnyData,
    dataTransferHasFilePath,
    dataTransferHasOsFileDrag,
    dataTransferHasSessionContext,
    getPayloadLogicalKey,
    readFilePathDragPayload,
    readOsFileDropPaths,
    readSessionContextDropPayload,
    useConversationRetrievalCapability,
    validateSessionContextAttachmentsForSend,
    validateSessionContextDrop,
} from './sessionContextDrop';
import { findComposerEditable, textOffsetFromPoint } from './filePathDropCaret';
import {
    DIFF_SELECTION_CONTEXT_DRAG_KIND,
    FILE_SELECTION_CONTEXT_KIND,
    GIT_COMMIT_CONTEXT_DRAG_KIND,
    RALPH_SESSION_CONTEXT_DRAG_KIND,
    SESSION_CONTEXT_DRAG_KIND,
    type SessionContextAttachmentDragPayload,
} from './sessionContextDrag';
import { isContextComposerVisible } from './activeChatAttach';
import { drainNewChatSeedContext, subscribeNewChatSeedContext } from './newChatSeedContext';
import { useContainerWidth } from './hooks/useContainerWidth';
import { useUnifiedPanelHost } from '../repo-detail/unified-right-panel/unifiedPanelHost';
import { queueJobHash } from '../../queue/queueJobRoute';
import { resolveCloneRoute } from '../../repos/cloneRegistry';
import { useWorkspaceOwner } from '../../repos/workspaceOwnerContext';
import { inheritDraftPanelTabs } from '../repo-detail/unified-right-panel/unifiedPanelOpen';

export interface NewChatAreaProps {
    workspaceId?: string;
    /** Clone-qualified identity of the active repository. */
    sourceSelectionId?: string;
    onBack?: () => void;
}

/**
 * Modes the Style chip covers: the ordinary conversational surfaces. Ralph,
 * workflows, and the other structured-output flows already have stronger output
 * contracts, so they receive no style instruction.
 */
function isChatStyleSupportedMode(mode: string): boolean {
    return mode === 'ask' || mode === 'autopilot';
}

export interface InitialChatComposerSubmission {
    mode: string;
    prompt: string;
    workspaceId?: string;
    workingDirectory?: string;
    context?: Record<string, unknown>;
    attachments?: AttachmentPayload[];
    provider?: ChatProvider;
    model?: string;
    reasoningEffort?: EffortLevel;
    config?: { effortTier?: EffortTierKey; customModelEffort?: true };
    /**
     * How the response should be written. Only sent when the owning server
     * enables the Style chip and the mode is Ask or Autopilot; every adapter
     * that rebuilds the enqueue payload must forward it. `'default'` is a real
     * value — it tells the server the user is on Default, which injects nothing.
     */
    chatStyle?: ChatStyle;
}

export type InitialChatComposerSettingsLayout = 'full' | 'compact' | 'responsive';

export interface InitialChatComposerProps {
    workspaceId?: string;
    /** Clone-qualified identity used by direct Ralph launches. */
    sourceSelectionId?: string;
    /** Optional source clone URL for standalone/pop-out callers. */
    sourceBaseUrl?: string;
    /** Activity owner whose buffered new-chat context this composer may consume. */
    newChatSeedDestinationId?: string;
    workspaceRoot?: string;
    onBack?: () => void;
    onSubmit: (submission: InitialChatComposerSubmission) => Promise<string | null | void>;
    onSubmitted?: (taskId: string | null, workspaceId?: string, selectionId?: string) => Promise<void> | void;
    heroTitle?: string;
    heroDescription?: string;
    /**
     * Icon shown in the empty-state hero, above the title and description. Lets an
     * adapter keep its own empty-state identity (e.g. the Notes robot) while still
     * using the shared composer. Omit for the default 💬.
     */
    heroIcon?: React.ReactNode;
    placeholder?: string;
    testIdPrefix?: string;
    draftKey?: string;
    sourceLabel?: string;
    enableRalphDirectGoal?: boolean;
    settingsLayout?: InitialChatComposerSettingsLayout;
    /**
     * Restricts the selectable chat modes. When provided, only these modes are
     * offered in the mode pills and the compact settings editor, and a restored
     * draft whose mode is not in this set falls back to Ask. This is the generic
     * extension point adapters (e.g. Notes) use to pin the composer to Ask +
     * Autopilot without the shared component branching on any feature.
     * Pass a stable (module-level) reference. Omit to show every
     * surface-visible, feature-enabled mode.
     */
    allowedModes?: readonly ChatMode[];
    /**
     * Text automatically prepended to the submitted prompt, ahead of any
     * attached-context blocks and the typed input. When non-empty it counts as
     * sendable content, so Send stays enabled with an empty text box and no
     * attachments. It is consumed once and cleared via {@link onClearPendingPrefix}
     * only after a successful submission — a flush or create failure leaves it and
     * the typed input intact. Modeled on the active-chat (ChatDetail) pending-prefix
     * behavior; the Notes adapter uses it to carry selected-text references without
     * the shared composer branching on any feature. Omit for the default behavior.
     */
    pendingPrefix?: string;
    /** Called after a successful submission has consumed {@link pendingPrefix}. */
    onClearPendingPrefix?: () => void;
    /**
     * Generic node rendered in the input area directly above the composer input
     * card (e.g. removable reference chips). The shared composer only provides the
     * slot and its placement; the adapter owns the content and its interactions.
     * Omit to render nothing there.
     */
    accessoryAboveInput?: React.ReactNode;
    /** Activity's exact workspace/server draft; other initial-composer adapters opt out. */
    browserAnnotationOwner?: BrowserDemoOwner | null;
    /**
     * Optional pre-submit interceptor for the raw typed input. Called with the
     * trimmed text before any flush or submission; return true to signal the input
     * was consumed as a local command (e.g. the Notes /new and /clear reset
     * commands). When it returns true the composer clears only the typed text and
     * its draft and skips submission — pending attachments, attached context, and
     * the pending prefix are intentionally preserved. Return false (or omit) to
     * submit normally. This is the generic submission-adaptation extension point;
     * the shared component never branches on any feature.
     */
    interceptSubmit?: (rawInput: string) => boolean;
}

const PROVIDER_LABELS: Record<ChatProvider, string> = {
    auto: 'Auto',
    copilot: 'Copilot',
    codex: 'Codex',
    claude: 'Claude',
    opencode: 'OpenCode',
    freehand: 'Freehand',
};

const EFFORT_TIER_LABELS: Record<EffortTierKey, string> = {
    'very-low': 'Very Low',
    low: 'Low',
    medium: 'Medium',
    high: 'High',
};

const EFFORT_LEVEL_LABELS: Record<EffortLevel, string> = {
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    xhigh: 'Extra High',
};
const COMPACT_SETTINGS_POPOVER_WIDTH = 360;
const COMPACT_SETTINGS_POPOVER_MIN_CONTAINER_WIDTH = COMPACT_SETTINGS_POPOVER_WIDTH + 24;

function getEffortLabel(effort: EffortLevel | null): string {
    return effort ? EFFORT_LEVEL_LABELS[effort] : 'Auto';
}

export function NewChatArea({ workspaceId, sourceSelectionId, onBack }: NewChatAreaProps) {
    const { dispatch: queueDispatch } = useQueue();
    const { state: appState } = useApp();
    const { updateOnboarding } = useOnboardingPreferences();
    // AC-07: enqueue the new chat onto the selected clone's server.
    const routeId = sourceSelectionId ?? workspaceId;
    const cloneClient = useCocClient(routeId);
    const scopedComposerOwner = useWorkspaceOwner(routeId);
    const panelHost = useUnifiedPanelHost();

    function getSelectedWorkspaceRoot(): string | undefined {
        const ws = appState.workspaces?.find((w: any) => w.id === workspaceId);
        return ws?.rootPath;
    }

    async function handleSubmit(submission: InitialChatComposerSubmission): Promise<string | null> {
        if (resolveCloneRoute(routeId).kind === 'unresolved-remote') {
            throw new Error('The chat workspace is unavailable.');
        }
        const result = await cloneClient.queue.enqueue({
            type: 'chat',
            priority: 'normal',
            payload: {
                kind: 'chat',
                mode: submission.mode as any,
                prompt: submission.prompt,
                workingDirectory: submission.workingDirectory,
                workspaceId: submission.workspaceId,
                ...(submission.context ? { context: submission.context } : {}),
                ...(submission.attachments && submission.attachments.length > 0 ? { attachments: submission.attachments } : {}),
                ...(submission.model ? { model: submission.model } : {}),
                ...(submission.reasoningEffort ? { reasoningEffort: submission.reasoningEffort } : {}),
                ...(submission.chatStyle ? { chatStyle: submission.chatStyle } : {}),
                ...(submission.provider ? { provider: submission.provider } : {}),
            } as any,
            ...(submission.config ? { config: submission.config } : {}),
        });

        const rawId = result.task?.id ?? (result as any).id;
        if (typeof rawId !== 'string' || !rawId) {
            throw new Error('Chat launch did not return a task id');
        }
        return isQueueProcessId(rawId) ? rawId : toQueueProcessId(rawId);
    }

    async function handleSubmitted(processId: string | null, executionWorkspaceId?: string, executionSelectionId?: string) {
        if (processId) {
            const repoId = executionSelectionId ?? (executionWorkspaceId && executionWorkspaceId !== workspaceId
                ? executionWorkspaceId : routeId);
            if (panelHost && panelHost.chatId === null && panelHost.workspaceId === repoId) {
                inheritDraftPanelTabs(panelHost.workspaceId, processId);
            }
            if (repoId) {
                location.hash = queueJobHash(repoId, { id: processId, processId });
            }
            queueDispatch({ type: 'SELECT_QUEUE_TASK', id: processId, repoId });
        }
        if (!appState.onboardingProgress?.hasUsedChat) {
            await updateOnboarding({ hasUsedChat: true }).catch(() => {});
        }
    }

    return (
        <InitialChatComposer
            workspaceId={workspaceId}
            sourceSelectionId={sourceSelectionId}
            browserAnnotationOwner={workspaceId && routeId
                ? newChatBrowserAnnotationOwner(scopedComposerOwner?.workspaceId ?? workspaceId, scopedComposerOwner?.selectionId ?? routeId) : null}
            newChatSeedDestinationId={sourceSelectionId ?? workspaceId}
            workspaceRoot={getSelectedWorkspaceRoot()}
            onBack={onBack}
            onSubmit={handleSubmit}
            onSubmitted={handleSubmitted}
            settingsLayout="responsive"
        />
    );
}

export function InitialChatComposer({
    workspaceId,
    sourceSelectionId,
    sourceBaseUrl,
    newChatSeedDestinationId,
    workspaceRoot,
    onBack,
    onSubmit,
    onSubmitted,
    heroTitle = 'Start a new conversation',
    heroDescription = 'Type a message below to begin',
    heroIcon = '💬',
    placeholder = 'Reply to CoC, or type / for commands...',
    testIdPrefix = 'new-chat',
    draftKey,
    sourceLabel = 'New Chat composer',
    enableRalphDirectGoal = true,
    settingsLayout = 'full',
    allowedModes,
    pendingPrefix,
    onClearPendingPrefix,
    accessoryAboveInput,
    browserAnnotationOwner,
    interceptSubmit,
}: InitialChatComposerProps) {
    const annotationChips = useBrowserAnnotationChips(browserAnnotationOwner);
    const [input, setInput] = useState('');
    const [cursorPos, setCursorPos] = useState(0);
    // False until the editor has reported a caret, so a drop onto a composer
    // that was never focused appends instead of inserting at offset 0.
    const cursorTouchedRef = useRef(false);
    const [selectedMode, setSelectedMode] = useState<ChatMode>('ask');
    const [sending, setSending] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [sessionContextDropError, setSessionContextDropError] = useState<string | null>(null);
    const [sessionContextDragActive, setSessionContextDragActive] = useState(false);
    // Context payloads dropped onto the desktop "+ New chat" button, waiting to
    // be merged into this composer's attached-context (AC-01). Held in state so
    // the merge can retry once conversation-retrieval capability resolves for
    // session/Ralph kinds that need it.
    const [pendingSeedContext, setPendingSeedContext] = useState<{ destinationId: string; payload: SessionContextAttachmentDragPayload }[]>([]);
    const [skills, setSkills] = useState<SkillItem[]>([]);
    const [selectedProvider, setSelectedProvider] = useState<ChatProvider>(() => getSelectableComposerDefaultProvider([]));
    const [effortOverride, setEffortOverride] = useState<EffortLevel | null>(null);
    const [selectedEffortTier, setSelectedEffortTier] = useState<EffortTierKey>('medium');
    // Exact model + effort picked instead of a tier; cleared by a tier pick or provider change.
    const [customModelEffort, setCustomModelEffort] = useState<CustomModelEffort | null>(null);
    // Seeded from the server-wide `features.defaultChatStyle`, read once at
    // mount so an admin change never yanks the chip out from under a composer
    // the user has already touched. There is still no workspace- or user-level
    // style preference, by design.
    const [selectedChatStyle, setSelectedChatStyle] = useState<ChatStyle>(getDefaultChatStyle);
    const [ralphDirectGoalDraft, setRalphDirectGoalDraft] = useState<string | null>(null);
    const [ralphGrillSetup, setRalphGrillSetup] = useState<RalphGrillSetup>({ enabled: true, depth: 'standard', agents: [] });
    const [settingsEditorOpen, setSettingsEditorOpen] = useState(false);
    const composerRootRef = useRef<HTMLDivElement>(null);
    const richTextRef = useRef<RichTextInputHandle>(null);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const settingsEditorRef = useRef<HTMLDivElement>(null);
    const abortControllerRef = useRef<AbortController | null>(null);
    const sessionContextDragDepthRef = useRef(0);
    /** Tracks the (provider, modelId) for which the user last explicitly picked an effort.
     *  When set, prevents auto-derive from overwriting the user's pick for the same model.
     *  Cleared on provider or model change (triggering re-derive for the new model). */
    const userPickedForModelRef = useRef<{ provider: ChatProvider; modelId: string } | null>(null);

    // AC-07: skills + per-repo chat preferences load from the selected clone's server.
    const routeId = sourceSelectionId ?? workspaceId;
    const cloneClient = useCocClient(routeId);
    const scopedComposerOwner = useWorkspaceOwner(routeId);
    const commitContextOwner = useCommitContextOwner(workspaceId, sourceSelectionId);
    // AC-07: the owning clone's remote baseUrl (undefined for a local clone) —
    // threaded into the provider/model/effort hooks so their reads AND their
    // server-scoped config-cache entries route to the clone, never the local origin.
    const cloneBaseUrl = useResolveCloneBaseUrl()(workspaceId);
    const repoPreferences = useRepoPreferences(workspaceId, cloneClient);
    const pickedProviderRef = useRef<{ client: typeof cloneClient; workspaceId: string; provider: ChatProvider } | null>(null);
    useEffect(() => { pickedProviderRef.current = null; }, [workspaceId, cloneClient]);

    // Resolve the Style flag against the server that owns the selected clone, so
    // one server's flag never leaks into a clone owned by another.
    const chatStyleSelectorEnabled = useChatStyleSelectorEnabled(cloneBaseUrl);

    const { attachments, addFromPaste, addFromFileInput, addScreenshotDataUrl, removeAttachment, clearAttachments, restoreAttachments, error: attachmentError, toPayload } = useFileAttachments();
    // AC-04: receive desktop-shell screenshot pushes into this composer's draft.
    useDesktopScreenshotAttach(addScreenshotDataUrl);
    const attachedContext = useAttachedContext();
    const sessionContextAttachmentsEnabled = isSessionContextAttachmentsEnabled();
    const canRetrieveConversations = useConversationRetrievalCapability(workspaceId, sessionContextAttachmentsEnabled);
    const composerWidth = useContainerWidth(composerRootRef);
    // Responsive layout compacts as soon as the composer is no longer `wide`
    // (<700px): the full chip row (provider · mode · model/effort · tools ·
    // send) stops fitting well before the 500px `narrow` tier, and wrapping
    // the toolbar onto a second line is worse than the compact settings chip.
    const effectiveSettingsLayout: Exclude<InitialChatComposerSettingsLayout, 'responsive'> =
        settingsLayout === 'responsive'
            ? (composerWidth.width > 0 && !composerWidth.isWide ? 'compact' : 'full')
            : settingsLayout;
    const compactSettingsEditorPlacement =
        composerWidth.width > 0 && composerWidth.width < COMPACT_SETTINGS_POPOVER_MIN_CONTAINER_WIDTH
            ? 'sheet'
            : 'popover';

    // Agent providers for the agent selector chip
    const { providers: rawAgentProviders, loading: providersLoading } = useAgentProviders(cloneBaseUrl);
    const agentProviders = useMemo(() => getAgentSelectorProviders(rawAgentProviders), [rawAgentProviders]);
    const selectedProviderForClientHooks = getConcreteProviderForClientHooks(selectedProvider);
    const autoProviderSelected = selectedProvider === 'auto';

    // Per-provider, per-model reasoning-effort preferences (from Admin → AI Provider → Models).
    // Used to auto-fill the effort picker when the user changes provider or model.
    const reasoningEfforts = useProviderReasoningEfforts(selectedProviderForClientHooks, cloneBaseUrl);

    // Per-provider effort tier map (from Admin → AI Provider → Effort Tiers).
    // Used when effortLevels.enabled is true to supply model + reasoning effort from a single tier pick.
    const { tiers: providerEffortTierMap, loading: effortTiersLoading } = useProviderEffortTiers(selectedProviderForClientHooks, cloneBaseUrl);
    const hasTiers = !effortTiersLoading && (['low', 'medium', 'high'] as EffortTierKey[]).some(k => !!providerEffortTierMap[k]?.model);
    const useEffortTierMode = autoProviderSelected || (isEffortLevelsEnabled() && hasTiers);
    const effortTierMap = autoProviderSelected ? AUTO_EFFORT_TIER_MAP : providerEffortTierMap;
    const activeCustomModelEffort = useEffortTierMode && !autoProviderSelected ? customModelEffort : null;
    // A custom model belongs to one provider's catalog, so any provider change drops it.
    useEffect(() => { setCustomModelEffort(null); }, [selectedProvider]);

    // Model command support
    const { models: availableModels, loading: modelsLoading } = useModels(selectedProviderForClientHooks, cloneBaseUrl);
    const pickableModels = selectPickableModels(availableModels);
    const cronEnabled = isCronEnabled();
    const canvasEnabled = isCanvasEnabled();
    const browserEnabled = useBrowserToolEnabled(workspaceId);
    const slashCommandFeatures = useMemo(() => ({ cronEnabled, canvasEnabled, browserEnabled }), [cronEnabled, canvasEnabled, browserEnabled]);
    const augmentedSkills = useMemo(
        () => mergeSkillsWithMeta(skills, getMetaSkillItems(slashCommandFeatures), slashCommandFeatures),
        [skills, slashCommandFeatures],
    );
    const slashCommands = useSlashCommands(augmentedSkills, slashCommandFeatures);
    const modelCommand = useModelCommand(pickableModels);
    // `#repo_name` mentions: only in a repo-group chat, and only once the
    // group's membership has resolved. Elsewhere `#` is ordinary text.
    const repoMentionsEnabled = isRepoGroupWorkspaceId(workspaceId);
    const repoGroupMembers = useRepoGroupMembers(workspaceId ?? '', cloneBaseUrl, repoMentionsEnabled);
    // Remote servers' repos follow the members, inserted as `#repo@server`.
    const repoMentionEntries = useRepoMentionEntries(repoGroupMembers, workspaceId);
    const repoMentions = useRepoMentions(repoMentionEntries, repoMentionsEnabled);
    // File-path mentions search every repo the chat can see — the group's live
    // members, or the single repo of a plain chat.
    const fileMentionRepos = useFileMentionRepos(workspaceId, repoGroupMembers);
    const fileMentions = useFileMentions(fileMentionRepos, !sending);
    const { effectiveModel: defaultModelId, effectiveModelName: defaultModelLabel } = useDefaultModelForMode(workspaceId, selectedMode, availableModels, selectedProviderForClientHooks, cloneBaseUrl);
    const validModelOverride = useMemo(() => {
        const override = modelCommand.modelOverride;
        if (!override) return null;
        return pickableModels.some(model => model.id === override) ? override : null;
    }, [modelCommand.modelOverride, pickableModels]);

    const modeFeatureFlags = useMemo(
        () => ({
            ralph: isRalphEnabled(),
            'for-each': isForEachEnabled(),
            'map-reduce': isMapReduceEnabled(),
            sentinel: isSentinelEnabled(),
        }),
        [],
    );
    // Stable content key so an inline `allowedModes` array from a caller does
    // not churn the mode-option memos on every render — and, through
    // `visibleModes`, spuriously re-fire the draft-restore effect below.
    const allowedModesKey = allowedModes ? allowedModes.join(',') : undefined;
    const modePillOptions = useMemo(
        () => getVisibleModePillOptions({
            surface: 'new-chat',
            category: 'primary',
            featureFlags: modeFeatureFlags,
            allowedModes,
        }),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [modeFeatureFlags, allowedModesKey],
    );
    const workflowModeOptions = useMemo(
        () => getVisibleModePillOptions({
            surface: 'new-chat',
            category: 'workflow',
            featureFlags: modeFeatureFlags,
            allowedModes,
        }),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [modeFeatureFlags, allowedModesKey],
    );
    const visibleModes = useMemo(
        () => [...modePillOptions, ...workflowModeOptions].map(opt => opt.value),
        [modePillOptions, workflowModeOptions],
    );
    const activeModeLabel = useMemo(
        () => [...modePillOptions, ...workflowModeOptions].find(opt => opt.value === selectedMode)?.label ?? selectedMode,
        [modePillOptions, selectedMode, workflowModeOptions],
    );
    const compactSettingsLabel = [
        PROVIDER_LABELS[selectedProvider],
        activeModeLabel,
        activeCustomModelEffort ? activeCustomModelEffort.model
            : useEffortTierMode ? EFFORT_TIER_LABELS[selectedEffortTier] : getEffortLabel(effortOverride),
    ].join(' · ');

    useEffect(() => {
        if (!settingsEditorOpen) return;
        const closeEditor = () => {
            setSettingsEditorOpen(false);
            if (modelCommand.modelMenuVisible) {
                modelCommand.dismissModelMenu();
            }
        };
        const handleMouseDown = (event: MouseEvent) => {
            // The provider and effort menus are portaled to document.body; a press
            // there is still inside the editor, and closing would drop the pick.
            if ((event.target as Element | null)?.closest?.('[data-testid="agent-selector-menu"], [data-testid="effort-tier-menu"]')) return;
            if (settingsEditorRef.current && !settingsEditorRef.current.contains(event.target as Node)) {
                closeEditor();
            }
        };
        const handleKeyDown = (event: globalThis.KeyboardEvent) => {
            if (event.key === 'Escape') {
                closeEditor();
            }
        };
        document.addEventListener('mousedown', handleMouseDown);
        document.addEventListener('keydown', handleKeyDown);
        return () => {
            document.removeEventListener('mousedown', handleMouseDown);
            document.removeEventListener('keydown', handleKeyDown);
        };
    }, [modelCommand.dismissModelMenu, modelCommand.modelMenuVisible, settingsEditorOpen]);

    useEffect(() => {
        if (effectiveSettingsLayout === 'compact' || !settingsEditorOpen) return;
        setSettingsEditorOpen(false);
        if (modelCommand.modelMenuVisible) {
            modelCommand.dismissModelMenu();
        }
    }, [effectiveSettingsLayout, modelCommand.dismissModelMenu, modelCommand.modelMenuVisible, settingsEditorOpen]);

    // Restore draft from localStorage on mount / workspace switch.
    // effortOverride is intentionally NOT restored from the draft — it is
    // always re-derived from the current provider/model preferences so that
    // Admin → AI Provider settings updated since the last draft take effect.
    const draftStorageKey = useMemo(() => draftKey ?? newChatDraftKey(scopedComposerOwner?.selectionId ?? routeId), [draftKey, routeId, scopedComposerOwner?.selectionId]);
    useEffect(() => {
        const draft = getDraft(draftStorageKey);
        if (draft) {
            setInput(draft.text);
            setCursorPos(draft.text.length);
            richTextRef.current?.setValue(draft.text, draft.text.length);
            const draftMode = normalizeChatMode(draft.mode);
            if (draftMode) {
                setSelectedMode(visibleModes.includes(draftMode) ? draftMode : 'ask');
            }
            if (draft.modelOverride) {
                modelCommand.setModelOverride(draft.modelOverride);
            }
            // effortOverride is NOT restored — auto-derive handles it
        } else {
            setInput('');
            setCursorPos(0);
            setSelectedMode('ask');
        }
    }, [draftStorageKey, visibleModes]); // eslint-disable-line react-hooks/exhaustive-deps

    // Persist composer attachments to a per-tab sidecar (sessionStorage) keyed by
    // the same draft key as the text draft, so pasted images and other files
    // survive in-SPA navigation (workspace switch, opening another chat, leaving
    // and returning). This mirrors the text-draft restore/save effects above;
    // ephemeral React state alone would lose them on unmount.
    const prevAttachmentDraftKeyRef = useRef<string | null>(null);
    const skipNextAttachmentSaveRef = useRef(false);
    useEffect(() => {
        const restored = loadAttachmentDraft(draftStorageKey);
        if (restored && restored.length > 0) {
            restoreAttachments(restored);
        } else if (
            prevAttachmentDraftKeyRef.current !== null
            && prevAttachmentDraftKeyRef.current !== draftStorageKey
        ) {
            // Switched to a key with no saved attachments — drop the prior key's
            // attachments so each draft scope shows only its own (matches the
            // text-draft reset above). Skipped on first mount, where state is
            // already empty, to avoid spurious clears.
            clearAttachments();
        }
        prevAttachmentDraftKeyRef.current = draftStorageKey;
        // The save effect below runs immediately after this one in the same
        // commit with the pre-restore attachments; skip that echo so it does not
        // clobber the freshly restored (or intentionally retained) sidecar.
        skipNextAttachmentSaveRef.current = true;
    }, [draftStorageKey]); // eslint-disable-line react-hooks/exhaustive-deps

    useEffect(() => {
        if (skipNextAttachmentSaveRef.current) {
            skipNextAttachmentSaveRef.current = false;
            return;
        }
        saveAttachmentDraft(draftStorageKey, attachments);
    }, [attachments, draftStorageKey]);

    // Restore last-picked effort tier from localStorage on mount / workspace switch.
    useEffect(() => {
        const key = `coc:effort-tier:${workspaceId ?? 'default'}`;
        const stored = localStorage.getItem(key);
        if (stored === 'low' || stored === 'medium' || stored === 'high') {
            setSelectedEffortTier(stored);
        } else {
            setSelectedEffortTier('medium');
        }
    }, [workspaceId]);

    // When the selected tier becomes unconfigured (e.g., admin removed it), fall back
    // to the first available configured tier so the composer stays functional.
    useEffect(() => {
        if (!useEffortTierMode) return;
        const effective = resolveEffectiveTier(selectedEffortTier, effortTierMap);
        if (effective !== selectedEffortTier) {
            setSelectedEffortTier(effective);
        }
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [useEffortTierMode, effortTierMap]);

    // Persist draft to localStorage on input/mode/model changes (debounced)
    const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    useEffect(() => {
        if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
        saveTimerRef.current = setTimeout(() => {
            setDraft(draftStorageKey, input, selectedMode, modelCommand.modelOverride, effortOverride);
        }, 300);
        return () => { if (saveTimerRef.current) clearTimeout(saveTimerRef.current); };
    }, [draftStorageKey, input, selectedMode, modelCommand.modelOverride, effortOverride]);

    // Fetch skills when workspaceId changes
    useEffect(() => {
        setSkills([]);
        if (!workspaceId) return;
        cloneClient.skills.listAllWorkspace(workspaceId)
            .then((data: any) => {
                if (data?.merged && Array.isArray(data.merged)) {
                    setSkills(data.merged);
                } else if (data?.skills && Array.isArray(data.skills)) {
                    setSkills(data.skills);
                }
            })
            .catch(() => { /* ignore */ });
    }, [workspaceId, cloneClient]);

    const getSelectableDefaultProvider = () => {
        return getSelectableComposerDefaultProvider(agentProviders);
    };

    // Load last-used provider preference for this workspace on mount / workspace switch.
    // Falls back to the configured default provider when unset, disabled, or unavailable.
    useEffect(() => {
        const fallbackProvider = getSelectableDefaultProvider();
        const picked = pickedProviderRef.current;
        const last = picked?.client === cloneClient && picked.workspaceId === workspaceId
            ? picked.provider
            : repoPreferences?.lastChatProvider;
        setSelectedProvider(isChatProvider(last) && isSelectableProvider(last, agentProviders) ? last : fallbackProvider);
    }, [workspaceId, agentProviders, cloneClient, repoPreferences]);

    // When agentProviders load and selected provider becomes unavailable, fall back to the default provider.
    useEffect(() => {
        if (!isSelectableProvider(selectedProvider, agentProviders)) {
            setSelectedProvider(getSelectableDefaultProvider());
        }
    }, [agentProviders, selectedProvider]);

    // Keep model overrides scoped to the selected provider catalog. While a
    // provider's models are loading, the override is hidden and omitted from
    // sends; once loading settles, invalid overrides are cleared from state.
    useEffect(() => {
        if (autoProviderSelected) {
            if (modelCommand.modelOverride) {
                modelCommand.setModelOverride(null);
            }
            return;
        }
        if (modelsLoading || !modelCommand.modelOverride) return;
        if (!validModelOverride) {
            modelCommand.setModelOverride(null);
        }
    }, [autoProviderSelected, modelsLoading, modelCommand.modelOverride, modelCommand.setModelOverride, validModelOverride]);

    // Derive effort options from the currently effective model's supported efforts.
    const effectiveModelId = validModelOverride ?? defaultModelId;
    const effectiveModelInfo = availableModels.find(m => m.id === effectiveModelId);
    const effortOptions = buildEffortOptionsForModel(effectiveModelInfo?.supportedReasoningEfforts);
    // Disable the effort picker when the model's capabilities explicitly report no reasoning support.
    const effortPickerDisabled = Boolean(effectiveModelInfo && effectiveModelInfo.capabilities?.supports.reasoningEffort === false);

    // Auto-derive the effort override whenever the provider, effective model, or the
    // stored preferences change.  Stable string keys are used in deps so the effect
    // only fires when values actually change, not on every render.
    //
    // If the user has explicitly picked an effort for the current (provider, model)
    // combo (tracked via userPickedForModelRef), their pick is preserved.  Any
    // provider or model change clears the ref and re-derives.
    const _supportedEffortsKey = effectiveModelInfo?.supportedReasoningEfforts?.join(',') ?? '';
    const _capSupportsReasoning = !effectiveModelInfo || effectiveModelInfo.capabilities?.supports.reasoningEffort !== false;
    useEffect(() => {
        if (autoProviderSelected) {
            setEffortOverride(null);
            userPickedForModelRef.current = null;
            return;
        }
        const currentModelId = effectiveModelId ?? '';
        const pick = userPickedForModelRef.current;
        if (pick && pick.provider === selectedProvider && pick.modelId === currentModelId) {
            // User explicitly picked for this (provider, model) — preserve their choice.
            return;
        }
        const preferred = reasoningEfforts[currentModelId];
        const derived = deriveEffort(
            preferred,
            effectiveModelInfo?.supportedReasoningEfforts,
            _capSupportsReasoning,
        );
        setEffortOverride(derived);
        userPickedForModelRef.current = null;
        if (derived !== null) {
            console.debug('[coc-effort-auto-derive]', {
                trigger: pick ? 'model-or-provider-swap' : 'init',
                provider: selectedProvider,
                modelId: currentModelId,
                derivedEffort: derived,
            });
        }
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [autoProviderSelected, selectedProvider, effectiveModelId, reasoningEfforts, _supportedEffortsKey, _capSupportsReasoning]);

    /** Wraps setEffortOverride to record that the user explicitly picked for the
     *  current (provider, model) combo, preventing auto-derive from overwriting. */
    function handleEffortChange(effort: EffortLevel | null) {
        setEffortOverride(effort);
        userPickedForModelRef.current = { provider: selectedProvider, modelId: effectiveModelId ?? '' };
    }

    function handleProviderChange(provider: ChatProvider) {
        setSelectedProvider(provider);
        if (workspaceId) {
            pickedProviderRef.current = { client: cloneClient, workspaceId, provider };
            patchRepoPreferences(cloneClient, workspaceId, { lastChatProvider: provider })
                .catch(() => { /* non-fatal */ });
        }
    }

    function handleChatStyleChange(style: ChatStyle) {
        // Per-send only: the pick is not written to any preference store, so a
        // new chat always starts on Default again.
        setSelectedChatStyle(style);
    }

    function handleEffortTierChange(tier: EffortTierKey) {
        setCustomModelEffort(null);
        setSelectedEffortTier(tier);
        localStorage.setItem(`coc:effort-tier:${workspaceId ?? 'default'}`, tier);
    }

    function handleEffortShortcut(e: React.KeyboardEvent<HTMLElement>): boolean {
        if (!isEffortCycleShortcut(e)) {
            return false;
        }
        if (slashCommands.menuVisible || modelCommand.modelMenuVisible) {
            return false;
        }

        const direction = getComposerArrowCycleDirection(e.key);
        if (direction === null) {
            return false;
        }

        if (useEffortTierMode) {
            const next = cycleConfiguredEffortTier(selectedEffortTier, effortTierMap, direction);
            if (next.changed) {
                handleEffortTierChange(next.value);
            }
            e.preventDefault();
            return true;
        }

        if (!effortPickerDisabled) {
            const next = cycleReasoningEffort(effortOverride, effortOptions, direction);
            if (next.changed) {
                handleEffortChange(next.value);
            }
        }
        e.preventDefault();
        return true;
    }

    function handleProviderShortcut(e: React.KeyboardEvent<HTMLElement>): boolean {
        if (!isProviderCycleShortcut(e)) {
            return false;
        }
        if (slashCommands.menuVisible || modelCommand.modelMenuVisible) {
            return false;
        }

        const direction = getComposerArrowCycleDirection(e.key);
        if (direction === null) {
            return false;
        }

        const next = cycleChatProvider(selectedProvider, agentProviders, direction);
        if (next.changed) {
            handleProviderChange(next.value);
        }
        e.preventDefault();
        return true;
    }

    function getSelectedWorkspaceRoot(): string | undefined {
        return workspaceRoot;
    }

    function resolveComposerAiSelection(): ResolvedModalJobAiSelection {
        if (autoProviderSelected) {
            return { effortTier: selectedEffortTier, autoProviderRouting: true };
        }
        if (activeCustomModelEffort) {
            return {
                ...(shouldSendProviderOverride(selectedProvider) ? { provider: selectedProvider } : {}),
                model: activeCustomModelEffort.model,
                ...(activeCustomModelEffort.reasoningEffort ? { reasoningEffort: activeCustomModelEffort.reasoningEffort } : {}),
            };
        }
        const tierPayload = useEffortTierMode ? resolveEffortTier(selectedEffortTier, effortTierMap) : null;
        const model = useEffortTierMode ? (tierPayload?.model ?? undefined) : (validModelOverride ?? undefined);
        const reasoningEffort = useEffortTierMode
            ? (tierPayload?.reasoningEffort ?? undefined)
            : (effortOverride ?? undefined);
        return {
            ...(shouldSendProviderOverride(selectedProvider) ? { provider: selectedProvider } : {}),
            ...(useEffortTierMode ? { effortTier: selectedEffortTier } : {}),
            ...(model ? { model } : {}),
            ...(reasoningEffort ? { reasoningEffort } : {}),
        };
    }

    /** Task config: the launched tier, or a marker so the chat keeps its custom model for follow-ups. */
    function submissionConfig(resolvedAi: ResolvedModalJobAiSelection): InitialChatComposerSubmission['config'] {
        if (resolvedAi.effortTier) return { effortTier: resolvedAi.effortTier };
        return activeCustomModelEffort ? { customModelEffort: true } : undefined;
    }

    // Inline ghost-text autocomplete (matches FollowUpInputArea + EnqueueDialog).
    const promptAutocompleteEnabled = usePromptAutocompleteEnabled();
    const autocomplete = usePromptAutocomplete({
        text: input,
        cursorPos,
        enabled:
            promptAutocompleteEnabled
            && !sending
            && !slashCommands.menuVisible
            && !modelCommand.modelMenuVisible,
        workspaceId,
        surface: 'queue',
        baseUrl: cloneBaseUrl,
    });
    // Client-side English word hint; the server completion wins when present.
    const composerWordHintEnabled = useComposerWordHintEnabled();
    const wordHint = useWordHint({
        text: input,
        cursorPos,
        enabled:
            composerWordHintEnabled
            && !sending
            && !slashCommands.menuVisible
            && !modelCommand.modelMenuVisible,
    });
    const ghost = mergeGhostSources(input, autocomplete, wordHint);

    // Bash-style up/down history navigation through past initial prompts.
    const promptHistory = useChatPromptHistory({
        workspaceId,
        value: input,
        cursorPos,
        enabled: !sending,
        baseUrl: cloneBaseUrl,
        setValue: (next) => {
            setInput(next);
            setCursorPos(next.length);
            richTextRef.current?.setValue(next, next.length);
        },
    });

    // A launch owns only the composer/page that admitted it. Hash history also
    // revokes responses after an away-and-back excursion.
    const submissionScope = useMemo(() => ({ active: true }), [workspaceId, sourceSelectionId, draftStorageKey, cloneBaseUrl, sourceBaseUrl]);
    const navigationVersion = useRef(0);
    const ralphSubmissionCurrent = useRef<(() => boolean) | null>(null);
    const isRalphSubmissionCurrent = ralphSubmissionCurrent.current;
    const sendInFlight = useRef(false);
    useEffect(() => {
        submissionScope.active = true;
        const invalidate = () => { navigationVersion.current += 1; };
        window.addEventListener('hashchange', invalidate);
        return () => {
            submissionScope.active = false;
            window.removeEventListener('hashchange', invalidate);
        };
    }, [submissionScope]);

    function captureSubmissionOwner() {
        const hash = location.hash;
        const version = navigationVersion.current;
        return () => submissionScope.active && location.hash === hash && navigationVersion.current === version;
    }

    usePublishBrowserAnnotationSend(browserAnnotationOwner ?? null, async chip => {
        if (!workspaceId || sending || sendInFlight.current || ralphDirectGoalDraft !== null
            || selectedMode === 'ralph' || selectedMode === 'for-each' || selectedMode === 'map-reduce'
            || (!sourceBaseUrl && !scopedComposerOwner && resolveCloneRoute(routeId).kind === 'unresolved-remote')) {
            throw new Error('Sending is unavailable in this composer. The annotation remains queued.');
        }
        // This standalone launch leaves the draft and its destination in view.
        // It must not invoke the post-submit callback that navigates away.
        const isCurrent = captureSubmissionOwner();
        sendInFlight.current = true;
        setSending(true);
        setError(null);
        try {
            const resolvedAi = resolveComposerAiSelection();
            const context = mergeAutoProviderRoutingContext(resolvedAi);
            await onSubmit({
                mode: selectedMode,
                prompt: formatBrowserAnnotationChips([chip]),
                workingDirectory: getSelectedWorkspaceRoot(),
                workspaceId,
                attachments: buildBrowserAnnotationAttachments([chip], 0),
                ...(context ? { context } : {}),
                ...(resolvedAi.model ? { model: resolvedAi.model } : {}),
                ...(resolvedAi.reasoningEffort ? { reasoningEffort: resolvedAi.reasoningEffort } : {}),
                ...(resolvedAi.provider ? { provider: resolvedAi.provider } : {}),
                ...(submissionConfig(resolvedAi) ? { config: submissionConfig(resolvedAi) } : {}),
                ...(chatStyleSelectorEnabled && isChatStyleSupportedMode(selectedMode) ? { chatStyle: selectedChatStyle } : {}),
            });
            // Acceptance consumes only this exact snapshot, even after unmount.
            try { await acknowledgeBrowserAnnotationChips([chip]); }
            catch (err) {
                if (isCurrent()) setError(getSpaCocClientErrorMessage(err, 'Message sent, but could not remove annotation pins.'));
            }
        } catch (err) {
            if (isCurrent()) setError(getSpaCocClientErrorMessage(err, 'Failed to create task'));
            throw err;
        } finally {
            sendInFlight.current = false;
            setSending(false);
        }
    });

    async function handleSend() {
        const annotationSnapshot = getBrowserAnnotationChips(browserAnnotationOwner);
        const trimmed = input.trim();
        const contextItems = attachedContext.getItems();
        if ((!trimmed && attachments.length === 0 && contextItems.length === 0 && annotationSnapshot.length === 0 && !hasPendingPrefixContent) || sending || sendInFlight.current) return;
        // Generic pre-submit command interception (e.g. the Notes /new and /clear
        // reset commands). When the adapter consumes the raw input as a local
        // command, clear only the typed text and its draft and skip submission —
        // pending attachments, attached context, and the pending prefix are
        // intentionally preserved so the command never consumes them.
        if (interceptSubmit?.(trimmed)) {
            setInput('');
            setCursorPos(0);
            richTextRef.current?.setValue('');
            clearDraft(draftStorageKey);
            return;
        }
        if (selectedMode === 'for-each' || selectedMode === 'map-reduce') {
            if (!workspaceId) {
                setError(selectedMode === 'for-each'
                    ? 'Select a workspace before starting a For Each run.'
                    : 'Select a workspace before starting a Map Reduce run.');
                setSessionContextDropError(null);
                return;
            }
        }
        const sessionContextSendError = validateSessionContextAttachmentsForSend({
            featureEnabled: sessionContextAttachmentsEnabled,
            activeWorkspaceId: workspaceId,
            activeRoutingRef: commitContextOwner,
            currentProcessId: null,
            items: contextItems,
            canRetrieveConversations,
        });
        if (sessionContextSendError) {
            setError(null);
            setSessionContextDropError(sessionContextSendError);
            return;
        }

        setError(null);
        setSessionContextDropError(null);
        sendInFlight.current = true;
        const isCurrent = captureSubmissionOwner();
        setSending(true);
        abortControllerRef.current = new AbortController();
        try {
            if (targetSpans(trimmed).length) {
                if (!sourceBaseUrl && !scopedComposerOwner && resolveCloneRoute(routeId).kind === 'unresolved-remote') throw new Error('The Sentinel owning server is unavailable.');
                const originalDraft = input;
                await validateSentinelTargetSend(trimmed, sourceBaseUrl ? getCocClientFor(sourceBaseUrl) : cloneClient, AbortSignal.any([abortControllerRef.current.signal, AbortSignal.timeout(10000)]), scopedComposerOwner?.selectionId ?? routeId);
                if (!isCurrent()) return;
                if (richTextRef.current?.getValue() !== originalDraft) throw new Error('The draft changed while checking targets. Review it and send again.');
            }
            const workspaceRoot = getSelectedWorkspaceRoot();
            const draftAttachments = toPayload();
            const attachmentPayload = [...draftAttachments, ...buildBrowserAnnotationAttachments(annotationSnapshot, draftAttachments.length)];
            const parsed = slashCommands.parseAndExtract(trimmed);
            const { skills: extractedSkills, prompt: cleanedPrompt } = parsed;
            const promptAfterSkillExtraction = parsed.metaCommands?.includes('browser')
                ? `/browser ${cleanedPrompt}` : extractedSkills.length > 0 ? cleanedPrompt : trimmed;

            let mode: string = selectedMode;
            let contextOverride: Record<string, unknown> | undefined;
            let basePrompt = promptAfterSkillExtraction;

            if (selectedMode === 'ralph') {
                const submission = buildRalphGrillingSubmission({
                    prompt: promptAfterSkillExtraction,
                    sessionId: `ralph-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                    skills: extractedSkills,
                    grill: isRalphMultiAgentGrillEnabled() ? ralphGrillSetup : undefined,
                });
                mode = submission.mode;
                contextOverride = submission.context;
                basePrompt = submission.prompt;
            } else if (selectedMode === 'for-each') {
                mode = 'ask';
                contextOverride = {
                    ...(extractedSkills.length > 0 ? { skills: extractedSkills } : {}),
                    forEach: {
                        kind: 'generation',
                        workspaceId,
                        generationId: `for-each-gen-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                        childMode: 'ask',
                        originalRequest: promptAfterSkillExtraction,
                        status: 'draft',
                    },
                };
            } else if (selectedMode === 'map-reduce') {
                mode = 'ask';
                contextOverride = {
                    ...(extractedSkills.length > 0 ? { skills: extractedSkills } : {}),
                    mapReduce: {
                        kind: 'generation',
                        workspaceId,
                        generationId: `map-reduce-gen-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                        childMode: 'ask',
                        originalRequest: promptAfterSkillExtraction,
                        status: 'draft',
                    },
                };
            } else if (extractedSkills.length > 0) {
                contextOverride = { skills: extractedSkills };
            }

            // Pending prefix (e.g. Notes selected-text references) leads the
            // request body, ahead of any attached-context blocks and the typed
            // input, so its removable chips map to a deterministic prompt order.
            const effectivePrompt = [(pendingPrefix ?? '') + formatAttachedContext(contextItems) + basePrompt,
                formatBrowserAnnotationChips(annotationSnapshot)].filter(Boolean).join('\n\n');

            const resolvedAi = resolveComposerAiSelection();
            const context = mergeAutoProviderRoutingContext(resolvedAi, contextOverride);
            const config = submissionConfig(resolvedAi);

            const submittedTaskId = await onSubmit({
                mode,
                prompt: effectivePrompt,
                workingDirectory: workspaceRoot,
                workspaceId,
                ...(context ? { context } : {}),
                ...(attachmentPayload.length > 0 ? { attachments: attachmentPayload } : {}),
                ...(resolvedAi.model ? { model: resolvedAi.model } : {}),
                ...(resolvedAi.reasoningEffort ? { reasoningEffort: resolvedAi.reasoningEffort } : {}),
                ...(resolvedAi.provider ? { provider: resolvedAi.provider } : {}),
                ...(config ? { config } : {}),
                ...(chatStyleSelectorEnabled && isChatStyleSupportedMode(mode) ? { chatStyle: selectedChatStyle } : {}),
            });
            // Acceptance consumes this exact snapshot even if navigation unmounted the composer.
            void acknowledgeBrowserAnnotationChips(annotationSnapshot).catch(err => {
                if (isCurrent()) setError(getSpaCocClientErrorMessage(err, 'Message sent, but could not remove annotation pins.'));
            });
            if (!isCurrent()) return;
            await onSubmitted?.(typeof submittedTaskId === 'string' ? submittedTaskId : null);
            clearComposerAfterSubmission();
            // Consume the pending prefix only after a successful create — a
            // rejected onSubmit skips this so the references stay intact for retry.
            onClearPendingPrefix?.();
        } catch (err: any) {
            if (isCurrent() && err?.name !== 'AbortError') {
                setError(getSpaCocClientErrorMessage(err, 'Failed to create task'));
            }
        } finally {
            sendInFlight.current = false;
            setSending(false);
            abortControllerRef.current = null;
        }
    }

    function clearComposerAfterSubmission() {
        setInput('');
        setCursorPos(0);
        richTextRef.current?.setValue('');
        clearAttachments();
        clearAttachmentDraft(draftStorageKey);
        attachedContext.clear();
        promptHistory.reset();
        clearDraft(draftStorageKey);
    }

    function handleOpenRalphDirectGoalDialog() {
        if (sending) return;
        setError(null);
        ralphSubmissionCurrent.current = captureSubmissionOwner();
        setRalphDirectGoalDraft(input);
    }

    async function handleRalphDirectGoalLaunched(processId: string, executionWorkspaceId?: string, executionSelectionId?: string) {
        if (!isRalphSubmissionCurrent?.()) return;
        await onSubmitted?.(processId, executionWorkspaceId, executionSelectionId);
        setRalphDirectGoalDraft(null);
        setInput('');
        setCursorPos(0);
        richTextRef.current?.setValue('');
        clearAttachments();
        clearAttachmentDraft(draftStorageKey);
        attachedContext.clear();
        promptHistory.reset();
        clearDraft(draftStorageKey);
    }

    function handleStop() {
        abortControllerRef.current?.abort();
        setSending(false);
    }

    function resetSessionContextDragState() {
        sessionContextDragDepthRef.current = 0;
        setSessionContextDragActive(false);
    }

    function getUnsupportedSessionContextDropError(): string {
        const validation = validateSessionContextDrop({
            payload: null,
            featureEnabled: sessionContextAttachmentsEnabled,
            activeWorkspaceId: workspaceId,
            activeRoutingRef: commitContextOwner,
            currentProcessId: null,
            existingItems: attachedContext.getItems(),
            canRetrieveConversations,
        });
        return validation.ok ? 'Drop a supported CoC context item from this workspace to attach it as context.' : validation.error;
    }

    function handleSessionContextDragEnter(e: React.DragEvent<HTMLElement>) {
        // A file-path drag is a plain text insert, so it is accepted regardless
        // of the session-context attachments flag.
        if (!dataTransferHasFilePath(e.dataTransfer)
            && !dataTransferHasOsFileDrag(e.dataTransfer)
            && (!sessionContextAttachmentsEnabled || !dataTransferHasSessionContext(e.dataTransfer))) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        sessionContextDragDepthRef.current += 1;
        setSessionContextDragActive(true);
    }

    function handleSessionContextDragOver(e: React.DragEvent<HTMLElement>) {
        // A file-path drag is a plain text insert, so it is accepted regardless
        // of the session-context attachments flag.
        if (!dataTransferHasFilePath(e.dataTransfer)
            && !dataTransferHasOsFileDrag(e.dataTransfer)
            && (!sessionContextAttachmentsEnabled || !dataTransferHasSessionContext(e.dataTransfer))) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        setSessionContextDragActive(true);
    }

    function handleSessionContextDragLeave(e: React.DragEvent<HTMLElement>) {
        // A file-path drag is a plain text insert, so it is accepted regardless
        // of the session-context attachments flag.
        if (!dataTransferHasFilePath(e.dataTransfer)
            && !dataTransferHasOsFileDrag(e.dataTransfer)
            && (!sessionContextAttachmentsEnabled || !dataTransferHasSessionContext(e.dataTransfer))) return;
        sessionContextDragDepthRef.current = Math.max(0, sessionContextDragDepthRef.current - 1);
        if (sessionContextDragDepthRef.current === 0) {
            setSessionContextDragActive(false);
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
            const osPaths = readOsFileDropPaths(e.dataTransfer, workspaceRoot);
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
        const current = richTextRef.current?.getValue() ?? input;
        const editable = findComposerEditable(e.currentTarget);
        const fromPoint = textOffsetFromPoint(editable, e.clientX, e.clientY);
        const fallback = cursorTouchedRef.current ? cursorPos : current.length;
        const next = buildFilePathInsertion(current, fromPoint ?? fallback, paths);
        setInput(next.text);
        richTextRef.current?.setValue(next.text, next.cursorPos);
        setCursorPos(next.cursorPos);
        cursorTouchedRef.current = true;
        richTextRef.current?.focus();
        return true;
    }

    function handleSessionContextDrop(e: React.DragEvent<HTMLElement>) {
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
            activeWorkspaceId: workspaceId,
            activeRoutingRef: commitContextOwner,
            currentProcessId: null,
            existingItems: attachedContext.getItems(),
            canRetrieveConversations,
        });
        if (!validation.ok) {
            setSessionContextDropError(validation.error);
            return;
        }
        attachedContext.addSessionContext(validation.payload);
        setSessionContextDropError(null);
    }

    // Drain context items dropped onto the desktop "+ New chat" button (AC-01).
    // Pull on render to retry when the owner or panel visibility changes, and
    // subscribe for pushes onto an already-open composer (append-keep). Only
    // the opted-in Activity owner is drained; other views retain their items.
    useEffect(() => {
        const pull = () => {
            if (!workspaceId || !newChatSeedDestinationId || !sessionContextAttachmentsEnabled
                || !isContextComposerVisible(composerRootRef.current)) return;
            const drained = drainNewChatSeedContext(newChatSeedDestinationId);
            if (drained.length > 0) {
                setPendingSeedContext(prev => [...prev, ...drained.map(payload => ({
                    destinationId: newChatSeedDestinationId, payload,
                }))]);
            }
        };
        pull();
        return subscribeNewChatSeedContext(pull);
    });

    // Merge buffered seed items into the attached-context using the same
    // validation as a direct composer drop (dedupe, workspace alignment, cap).
    // Session/Ralph kinds that require conversation retrieval stay pending while
    // the capability is still resolving (null), then retry once it settles.
    useEffect(() => {
        if (pendingSeedContext.length === 0 || !isContextComposerVisible(composerRootRef.current)) return;
        if (!sessionContextAttachmentsEnabled) {
            setPendingSeedContext([]);
            return;
        }
        const stillPending: typeof pendingSeedContext = [];
        let nextError: string | null = null;
        let attachedAny = false;
        let focusSelectionInput = false;
        // Skip repeated entries in one bundle without showing duplicate feedback.
        const seenThisPass = new Set<string>();
        for (const seed of pendingSeedContext) {
            const { payload, destinationId } = seed;
            // A composer can change clone while capability resolution is pending.
            if (destinationId !== newChatSeedDestinationId
                || (payload.kind !== GIT_COMMIT_CONTEXT_DRAG_KIND && payload.sourceWorkspaceId !== workspaceId)) continue;
            const requiresRetrieval = payload.kind === SESSION_CONTEXT_DRAG_KIND
                || payload.kind === RALPH_SESSION_CONTEXT_DRAG_KIND;
            if (requiresRetrieval && canRetrieveConversations === null) {
                // Capability not resolved yet — keep and retry when it settles.
                stillPending.push(seed);
                continue;
            }
            if (seenThisPass.has(getPayloadLogicalKey(payload))) {
                // Duplicate already merged earlier in this same pass — skip.
                continue;
            }
            focusSelectionInput ||= payload.kind === FILE_SELECTION_CONTEXT_KIND
                || payload.kind === DIFF_SELECTION_CONTEXT_DRAG_KIND;
            const validation = validateSessionContextDrop({
                payload,
                featureEnabled: sessionContextAttachmentsEnabled,
                activeWorkspaceId: workspaceId,
                activeRoutingRef: commitContextOwner,
                currentProcessId: null,
                existingItems: attachedContext.getItems(),
                canRetrieveConversations,
            });
            if (validation.ok) {
                attachedContext.addSessionContext(validation.payload);
                seenThisPass.add(getPayloadLogicalKey(validation.payload));
                attachedAny = true;
            } else if (!nextError) {
                nextError = validation.error;
            }
        }
        if (nextError) {
            setSessionContextDropError(nextError);
        } else if (attachedAny) {
            setSessionContextDropError(null);
        }
        if (focusSelectionInput) richTextRef.current?.focus();
        if (stillPending.length !== pendingSeedContext.length) {
            // A pull earlier in this effect pass may have queued the new owner's seeds.
            setPendingSeedContext(prev => prev.filter(seed =>
                !pendingSeedContext.includes(seed) || stillPending.includes(seed)));
        }
    });

    function focusInputAndInsertSlash() {
        const cur = richTextRef.current?.getValue() ?? input;
        const next = cur === '' ? '/' : (cur.endsWith('/') ? cur : cur + ' /');
        setInput(next);
        richTextRef.current?.setValue(next, next.length);
        setCursorPos(next.length);
        richTextRef.current?.focus();
        slashCommands.handleInputChange(next, next.length);
    }

    function renderModelPicker(expanded = false) {
        return (
            <div className={cn('relative shrink-0', expanded && 'w-full')} data-testid="model-picker-chip-container">
                <button
                    type="button"
                    className={cn(
                        'ctool inline-flex items-center gap-1 h-[22px] px-1.5 rounded-sm text-[11px] text-[#5a5a5a] dark:text-[#cccccc] hover:bg-[#f3f3f3] dark:hover:bg-[#2a2d2e] hover:text-[#1e1e1e] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0078d4]/50 min-w-0 transition-colors',
                        expanded ? 'w-full max-w-none justify-between' : 'max-w-[40vw] sm:max-w-[180px]',
                    )}
                    onClick={() => {
                        if (modelCommand.modelMenuVisible) {
                            modelCommand.dismissModelMenu();
                        } else {
                            modelCommand.showModelMenu();
                        }
                    }}
                    title={validModelOverride
                        ? `Override active: ${validModelOverride} (click to change or clear)`
                        : defaultModelLabel
                            ? `Default: ${defaultModelLabel} (click to override)`
                            : 'Pick a model'}
                    data-testid="model-picker-chip"
                    aria-haspopup="listbox"
                    aria-expanded={modelCommand.modelMenuVisible}
                >
                    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true" className="shrink-0">
                        <polygon
                            points="8,1 14,4.5 14,11.5 8,15 2,11.5 2,4.5"
                            stroke="currentColor"
                            strokeWidth="1.2"
                            strokeLinejoin="round"
                        />
                    </svg>
                    <span className="truncate font-mono text-[10.5px] font-medium text-[#848484] dark:text-[#999]">
                        {validModelOverride || defaultModelLabel || 'model'}
                    </span>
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
                    currentModelId={validModelOverride ?? defaultModelId}
                    onClearOverride={modelCommand.modelOverride
                        ? () => modelCommand.setModelOverride(null)
                        : undefined}
                />
            </div>
        );
    }

    /**
     * Style chip, rendered beside Effort. Hidden when the owning server has the
     * flag off, and for modes that are out of scope (Ralph and the other
     * structured-output flows). Never hidden merely because Default is selected.
     */
    function renderChatStyleControl(className?: string) {
        if (!chatStyleSelectorEnabled || !isChatStyleSupportedMode(selectedMode)) return null;
        return (
            <ChatStyleSelector
                selectedStyle={selectedChatStyle}
                onChange={handleChatStyleChange}
                disabled={sending}
                className={className}
            />
        );
    }

    function renderEffortControl(className?: string) {
        if (useEffortTierMode) {
            return (
                <EffortTierSelector
                    workspaceId={routeId}
                    provider={selectedProvider}
                    tiers={effortTierMap}
                    selectedTier={selectedEffortTier}
                    onChange={handleEffortTierChange}
                    custom={activeCustomModelEffort}
                    onCustomChange={setCustomModelEffort}
                    models={pickableModels}
                    disabled={sending}
                    data-testid="effort-tier-selector"
                    className={className}
                    autoProviderMode={autoProviderSelected}
                />
            );
        }

        return (
            <EffortPillSelector
                value={effortOverride}
                onChange={handleEffortChange}
                options={effortOptions}
                disabled={effortPickerDisabled}
                disabledTitle="This model does not support reasoning effort selection"
                className={className}
            />
        );
    }

    function renderCompactSettingsEditor() {
        if (!settingsEditorOpen) return null;
        return (
            <div
                role="dialog"
                aria-label="AI settings"
                data-testid="compact-ai-settings-editor"
                data-placement={compactSettingsEditorPlacement}
                className={cn(
                    'z-[10000] max-h-[70vh] rounded-lg border border-[#d0d7de] bg-white p-2 shadow-xl dark:border-[#3c3c3c] dark:bg-[#252526]',
                    compactSettingsEditorPlacement === 'sheet'
                        ? 'fixed inset-x-2 bottom-2 overflow-y-auto'
                        : 'absolute bottom-full left-0 mb-1 w-[360px] overflow-visible',
                )}
            >
                <div className="mb-2 flex items-center justify-between gap-2">
                    <div>
                        <div className="text-[11px] font-semibold text-[#1e1e1e] dark:text-[#cccccc]">AI settings</div>
                        <div className="text-[10px] text-[#6e7781] dark:text-[#9e9e9e]">Provider, mode, model, and effort</div>
                    </div>
                    <button
                        type="button"
                        onClick={() => {
                            setSettingsEditorOpen(false);
                            if (modelCommand.modelMenuVisible) {
                                modelCommand.dismissModelMenu();
                            }
                        }}
                        className="rounded px-1.5 py-0.5 text-xs text-[#848484] hover:bg-black/[0.06] hover:text-[#1e1e1e] dark:hover:bg-white/[0.08] dark:hover:text-white"
                        data-testid="compact-ai-settings-close-btn"
                        aria-label="Close AI settings"
                    >
                        ✕
                    </button>
                </div>
                <div className="space-y-2">
                    {/* Provider + effort share a row: both are single compact chips,
                         so pairing them saves a row of vertical space. */}
                    <div className="flex items-start gap-2">
                        <div className="min-w-0 flex-1 space-y-1" data-testid="compact-ai-settings-provider-control">
                            <div className="text-[10px] font-medium uppercase tracking-wide text-[#6e7781] dark:text-[#9e9e9e]">Provider</div>
                            <AgentSelectorChip
                                providers={agentProviders}
                                loading={providersLoading}
                                selected={selectedProvider}
                                onChange={handleProviderChange}
                                disabled={sending}
                                mobileTapTarget
                            />
                        </div>
                        <div className="min-w-0 flex-1 space-y-1" data-testid="compact-ai-settings-effort-control">
                            <div className="text-[10px] font-medium uppercase tracking-wide text-[#6e7781] dark:text-[#9e9e9e]">Effort</div>
                            {renderEffortControl()}
                        </div>
                    </div>
                    {chatStyleSelectorEnabled && isChatStyleSupportedMode(selectedMode) && (
                        <div className="space-y-1" data-testid="compact-ai-settings-chat-style-control">
                            <div className="text-[10px] font-medium uppercase tracking-wide text-[#6e7781] dark:text-[#9e9e9e]">Style</div>
                            {renderChatStyleControl()}
                        </div>
                    )}
                    <div className="space-y-1" data-testid="compact-ai-settings-mode-control">
                        <div className="text-[10px] font-medium uppercase tracking-wide text-[#6e7781] dark:text-[#9e9e9e]">Mode / workflow</div>
                        <ModePillSelector
                            options={modePillOptions}
                            workflowOptions={workflowModeOptions}
                            value={selectedMode}
                            onChange={setSelectedMode}
                        />
                    </div>
                    {/* In effort-tier mode the tier pick supplies both model and
                         reasoning effort, so the standalone model picker is redundant —
                         hide it here, matching the full-layout logic above. */}
                    {!useEffortTierMode && (
                        <div className="space-y-1" data-testid="compact-ai-settings-model-control">
                            <div className="text-[10px] font-medium uppercase tracking-wide text-[#6e7781] dark:text-[#9e9e9e]">Model</div>
                            {renderModelPicker(true)}
                        </div>
                    )}
                </div>
            </div>
        );
    }

    function renderCompactSettingsChip() {
        return (
            <div ref={settingsEditorRef} className="relative min-w-0 shrink-0" data-testid="compact-ai-settings-container">
                <button
                    type="button"
                    disabled={sending}
                    onClick={() => setSettingsEditorOpen(open => !open)}
                    className={cn(
                        'ctool inline-flex h-[24px] max-w-[52vw] items-center gap-1 rounded-md border border-[#d0d7de] bg-white px-2 text-[11px] text-[#1e1e1e] shadow-sm transition-colors dark:border-[#3c3c3c] dark:bg-[#1f1f1f] dark:text-[#cccccc]',
                        'hover:bg-[#f3f3f3] dark:hover:bg-[#2a2d2e] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0078d4]/50',
                        'disabled:cursor-not-allowed disabled:opacity-50',
                    )}
                    title={`${compactSettingsLabel} (click to edit AI settings)`}
                    aria-label={`AI settings: ${compactSettingsLabel}`}
                    aria-haspopup="dialog"
                    aria-expanded={settingsEditorOpen}
                    data-testid="compact-ai-settings-chip"
                >
                    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true" className="shrink-0 text-[#0078d4] dark:text-[#3794ff]">
                        <path d="M3 4h10M5 8h6M7 12h2" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                    </svg>
                    <span data-testid="compact-ai-settings-label" className="truncate font-mono text-[10.5px] font-medium text-[#5a5a5a] dark:text-[#cccccc]">
                        {compactSettingsLabel}
                    </span>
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
                {renderCompactSettingsEditor()}
            </div>
        );
    }

    function renderSlashButton() {
        return (
            <button
                type="button"
                className="ctool shrink-0 inline-flex items-center gap-0.5 h-[22px] px-1.5 rounded-sm text-[11px] text-[#5a5a5a] dark:text-[#999999] hover:bg-[#f3f3f3] dark:hover:bg-[#2a2d2e] hover:text-[#1e1e1e] dark:hover:text-[#cccccc] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0078d4]/50 transition-colors"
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
        );
    }

    function renderAttachButton() {
        return (
            <button
                type="button"
                disabled={sending}
                onClick={() => fileInputRef.current?.click()}
                className="ctool shrink-0 inline-flex items-center justify-center h-[22px] w-[22px] rounded-sm text-[#5a5a5a] dark:text-[#999999] hover:bg-[#f3f3f3] dark:hover:bg-[#2a2d2e] hover:text-[#1e1e1e] dark:hover:text-[#cccccc] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0078d4]/50 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                data-testid={`${testIdPrefix}-attach-btn`}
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
        );
    }

    // A non-empty pending prefix (e.g. Notes selected-text references) counts as
    // sendable content: Send stays enabled and the prefix becomes the request body
    // even with an empty text box and no attachments (AC-04). Whitespace-only
    // prefixes do not count.
    const hasPendingPrefixContent = (pendingPrefix ?? '').trim().length > 0;
    const composerInputEmpty =
        !input.trim()
        && attachments.length === 0
        && attachedContext.items.length === 0
        && annotationChips.length === 0
        && !hasPendingPrefixContent;

    return (
        <div
            ref={composerRootRef}
            className="flex flex-col h-full bg-white dark:bg-[#1e1e1e]"
            data-testid={`${testIdPrefix}-area`}
            data-settings-layout={effectiveSettingsLayout}
        >
            {enableRalphDirectGoal && ralphDirectGoalDraft !== null && (
                <RalphLaunchDialog
                    open={ralphDirectGoalDraft !== null}
                    workspaceId={workspaceId ?? ''}
                    sourceSelectionId={sourceSelectionId}
                    sourceBaseUrl={sourceBaseUrl}
                    sourceLabel={sourceLabel}
                    goalSpec={ralphDirectGoalDraft}
                    folderPath={getSelectedWorkspaceRoot()}
                    workingDirectory={getSelectedWorkspaceRoot()}
                    editable
                    resolvedAiSelection={resolveComposerAiSelection()}
                    attachmentCount={attachments.length + attachedContext.items.length}
                    title="🔄 Start Ralph from Goal"
                    confirmLabel="🔄 Start Ralph"
                    onClose={() => setRalphDirectGoalDraft(null)}
                    onLaunched={handleRalphDirectGoalLaunched}
                />
            )}
            {/* Back button — rendered when a back handler is provided (mobile new-chat flow) */}
            {onBack && (
                <div className="flex items-center border-b border-[#e0e0e0] dark:border-[#3c3c3c] px-3 py-2">
                    <button
                        type="button"
                        onClick={onBack}
                        data-testid={`${testIdPrefix}-back-btn`}
                        aria-label="Back to list"
                        className="inline-flex items-center gap-1 text-sm text-[#0078d4] hover:text-[#005a9e] dark:text-[#3794ff] dark:hover:text-[#60aeff]"
                    >
                        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                            <path d="M10 3L5 8l5 5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                        </svg>
                        Back
                    </button>
                </div>
            )}
            {/* Hero area */}
            <div className="flex-1 flex items-center justify-center">
                <div className="text-center text-[#848484]">
                    <div className="text-3xl mb-2">{heroIcon}</div>
                    <div className="text-sm font-medium mb-1">{heroTitle}</div>
                    <div className="text-xs">{heroDescription}</div>
                </div>
            </div>

            {/* Input area */}
            <div className="border-t border-[#e0e0e0] dark:border-[#3c3c3c] px-3 py-2 space-y-1.5">
                {error && <div className="text-xs text-[#f14c4c]" data-testid={`${testIdPrefix}-error`}>{error}</div>}
                {attachmentError && (
                    <div className="text-xs text-[#f14c4c]" data-testid={`${testIdPrefix}-attachment-error`}>{attachmentError}</div>
                )}
                {sessionContextDropError && (
                    <div className="text-xs text-[#f14c4c]" data-testid={`${testIdPrefix}-session-context-error`}>{sessionContextDropError}</div>
                )}
                <AttachedContextPreviews
                    items={attachedContext.items}
                    onRemove={attachedContext.remove}
                    data-testid={`${testIdPrefix}-attached-context-previews`}
                />
                {selectedMode === 'ralph' && isRalphMultiAgentGrillEnabled() && (
                    <RalphGrillSetupPanel
                        value={ralphGrillSetup}
                        onChange={setRalphGrillSetup}
                        defaultProvider={selectedProviderForClientHooks}
                        defaultModel={validModelOverride ?? defaultModelId}
                        defaultReasoningEffort={(activeCustomModelEffort ? activeCustomModelEffort.reasoningEffort
                            : useEffortTierMode ? resolveEffortTier(selectedEffortTier, effortTierMap)?.reasoningEffort
                            : effortOverride) ?? undefined}
                        defaultEffortTier={selectedEffortTier}
                        effortLevelsEnabled={isEffortLevelsEnabled()}
                        composerUsesEffortTierMode={useEffortTierMode}
                        workspaceId={workspaceId}
                        disabled={sending}
                        testIdPrefix={`${testIdPrefix}-ralph-grill`}
                    />
                )}
                <AttachmentPreviews attachments={attachments} onRemove={removeAttachment} />
                <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    className="hidden"
                    data-testid={`${testIdPrefix}-file-input-hidden`}
                    onChange={(e) => {
                        if (e.target.files && e.target.files.length > 0) {
                            addFromFileInput(e.target.files);
                        }
                        e.target.value = '';
                    }}
                />
                <BrowserAnnotationChips owner={browserAnnotationOwner ?? null} />
                {accessoryAboveInput}
                <div
                    data-testid="chat-input-stack"
                    className="space-y-1"
                    onDragEnter={handleSessionContextDragEnter}
                    onDragOver={handleSessionContextDragOver}
                    onDragLeave={handleSessionContextDragLeave}
                    onDragEnd={resetSessionContextDragState}
                    onDrop={handleSessionContextDrop}
                >
                <div
                    data-testid="chat-input-bar"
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
                            Drop to copy context
                        </div>
                    )}
                    <SentinelTargetInput
                        ref={richTextRef}
                        sentinel={selectedMode === 'sentinel'}
                        ownerRef={routeId}
                        sourceBaseUrl={sourceBaseUrl}
                        disabled={sending}
                        value={input}
                        // Backticked file paths (from a mention or a file drop) are
                        // painted as pills by the overlay; the text itself stays plain
                        // (AC-04).
                        pillPaths
                        // Ghost text is suppressed while the file popup is open so
                        // Tab means exactly one thing (AC-05).
                        ghostText={fileMentions.menuVisible ? undefined : (slashCommands.activeCommandHint ?? ghost.completion)}
                        placeholder={placeholder}
                        // border-transparent + focus:ring-transparent neutralize the
                        // base RichTextInput's 1px gray border and default blue
                        // focus:ring-2, so the inner contenteditable adds no visible
                        // border or ring inside the outer card. The card itself owns
                        // the visible mode-coloured focus-within ring (see
                        // chat-input-bar above).
                        className="w-full min-h-[28px] max-h-40 overflow-y-auto rounded-t-lg border-transparent bg-transparent px-3 pt-2 pb-1 text-[13.5px] leading-[1.55] text-[#1e1e1e] dark:text-[#cccccc] focus:outline-none focus:ring-transparent disabled:opacity-60"
                        onChange={(val, pos) => {
                            setInput(val);
                            setCursorPos(pos);
                            cursorTouchedRef.current = true;
                            if (modelCommand.modelMenuVisible) {
                                modelCommand.setModelFilter(val);
                            } else {
                                slashCommands.handleInputChange(val, pos);
                                repoMentions.handleInputChange(val, pos);
                                fileMentions.handleInputChange(val, pos);
                            }
                        }}
                        onKeyDown={(e) => {
                            // Priority 1: model command menu
                            if (modelCommand.handleModelKeyDown(e)) {
                                if (e.key === 'Enter' || e.key === 'Tab') {
                                    const model = modelCommand.filteredModels[modelCommand.modelHighlightIndex];
                                    if (model) {
                                        modelCommand.handleModelSelect(model.id);
                                    }
                                }
                                return;
                            }
                            // Priority 2: slash command menu
                            if (slashCommands.handleKeyDown(e)) {
                                if (e.key === 'Enter' || e.key === 'Tab') {
                                    const skill = slashCommands.filteredSkills[slashCommands.highlightIndex];
                                    if (skill?.name === 'model') {
                                        setInput('');
                                        richTextRef.current?.setValue('');
                                        slashCommands.dismissMenu();
                                        modelCommand.showModelMenu();
                                    } else if (skill) {
                                        slashCommands.selectSkill(skill.name, input, setInput, richTextRef);
                                        richTextRef.current?.focus();
                                    }
                                }
                                return;
                            }
                            // Priority 2b: repo-mention menu. Slots in after the
                            // slash menu so the existing handlers keep their
                            // relative order; it only consumes keys while open.
                            if (repoMentions.handleKeyDown(e)) {
                                if (e.key === 'Enter' || e.key === 'Tab') {
                                    const member = repoMentions.filteredMembers[repoMentions.highlightIndex];
                                    if (member?.name) {
                                        repoMentions.selectMember(repoMentionText(member), input, setInput, richTextRef);
                                        richTextRef.current?.focus();
                                    }
                                }
                                return;
                            }
                            // Priority 2c: file-mention menu. Last of the popups,
                            // so it can never take a key from the `/`, model, or
                            // `#repo` menus; it consumes Tab/Enter only while open.
                            if (fileMentions.handleKeyDown(e)) {
                                if (e.key === 'Enter' || e.key === 'Tab') {
                                    const result = fileMentions.results[fileMentions.highlightIndex];
                                    if (result) {
                                        fileMentions.selectResult(result, input, setInput, richTextRef);
                                        richTextRef.current?.focus();
                                    }
                                }
                                return;
                            }
                            // Priority 3: inline ghost-text accept (Tab, no modifiers).
                            if (
                                e.key === 'Tab'
                                && !e.shiftKey
                                && !e.ctrlKey && !e.metaKey && !e.altKey
                                && ghost.completion
                            ) {
                                e.preventDefault();
                                const next = ghost.accept();
                                setInput(next);
                                richTextRef.current?.setValue(next, next.length);
                                setCursorPos(next.length);
                                ghost.dismiss();
                                return;
                            }
                            if (e.key === 'Escape' && ghost.completion) {
                                e.preventDefault();
                                ghost.dismiss();
                                return;
                            }
                            // Priority 4: modified-arrow composer shortcuts.
                            if (handleEffortShortcut(e) || handleProviderShortcut(e)) {
                                return;
                            }
                            // Priority 5: bash-style up/down history navigation.
                            if (promptHistory.handleKeyDown(e)) {
                                return;
                            }
                            if (e.key === 'Tab' && e.shiftKey) {
                                e.preventDefault();
                                setSelectedMode(cycleMode(selectedMode, visibleModes));
                                return;
                            }
                            if (e.key === 'Enter' && !e.shiftKey) {
                                e.preventDefault();
                                void handleSend();
                            }
                        }}
                        onPaste={addFromPaste}
                        data-testid={`${testIdPrefix}-input`}
                    />
                    <div
                        className="flex flex-wrap items-center gap-x-px gap-y-0.5 pl-2 pr-1.5 py-1 border-t border-[#e0e0e0] dark:border-[#3c3c3c]"
                        data-testid="chat-input-toolbar"
                    >
                        <BrowserModePill active={browserEnabled && /(?:^|\s)\/browser(?=\s|$)/i.test(input)}
                            onRemove={() => {
                                const text = input.replace(/(^|\s)\/browser(?=\s|$)/gi, '$1').trim();
                                setInput(text);
                                richTextRef.current?.setValue(text);
                            }} />
                        {effectiveSettingsLayout === 'compact' ? (
                            renderCompactSettingsChip()
                        ) : (
                            <>
                                {/* Provider selector — leftmost: reads as "who's running this".
                                     Followed by a divider that separates the provider zone
                                     from the mode + model + tools zones (matches the
                                     OpenDesign provider-first composer reference). */}
                                <AgentSelectorChip
                                    providers={agentProviders}
                                    loading={providersLoading}
                                    selected={selectedProvider}
                                    onChange={handleProviderChange}
                                    disabled={sending}
                                />
                                <span aria-hidden="true" data-testid="chat-toolbar-divider-provider" className="inline-block w-px h-[14px] bg-[#e0e0e0] dark:bg-[#3c3c3c] mx-1 self-center shrink-0" />
                                <div data-testid="mode-selector" className="shrink-0 mr-0.5">
                                    <ModePillSelector
                                        options={modePillOptions}
                                        workflowOptions={workflowModeOptions}
                                        value={selectedMode}
                                        onChange={setSelectedMode}
                                    />
                                </div>
                                <span aria-hidden="true" data-testid="chat-toolbar-divider-mode" className="inline-block w-px h-[14px] bg-[#e0e0e0] dark:bg-[#3c3c3c] mx-1 self-center shrink-0" />
                                {/* Model picker + effort pill (legacy) vs Effort Tier selector.
                                     When effortLevels.enabled is true and the active provider has
                                     at least one tier configured, the tier selector replaces both
                                     legacy controls. Falls back to legacy when flag is off or when
                                     the provider has zero tiers configured. */}
                                {useEffortTierMode ? renderEffortControl('ml-0.5') : (
                                    <>
                                        {renderModelPicker()}
                                        {/* Effort pill — picks `task.config.reasoningEffort` for
                                             models that support extended thinking. `null`
                                             (no button selected) leaves the override unset
                                             and lets the executor fall back to the model's
                                             persisted/SDK default. */}
                                        {renderEffortControl('ml-0.5')}
                                    </>
                                )}
                                {/* Style trails Effort, matching the compact settings editor. */}
                                {renderChatStyleControl('ml-0.5')}
                            </>
                        )}
                        <div className="flex-1 min-w-0" />
                        {/* Tools zone — slash/attach live on the right of
                             the spacer (matches the OpenDesign composer ordering:
                             provider · mode · model · tools · send). */}
                        {effectiveSettingsLayout === 'compact' ? (
                            <>
                                {renderAttachButton()}
                                {renderSlashButton()}
                            </>
                        ) : (
                            <>
                                {renderSlashButton()}
                                {renderAttachButton()}
                            </>
                        )}
                        <VoiceDictationButton
                            disabled={sending}
                            testIdPrefix={testIdPrefix}
                            onTranscript={(text) => setInput(prev => appendDictation(prev, text))}
                        />
                        <span aria-hidden="true" data-testid="chat-toolbar-divider-send" className="inline-block w-px h-[14px] bg-[#e0e0e0] dark:bg-[#3c3c3c] mx-1 self-center shrink-0" />
                        {sending ? (
                            <button
                                type="button"
                                className="shrink-0 h-[24px] px-1.5 rounded-md bg-[#f14c4c] text-white text-[11px] font-medium hover:bg-[#d93636]"
                                onClick={handleStop}
                                data-testid={`${testIdPrefix}-stop-btn`}
                                title="Stop generation"
                            >
                                Stop
                            </button>
                        ) : selectedMode === 'ralph' && isRalphEnabled() ? (
                            enableRalphDirectGoal ? (
                                <div
                                    className="shrink-0 inline-flex h-[24px] rounded-md shadow-sm"
                                    data-testid={`${testIdPrefix}-ralph-submit-split`}
                                >
                                    <button
                                        type="button"
                                        disabled={composerInputEmpty}
                                        className="inline-flex items-center gap-1 h-[24px] pl-2 pr-2 rounded-l-md bg-white dark:bg-[#1f1f1f] border border-[#d0d0d0] dark:border-[#3c3c3c] text-[11px] font-medium -tracking-[0.005em] text-[#1e1e1e] dark:text-[#cccccc] hover:bg-[#f3f3f3] dark:hover:bg-[#2a2a2a] disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                                        onClick={() => { void handleSend(); }}
                                        data-testid={`${testIdPrefix}-send-btn`}
                                        title="Grill (Enter) · Shift+Enter for newline"
                                    >
                                        <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                                            <path
                                                d="M3 4h10a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H6.5L4 13v-2H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Z"
                                                stroke="currentColor"
                                                strokeWidth="1.2"
                                                strokeLinejoin="round"
                                            />
                                        </svg>
                                        <span>Grill</span>
                                    </button>
                                    <button
                                        type="button"
                                        className="inline-flex items-center h-[24px] px-2 -ml-px rounded-r-md bg-white dark:bg-[#1f1f1f] border border-[#d0d0d0] dark:border-[#3c3c3c] text-[11px] font-medium -tracking-[0.005em] text-[#1e1e1e] dark:text-[#cccccc] hover:bg-[#f3f3f3] dark:hover:bg-[#2a2a2a] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0078d4]/50 transition-colors"
                                        onClick={handleOpenRalphDirectGoalDialog}
                                        data-testid={`${testIdPrefix}-ralph-start-from-goal-btn`}
                                        title="Review pasted goal text and start Ralph execution"
                                    >
                                        Start from goal...
                                    </button>
                                </div>
                            ) : (
                                <button
                                    type="button"
                                    disabled={composerInputEmpty}
                                    className="shrink-0 inline-flex items-center gap-1 h-[24px] pl-2 pr-1.5 rounded-md bg-white dark:bg-[#1f1f1f] border border-[#d0d0d0] dark:border-[#3c3c3c] text-[11px] font-medium -tracking-[0.005em] text-[#1e1e1e] dark:text-[#cccccc] hover:bg-[#f3f3f3] dark:hover:bg-[#2a2a2a] disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                                    onClick={() => { void handleSend(); }}
                                    data-testid={`${testIdPrefix}-send-btn`}
                                    title="Grill (Enter) · Shift+Enter for newline"
                                >
                                    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                                        <path
                                            d="M3 4h10a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H6.5L4 13v-2H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Z"
                                            stroke="currentColor"
                                            strokeWidth="1.2"
                                            strokeLinejoin="round"
                                        />
                                    </svg>
                                    <span>Grill</span>
                                </button>
                            )
                        ) : selectedMode === 'for-each' && isForEachEnabled() ? (
                            <button
                                type="button"
                                disabled={composerInputEmpty}
                                className="shrink-0 inline-flex items-center gap-1 h-[24px] pl-2 pr-1.5 rounded-md bg-white dark:bg-[#1f1f1f] border border-[#d0d0d0] dark:border-[#3c3c3c] text-[11px] font-medium -tracking-[0.005em] text-[#1e1e1e] dark:text-[#cccccc] hover:bg-[#f3f3f3] dark:hover:bg-[#2a2a2a] disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                                onClick={() => { void handleSend(); }}
                                data-testid={`${testIdPrefix}-send-btn`}
                                title="Generate a reviewed For Each item plan"
                            >
                                <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                                    <path
                                        d="M4 3.5h8M4 8h8M4 12.5h8"
                                        stroke="currentColor"
                                        strokeWidth="1.2"
                                        strokeLinecap="round"
                                    />
                                    <path
                                        d="M2.5 3.5h.01M2.5 8h.01M2.5 12.5h.01"
                                        stroke="currentColor"
                                        strokeWidth="2"
                                        strokeLinecap="round"
                                    />
                                </svg>
                                <span>Plan items</span>
                            </button>
                        ) : (
                            <button
                                type="button"
                                disabled={composerInputEmpty}
                                className="shrink-0 inline-flex items-center gap-1 h-[24px] pl-2 pr-1.5 rounded-md bg-white dark:bg-[#1f1f1f] border border-[#d0d0d0] dark:border-[#3c3c3c] text-[11px] font-medium -tracking-[0.005em] text-[#1e1e1e] dark:text-[#cccccc] hover:bg-[#f3f3f3] dark:hover:bg-[#2a2a2a] disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                                onClick={() => { void handleSend(); }}
                                data-testid={`${testIdPrefix}-send-btn`}
                                title="Send (Enter) · Shift+Enter for newline"
                            >
                                <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                                    <path
                                        d="M3 4h10a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H6.5L4 13v-2H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Z"
                                        stroke="currentColor"
                                        strokeWidth="1.2"
                                        strokeLinejoin="round"
                                    />
                                </svg>
                                <span>Send</span>
                                <span
                                    aria-hidden="true"
                                    className="hidden sm:inline-flex items-center pl-1.5 ml-1 border-l border-[#e0e0e0] dark:border-[#3c3c3c] text-[9px] text-[#848484] font-mono"
                                >
                                    &#x2318;&#x21B5;
                                </span>
                            </button>
                        )}
                    </div>
                    <SlashCommandMenu
                        skills={augmentedSkills}
                        filter={slashCommands.menuFilter}
                        onSelect={(name) => {
                            if (name === 'model') {
                                setInput('');
                                richTextRef.current?.setValue('');
                                slashCommands.dismissMenu();
                                modelCommand.showModelMenu();
                                richTextRef.current?.focus();
                            } else {
                                slashCommands.selectSkill(name, input, setInput, richTextRef);
                                richTextRef.current?.focus();
                            }
                        }}
                        onDismiss={slashCommands.dismissMenu}
                        visible={slashCommands.menuVisible}
                        highlightIndex={slashCommands.highlightIndex}
                    />
                    <RepoMentionMenu
                        members={repoMentions.filteredMembers}
                        onSelect={(name) => {
                            repoMentions.selectMember(name, input, setInput, richTextRef);
                            richTextRef.current?.focus();
                        }}
                        onDismiss={repoMentions.dismissMenu}
                        visible={repoMentions.menuVisible}
                        highlightIndex={repoMentions.highlightIndex}
                    />
                    <FileMentionMenu
                        results={fileMentions.results}
                        onSelect={(result) => {
                            fileMentions.selectResult(result, input, setInput, richTextRef);
                            richTextRef.current?.focus();
                        }}
                        onDismiss={fileMentions.dismissMenu}
                        visible={fileMentions.menuVisible}
                        highlightIndex={fileMentions.highlightIndex}
                    />
                </div>
                </div>
            </div>
        </div>
    );
}
