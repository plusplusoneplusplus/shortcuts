/** RalphLaunchDialog — lightweight dialog for launching Ralph directly from reviewed goal text. */
import { useEffect, useState } from 'react';
import { ModalJobAiControls, useModalJobAiSelection } from './ModalJobAiControls';
import type { ResolvedModalJobAiSelection } from './ModalJobAiControls';
import {
    getRalphExecutionRepoApiBase,
    isSameRalphExecutionTarget,
    RalphExecutionRepoSelector,
    type RalphExecutionRepoSource,
    useRalphExecutionRepoTargets,
} from './RalphExecutionRepoSelector';
import {
    WorktreeLaunchControls,
    useWorktreeLaunchControls,
    useWorktreeCapability,
} from './WorktreeLaunchControls';
import { buildRemoteCloneKey } from '../repos/cloneIdentity';
import { isGitWorktreeExecutionEnabled } from '../utils/config';
import { launchRalph, type RalphLaunchBody } from '../api/ralphStart';
import { tr } from '../../i18n';
import { Tr } from '../../i18n/Tr';

export interface RalphLaunchDialogProps {
    open: boolean;
    workspaceId: string;
    /** Clone-qualified dashboard identity for the source workspace. */
    sourceSelectionId?: string;
    /** Pop-out fallback when the initiating window carries only a clone URL. */
    sourceBaseUrl?: string;
    /** Display name of the source file (e.g., "auth-refactor.goal.md") */
    sourceLabel: string;
    /** The goal spec content (markdown from the editor) */
    goalSpec: string;
    /** Working directory / folder path for the Ralph session */
    folderPath?: string;
    /** Explicit working directory for the Ralph session when it differs from folderPath */
    workingDirectory?: string;
    /** Allow the user to edit the reviewed goal text before launching */
    editable?: boolean;
    /** Use a caller-owned New Chat AI selection instead of rendering modal controls */
    resolvedAiSelection?: ResolvedModalJobAiSelection;
    /** Attachments are out of scope for direct-goal launch and block confirmation */
    attachmentCount?: number;
    title?: string;
    confirmLabel?: string;
    onClose: () => void;
    /** Called with the new processId after successful launch */
    onLaunched: (processId: string, workspaceId?: string, selectionId?: string) => void | Promise<void>;
}

export function RalphLaunchDialog({
    open,
    workspaceId,
    sourceSelectionId,
    sourceBaseUrl,
    sourceLabel,
    goalSpec,
    folderPath,
    workingDirectory,
    editable = false,
    resolvedAiSelection,
    attachmentCount = 0,
    title = tr('shared.launchRalphLoop'),
    confirmLabel = tr('shared.launchRalph'),
    onClose,
    onLaunched,
}: RalphLaunchDialogProps) {
    const source: RalphExecutionRepoSource = {
        workspaceId,
        selectionId: sourceSelectionId,
        baseUrl: sourceBaseUrl,
    };
    const repoSelection = useRalphExecutionRepoTargets({ open, source });
    const selectedWorkspaceId = repoSelection.selectedTarget?.workspaceId ?? workspaceId;
    const aiSelection = useModalJobAiSelection({ workspaceId: selectedWorkspaceId, mode: 'ralph' });
    const resolvedAi = resolvedAiSelection ?? aiSelection.resolved;
    const usesExternalAiSelection = !!resolvedAiSelection;
    const [launching, setLaunching] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [draftGoalSpec, setDraftGoalSpec] = useState(goalSpec);
    const worktreeFeatureEnabled = isGitWorktreeExecutionEnabled();
    const worktree = useWorktreeLaunchControls({ open });
    const selectedTargetApiBase = repoSelection.selectedTarget
        ? getRalphExecutionRepoApiBase(repoSelection.selectedTarget)
        : undefined;
    const worktreeSupported = useWorktreeCapability(selectedTargetApiBase, { enabled: worktreeFeatureEnabled });

    useEffect(() => {
        if (!open) return;
        setDraftGoalSpec(goalSpec);
        setError(null);
    }, [goalSpec, open]);

    if (!open) return null;

    const activeGoalSpec = editable ? draftGoalSpec : goalSpec;
    const trimmedGoalSpec = activeGoalSpec.trim();
    const missingGoalHeading = editable && !!trimmedGoalSpec && !/^##\s+Goal\b/im.test(trimmedGoalSpec);
    const attachmentsBlocked = attachmentCount > 0;

    async function handleLaunch() {
        const trimmed = activeGoalSpec.trim();
        if (!trimmed) {
            setError(editable ? tr('shared.goalSpecIsEmptyEnterA') : tr('shared.goalSpecIsEmptyEditThe'));
            return;
        }
        if (attachmentsBlocked) {
            setError(tr('shared.removeCountAttachmentsBeforeStartingFrom', { count: attachmentCount }));
            return;
        }
        const selectedTarget = repoSelection.selectedTarget;
        if (!selectedTarget) {
            setError(tr('shared.chooseARepositoryBeforeLaunchingRalph'));
            return;
        }
        setLaunching(true);
        setError(null);
        try {
            const config: NonNullable<RalphLaunchBody['config']> = {};
            if (resolvedAi.model) config.model = resolvedAi.model;
            if (resolvedAi.reasoningEffort) config.reasoningEffort = resolvedAi.reasoningEffort;
            if (resolvedAi.effortTier) config.effortTier = resolvedAi.effortTier;
            const sameTarget = isSameRalphExecutionTarget(repoSelection.sourceTarget, selectedTarget);
            const body: RalphLaunchBody = { goalSpec: trimmed, workspaceId: selectedTarget.workspaceId };
            if (resolvedAi.provider) body.provider = resolvedAi.provider;
            if (resolvedAi.autoProviderRouting) body.autoProviderRouting = true;
            if (sameTarget && folderPath) body.folderPath = folderPath;
            if (sameTarget && workingDirectory) body.workingDirectory = workingDirectory;
            if (Object.keys(config).length > 0) body.config = config;
            if (worktree.request) body.worktree = worktree.request as unknown as Record<string, unknown>;
            const result = await launchRalph(getRalphExecutionRepoApiBase(selectedTarget), body);
            const processId = typeof result?.processId === 'string' ? result.processId : '';
            if (!processId) {
                throw new Error(tr('shared.ralphLaunchDidNotReturnA'));
            }
            await onLaunched(processId, selectedTarget.workspaceId, selectedTarget.local
                ? selectedTarget.workspaceId
                : buildRemoteCloneKey(selectedTarget.serverId, selectedTarget.workspaceId));
        } catch (err) {
            setError(err instanceof Error ? err.message : tr('shared.failedToLaunchRalph'));
        } finally {
            setLaunching(false);
        }
    }

    return (
        <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/40"
            data-testid="ralph-launch-dialog"
            onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
        >
            <div className="bg-white dark:bg-[#252526] rounded-lg shadow-xl w-full max-w-lg mx-4 border border-[#e0e0e0] dark:border-[#3c3c3c]">
                {/* Header */}
                <div className="flex items-center justify-between px-4 py-3 border-b border-[#e0e0e0] dark:border-[#3c3c3c]">
                    <h2 className="text-sm font-semibold text-[#1e1e1e] dark:text-[#cccccc]">
                        {title}
                    </h2>
                    <button
                        type="button"
                        onClick={onClose}
                        className="text-[#848484] hover:text-[#1e1e1e] dark:hover:text-[#cccccc] text-sm"
                        aria-label={tr('common.close')}
                    >
                        ✕
                    </button>
                </div>

                {/* Body */}
                <div className="px-4 py-3 space-y-3">
                    <div className="text-xs text-[#848484]"><Tr k="shared.goalSourceSourceLabel" vars={{ sourceLabel }} tags={{ span: <span className="font-medium text-[#1e1e1e] dark:text-[#cccccc]" /> }} />
                    </div>

                    <RalphExecutionRepoSelector
                        groups={repoSelection.groups}
                        loading={repoSelection.loading}
                        loadError={repoSelection.loadError}
                        warnings={repoSelection.warnings}
                        sourceWarning={repoSelection.sourceWarning}
                        selectedKey={repoSelection.selectedKey}
                        onSelectedKeyChange={repoSelection.setSelectedKey}
                        disabled={launching}
                        testIdPrefix="ralph-launch"
                    />

                    <WorktreeLaunchControls
                        available={worktreeFeatureEnabled}
                        supported={worktreeSupported}
                        isGitRepo={repoSelection.selectedTarget?.isGitRepo}
                        enabled={worktree.enabled}
                        onEnabledChange={worktree.setEnabled}
                        baseRef={worktree.baseRef}
                        onBaseRefChange={worktree.setBaseRef}
                        disabled={launching}
                        testIdPrefix="ralph-launch"
                    />

                    {/* Provider/model/effort selector */}
                    <div>
                        <div className="block text-xs text-[#848484] mb-1">
                            {tr('shared.agent')}
                        </div>
                        {usesExternalAiSelection ? (
                            <div
                                className="text-xs rounded border border-[#d0d0d0] dark:border-[#3c3c3c] bg-[#f8f8f8] dark:bg-[#1f1f1f] px-2 py-1 text-[#5a5a5a] dark:text-[#cccccc]"
                                data-testid="ralph-launch-ai-summary"
                            >
                                <span className="font-medium">{resolvedAi.provider ?? tr('shared.auto')}</span>
                                <span className="text-[#848484]">
                                    {resolvedAi.effortTier
                                        ? <>{' '}{tr('shared.effortTierEffortTier', { effortTier: resolvedAi.effortTier })}</>
                                        : <>
                                            {' '}{tr('shared.modelModelEffortReasoningEffort', { model: resolvedAi.model ?? tr('shared.workspaceDefault'), reasoningEffort: resolvedAi.reasoningEffort ?? tr('shared.auto2') })}
                                        </>}
                                </span>
                            </div>
                        ) : (
                            <ModalJobAiControls
                                selection={aiSelection}
                                disabled={launching}
                                testIdPrefix="ralph-launch"
                            />
                        )}
                    </div>

                    <div>
                        <div className="text-xs text-[#848484] mb-1">{editable ? tr('shared.reviewGoal') : tr('shared.goalPreview')}</div>
                        <textarea
                            readOnly={!editable}
                            data-testid="ralph-goal-preview"
                            value={activeGoalSpec}
                            onChange={(e) => {
                                setDraftGoalSpec(e.target.value);
                                if (error) setError(null);
                            }}
                            rows={8}
                            className={
                                'w-full rounded border border-[#d0d0d0] dark:border-[#4a4a4a] text-xs text-[#1e1e1e] dark:text-[#cccccc] p-2 font-mono resize-y ' +
                                (editable
                                    ? 'bg-white dark:bg-[#1a1a1a]'
                                    : 'bg-[#f5f5f5] dark:bg-[#1a1a1a]')
                            }
                        />
                        <div className="text-[10px] text-[#848484] mt-0.5">
                            {editable ? tr('shared.editsHereAreUsedOnlyFor') : tr('shared.readOnlyPreviewEditInThe')}
                        </div>
                    </div>

                    {missingGoalHeading && (
                        <p className="text-xs text-amber-600 dark:text-amber-400" data-testid="ralph-goal-heading-warning">
                            {tr('shared.warningThisTextDoesNotContain')}
                        </p>
                    )}

                    {attachmentsBlocked && (
                        <p className="text-xs text-amber-600 dark:text-amber-400" data-testid="ralph-launch-attachment-warning">
                            {tr('shared.directGoalLaunchSendsGoalText', { count: attachmentCount })}
                        </p>
                    )}

                    {error && (
                        <p className="text-xs text-[#f14c4c]" data-testid="ralph-launch-error">
                            {error}
                        </p>
                    )}
                </div>

                {/* Footer */}
                <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-[#e0e0e0] dark:border-[#3c3c3c]">
                    <button
                        type="button"
                        onClick={onClose}
                        disabled={launching}
                        className="text-sm px-3 py-1.5 text-[#5a5a5a] dark:text-[#999] hover:text-[#1e1e1e] dark:hover:text-[#ccc]"
                    >
                        {tr('common.cancel')}
                    </button>
                    <button
                        type="button"
                        data-testid="ralph-launch-confirm-btn"
                        onClick={handleLaunch}
                        disabled={launching || repoSelection.loading || !repoSelection.selectedTarget || (editable && !trimmedGoalSpec) || attachmentsBlocked}
                        className={
                            'inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium text-white transition-colors ' +
                            (launching || repoSelection.loading || !repoSelection.selectedTarget || (editable && !trimmedGoalSpec) || attachmentsBlocked
                                ? 'bg-purple-400 cursor-not-allowed'
                                : 'bg-purple-600 hover:bg-purple-700')
                        }
                    >
                        {launching ? tr('shared.launching') : confirmLabel}
                    </button>
                </div>
            </div>
        </div>
    );
}
