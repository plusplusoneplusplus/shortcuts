import { useCallback, useEffect, useMemo, useState } from 'react';
import { type WorkspaceInfo } from '@plusplusoneplusplus/coc-shared/coc';
import type { RunResponse } from '@plusplusoneplusplus/coc-api';
import type { RepoGit } from '../../repos/repoGitRead';
import { getSpaCocClient, getSpaCocClientErrorMessage } from '../../api/cocClient';
import { listWorkspaces, getWorkspaceGitInfoBatch, listRemoteWorkspaceTargetSources } from '../../repos/repositoryService';
import { Dialog } from '../../ui/Dialog';
import type { GitCommitItem } from './commits/CommitList';
import {
    buildCrossCloneCherryPickTargetGroupsFromSources,
    LOCAL_COC_SERVER_ID,
    LOCAL_COC_SERVER_LABEL,
    normalizeWorkspaceRemoteUrl,
    type CrossCloneCherryPickTarget,
    type CrossCloneCherryPickWorkspaceSource,
} from './crossCloneCherryPickTargets';
import { gitService } from './gitService';
import { cherryPickTransfer } from '../../utils/serverRegistry';
import { tr } from '../../../i18n';
import { Tr } from '../../../i18n/Tr';

interface CrossCloneCherryPickModalProps {
    open: boolean;
    sourceWorkspaceId: string;
    sourceWorkspace?: WorkspaceInfo;
    sourceBranch?: string;
    /** Commits to transfer, ordered oldest-first. */
    commits: GitCommitItem[];
    onClose: () => void;
    /** The applied Run answer and the target repo's display name. */
    onApplied?: (result: RunResponse, targetName: string) => void;
}

export function CrossCloneCherryPickModal({
    open,
    sourceWorkspaceId,
    sourceWorkspace,
    sourceBranch,
    commits,
    onClose,
    onApplied,
}: CrossCloneCherryPickModalProps) {
    const [workspaces, setWorkspaces] = useState<WorkspaceInfo[]>([]);
    const [gitInfoResults, setGitInfoResults] = useState<Record<string, RepoGit | null>>({});
    const [remoteTargetSources, setRemoteTargetSources] = useState<CrossCloneCherryPickWorkspaceSource[]>([]);
    const [remoteLoadWarnings, setRemoteLoadWarnings] = useState<string[]>([]);
    const [loadingTargets, setLoadingTargets] = useState(false);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [selectedTargetKey, setSelectedTargetKey] = useState<string>('');
    const [stashAndContinue, setStashAndContinue] = useState(false);
    const [applying, setApplying] = useState(false);
    const [applyError, setApplyError] = useState<string | null>(null);
    const [result, setResult] = useState<RunResponse | null>(null);
    const [resultServerLabel, setResultServerLabel] = useState<string | null>(null);

    useEffect(() => {
        if (!open) return;
        let cancelled = false;
        setLoadingTargets(true);
        setLoadError(null);
        setApplyError(null);
        setResult(null);
        setResultServerLabel(null);
        setSelectedTargetKey('');
        setStashAndContinue(false);
        setRemoteTargetSources([]);
        setRemoteLoadWarnings([]);

        listWorkspaces()
            .then(async workspaceList => {
                const [response, remoteTargetResult] = await Promise.all([
                    workspaceList.length > 0
                        ? getWorkspaceGitInfoBatch(workspaceList.map(workspace => workspace.id))
                        : Promise.resolve({}),
                    listRemoteWorkspaceTargetSources().catch(error => ({
                        sources: [],
                        warnings: [getSpaCocClientErrorMessage(error, tr('git.failedToLoadRemoteCoCWorkspaces'))],
                    })),
                ]);
                if (cancelled) return;
                setWorkspaces(workspaceList);
                setGitInfoResults(response);
                setRemoteTargetSources(remoteTargetResult.sources.map(source => ({
                    server: {
                        id: source.server.id,
                        label: source.server.label || source.server.id,
                        local: false,
                    },
                    workspaces: source.workspaces,
                    gitInfoResults: source.gitInfoResults,
                })));
                setRemoteLoadWarnings(remoteTargetResult.warnings);
            })
            .catch(error => {
                if (cancelled) return;
                setLoadError(getSpaCocClientErrorMessage(error, tr('git.failedToLoadRegisteredWorkspaces')));
                setWorkspaces([]);
                setGitInfoResults({});
                setRemoteTargetSources([]);
                setRemoteLoadWarnings([]);
            })
            .finally(() => {
                if (!cancelled) setLoadingTargets(false);
            });

        return () => {
            cancelled = true;
        };
    }, [open]);

    const resolvedSourceWorkspace = useMemo(
        () => workspaces.find(workspace => workspace.id === sourceWorkspaceId) ?? sourceWorkspace,
        [sourceWorkspace, sourceWorkspaceId, workspaces],
    );
    const sourceGitInfo = gitInfoResults[sourceWorkspaceId] ?? null;
    const sourceRemoteUrl = normalizeWorkspaceRemoteUrl(resolvedSourceWorkspace, sourceGitInfo);
    const targetSources = useMemo<CrossCloneCherryPickWorkspaceSource[]>(() => [
        {
            server: {
                id: LOCAL_COC_SERVER_ID,
                label: LOCAL_COC_SERVER_LABEL,
                local: true,
            },
            workspaces,
            gitInfoResults,
        },
        ...remoteTargetSources,
    ], [gitInfoResults, remoteTargetSources, workspaces]);
    const targetGroups = useMemo(
        () => buildCrossCloneCherryPickTargetGroupsFromSources(
            {
                serverId: LOCAL_COC_SERVER_ID,
                workspaceId: sourceWorkspaceId,
                remoteUrl: sourceRemoteUrl,
                name: resolvedSourceWorkspace?.name,
                rootPath: resolvedSourceWorkspace?.rootPath,
            },
            targetSources,
        ),
        [resolvedSourceWorkspace, sourceRemoteUrl, sourceWorkspaceId, targetSources],
    );
    const targets = useMemo(() => targetGroups.flatMap(group => group.targets), [targetGroups]);
    const selectedTarget = targets.find(target => target.key === selectedTargetKey) ?? null;

    useEffect(() => {
        if (!open || selectedTargetKey) return;
        const defaultTarget = targets.find(target => target.recommended && !target.disabledReason)
            ?? targets.find(target => !target.disabledReason)
            ?? targets[0];
        if (defaultTarget) setSelectedTargetKey(defaultTarget.key);
    }, [open, selectedTargetKey, targets]);

    useEffect(() => {
        setStashAndContinue(false);
        setApplyError(null);
        setResult(null);
        setResultServerLabel(null);
    }, [selectedTargetKey]);

    const handleApply = useCallback(async () => {
        if (commits.length === 0 || !selectedTarget || selectedTarget.disabledReason) return;
        const hashes = commits.map(commit => commit.hash);
        const targetName = selectedTarget.workspace.name || selectedTarget.workspace.id;
        setApplying(true);
        setApplyError(null);
        setResult(null);
        setResultServerLabel(null);
        try {
            if (selectedTarget.server.local) {
                const git = gitService(getSpaCocClient());
                const exported = await git.diff({ repoId: sourceWorkspaceId, source: { case: 'formatPatch', value: { shas: hashes } } });
                const response = await git.run({
                    repoId: selectedTarget.workspace.id,
                    op: { case: 'applyPatch', value: { patch: exported.diff, stash: stashAndContinue, source: exported.patchSource } },
                });
                if (!response.success) throw new ApplyRefused(response);
                setResultServerLabel(selectedTarget.server.label);
                setResult(response);
                onApplied?.(response, targetName);
            } else {
                const response = await cherryPickTransfer({
                    source: {
                        serverId: LOCAL_COC_SERVER_ID,
                        workspaceId: sourceWorkspaceId,
                        commitHashes: hashes,
                    },
                    target: {
                        serverId: selectedTarget.server.id,
                        workspaceId: selectedTarget.workspace.id,
                        stashAndContinue,
                    },
                });
                if (!response.result.success) throw new ApplyRefused(response.result);
                setResultServerLabel(response.target.server.label || selectedTarget.server.label);
                setResult(response.result);
                onApplied?.(response.result, targetName);
            }
        } catch (error) {
            setApplyError(getApplyErrorMessage(error, commits.length));
        } finally {
            setApplying(false);
        }
    }, [commits, onApplied, selectedTarget, sourceWorkspaceId, stashAndContinue]);

    if (commits.length === 0) return null;

    const sourceName = resolvedSourceWorkspace?.name || sourceWorkspaceId;
    const sourceBranchLabel = sourceGitInfo?.branch ?? sourceBranch ?? tr('git.unknownLower');
    const selectedIsDirty = selectedTarget?.gitInfo?.dirty === true;
    const canApply = Boolean(selectedTarget)
        && !selectedTarget?.disabledReason
        && !applying
        && (!selectedIsDirty || stashAndContinue);

    return (
        <Dialog
            open={open}
            onClose={applying ? () => {} : onClose}
            title={tr('git.cherryPickToAnotherClone')}
            className="max-w-[760px]"
            disableClose={applying}
            footer={(
                <>
                    <button
                        type="button"
                        className="px-3 py-1.5 text-xs rounded border border-[#c8c8c8] dark:border-line-dark-strong text-[#333] dark:text-[#ddd] hover:bg-panel dark:hover:bg-[#333]"
                        onClick={onClose}
                        disabled={applying}
                    >
                        {tr('common.close')}
                    </button>
                    <button
                        type="button"
                        className="px-3 py-1.5 text-xs rounded bg-accent text-white disabled:opacity-50 disabled:cursor-not-allowed hover:bg-accent-strong"
                        onClick={() => { void handleApply(); }}
                        disabled={!canApply}
                    >
                        {applying ? tr('git.applying') : tr('git.applyPatch')}
                    </button>
                </>
            )}
        >
            <div className="flex flex-col gap-4" data-testid="cross-clone-cherry-pick-modal">
                <section className="rounded border border-line dark:border-line-dark bg-[#fafafa] dark:bg-[#1f1f1f] p-3">
                    <div className="text-xs uppercase tracking-[0.07em] text-ink-soft dark:text-ink-dark-faint mb-2">{tr('git.source')}</div>
                    <div className="grid gap-1 text-sm">
                        <div><span className="font-medium">{tr('git.workspace')}</span> {sourceName}</div>
                        <div><span className="font-medium">{tr('git.server')}</span> {LOCAL_COC_SERVER_LABEL}</div>
                        <div><span className="font-medium">{tr('git.branch')}</span> {sourceBranchLabel}</div>
                        {commits.length === 1 ? (
                            <div><span className="font-medium">{tr('git.commit')}</span> {commits[0].shortHash} - {commits[0].subject}</div>
                        ) : (
                            <div>
                                <Tr k="git.commitsCountOldestNewest" vars={{ count: commits.length }} tags={{ span: <span className="font-medium" /> }} /><ul className="mt-1 ml-4 list-disc" data-testid="cross-clone-cherry-pick-commit-list">
                                    {commits.map(commit => (
                                        <li key={commit.hash} className="text-xs">
                                            <span className="font-mono">{commit.shortHash}</span> {commit.subject}
                                        </li>
                                    ))}
                                </ul>
                            </div>
                        )}
                        <div><span className="font-medium">{tr('git.remote')}</span> {sourceRemoteUrl || tr('git.noRemoteDetected')}</div>
                    </div>
                </section>

                <section>
                    <div className="flex items-center justify-between gap-3 mb-2">
                        <div>
                            <div className="text-xs uppercase tracking-[0.07em] text-ink-soft dark:text-ink-dark-faint">{tr('git.targetWorkspace')}</div>
                            <div className="text-xs text-ink-soft dark:text-ink-dark-faint">{tr('git.registeredWorkspacesOnTheCurrentCoC')}</div>
                        </div>
                    </div>

                    {remoteLoadWarnings.length > 0 && (
                        <div className="mb-2 rounded border border-[#f1d18a] dark:border-[#5a4218] bg-[#fff8e1] dark:bg-[#2a210f] p-2 text-xs text-[#5f4200] dark:text-[#ffdf91]">
                            {tr('git.someRemoteCoCTargetsWereSkipped', { remoteLoadWarnings: remoteLoadWarnings.join('; ') })}
                        </div>
                    )}

                    {loadingTargets ? (
                        <div className="text-sm text-ink-soft dark:text-ink-dark-faint">{tr('git.loadingRegisteredWorkspacesAndRemoteCoC')}</div>
                    ) : loadError ? (
                        <div className="rounded border border-[#f2c8c8] dark:border-[#5a2a2a] bg-[#fff5f5] dark:bg-[#2a1717] p-3 text-sm text-[#b00020] dark:text-danger-dark">
                            {loadError}
                        </div>
                    ) : targets.length === 0 ? (
                        <div className="rounded border border-line dark:border-line-dark p-3 text-sm text-ink-soft dark:text-ink-dark-faint">
                            {tr('git.noOtherClonesOfThisRepository')}
                        </div>
                    ) : (
                        <div className="max-h-[320px] overflow-y-auto rounded border border-line dark:border-line-dark" role="radiogroup" aria-label={tr('git.targetWorkspace')}>
                            {targetGroups.map(group => (
                                <div key={group.key}>
                                    <div className="sticky top-0 z-[1] flex items-center gap-2 border-b border-line dark:border-line-dark bg-[#f5f5f5] dark:bg-panel-dark px-3 py-1.5 text-[11px] font-semibold uppercase tracking-[0.07em] text-ink-soft dark:text-ink-dark-faint">
                                        <span>{group.label}</span>
                                        <span className={remoteBadgeClass(group.remoteStatus)}>{remoteStatusLabel(group.remoteStatus)}</span>
                                    </div>
                                    {group.targets.map(target => (
                                        <label
                                            key={target.key}
                                            className={`flex cursor-pointer items-start gap-3 border-b border-[#eeeeee] dark:border-[#333] px-3 py-2 last:border-b-0 ${target.disabledReason ? 'opacity-60 cursor-not-allowed' : 'hover:bg-[#f8fbff] dark:hover:bg-[#1b2733]'}`}
                                        >
                                            <input
                                                type="radio"
                                                className="mt-1"
                                                name="cross-clone-cherry-pick-target"
                                                value={target.key}
                                                checked={selectedTargetKey === target.key}
                                                disabled={Boolean(target.disabledReason)}
                                                onChange={() => setSelectedTargetKey(target.key)}
                                            />
                                            <span className="min-w-0 flex-1">
                                                <span className="flex flex-wrap items-center gap-2">
                                                    <span className="font-medium text-ink dark:text-[#ddd]">{target.workspace.name || target.workspace.id}</span>
                                                    <span className="rounded bg-[#eeeeee] dark:bg-[#333] px-1.5 py-0.5 text-[10px] text-ink-soft dark:text-[#aaa]">{target.server.label}</span>
                                                    {target.recommended && <span className="rounded bg-[#e6f4ea] dark:bg-[#183a24] px-1.5 py-0.5 text-[10px] text-success dark:text-[#7ee787]">{tr('git.recommended')}</span>}
                                                    <span className={dirtyStateClass(target.gitInfo)}>
                                                        {dirtyStateLabel(target.gitInfo)}
                                                    </span>
                                                </span>
                                                <span className="mt-0.5 block text-xs text-ink-soft dark:text-ink-dark-faint">
                                                    {tr('git.branchBranchWorkspace', { branch: target.gitInfo?.branch || tr('git.unknown'), workspace: getWorkspaceDisplayPath(target.workspace) })}
                                                </span>
                                                <span className="mt-0.5 block text-xs text-ink-soft dark:text-ink-dark-faint">
                                                    {tr('git.remoteNormalizedRemoteUrl', { normalizedRemoteUrl: target.normalizedRemoteUrl || tr('git.noRemoteDetected') })}
                                                </span>
                                                {target.disabledReason && (
                                                    <span className="mt-1 block text-xs text-[#b00020] dark:text-danger-dark">{target.disabledReason}</span>
                                                )}
                                            </span>
                                        </label>
                                    ))}
                                </div>
                            ))}
                        </div>
                    )}
                </section>

                {selectedTarget && (
                    <section className="rounded border border-line dark:border-line-dark p-3 text-sm">
                        <div className="font-medium mb-1">{tr('git.selectedTarget')}</div>
                        <div className="grid gap-1 text-xs text-ink-soft dark:text-ink-dark-faint">
                            <div>{tr('git.serverLabel', { label: selectedTarget.server.label })}</div>
                            <div>{tr('git.workspaceName', { name: selectedTarget.workspace.name || selectedTarget.workspace.id })}</div>
                            <div>{tr('git.branchBranch', { branch: selectedTarget.gitInfo?.branch || tr('git.unknown') })}</div>
                            <div>{tr('git.dirtyStateGitInfo', { gitInfo: dirtyStateLabel(selectedTarget.gitInfo).toLowerCase() })}</div>
                            <div>{tr('git.remoteStatusRemoteStatus', { remoteStatus: remoteStatusLabel(selectedTarget.remoteStatus) })}</div>
                        </div>
                    </section>
                )}

                {selectedTarget?.gitInfo?.dirty && (
                    <label className="rounded border border-[#f1d18a] dark:border-[#5a4218] bg-[#fff8e1] dark:bg-[#2a210f] p-3 text-sm text-[#5f4200] dark:text-[#ffdf91] flex gap-2">
                        <input
                            type="checkbox"
                            checked={stashAndContinue}
                            onChange={event => setStashAndContinue(event.target.checked)}
                        />
                        <span>
                            {tr('git.stashTargetWorkspaceChangesBeforeApplying')}
                        </span>
                    </label>
                )}

                {applyError && (
                    <div className="rounded border border-[#f2c8c8] dark:border-[#5a2a2a] bg-[#fff5f5] dark:bg-[#2a1717] p-3 text-sm text-[#b00020] dark:text-danger-dark" data-testid="cross-clone-cherry-pick-error">
                        {applyError}
                    </div>
                )}

                {result && (
                    <div className="rounded border border-[#b7dfc4] dark:border-[#285a35] bg-[#f1fff4] dark:bg-[#122518] p-3 text-sm text-[#1a5e2b] dark:text-[#7ee787]" data-testid="cross-clone-cherry-pick-success">
                        {tr('git.appliedValueToValue2NameOn', { value: commits.length > 1 ? `${tr('git.appliedCountOfCountCommits', { appliedCount: result.appliedCount || commits.length, count: commits.length })} ` : '', value2: resultServerLabel ? `${resultServerLabel} / ` : '', name: selectedTarget ? selectedTarget.workspace.name || selectedTarget.workspace.id : '', targetBranch: result.targetBranch || tr('git.unknownBranch'), value3: result.sha ? ` ${tr('git.newHeadSha', { sha: result.sha })}` : '' })}
                    </div>
                )}
            </div>
        </Dialog>
    );
}

function remoteStatusLabel(status: CrossCloneCherryPickTarget['remoteStatus']): string {
    return status === 'same-remote' ? tr('git.sameRemote') : tr('git.remoteUnknown');
}

function remoteBadgeClass(status: CrossCloneCherryPickTarget['remoteStatus']): string {
    if (status === 'same-remote') return 'rounded bg-[#e6f4ea] dark:bg-[#183a24] px-1.5 py-0.5 text-[10px] text-success dark:text-[#7ee787]';
    return 'rounded bg-[#eeeeee] dark:bg-[#333] px-1.5 py-0.5 text-[10px] text-ink-soft dark:text-[#aaa]';
}

function getWorkspaceDisplayPath(workspace: WorkspaceInfo): string {
    return String(workspace.alias || workspace.path || workspace.rootPath || workspace.id);
}

function dirtyStateLabel(gitInfo: RepoGit | null): string {
    if (!gitInfo) return tr('common.unknown');
    return gitInfo.dirty ? tr('git.dirty') : tr('git.clean');
}

function dirtyStateClass(gitInfo: RepoGit | null): string {
    if (!gitInfo) return 'text-[11px] text-ink-soft dark:text-ink-dark-faint';
    return gitInfo.dirty
        ? 'text-[11px] text-[#b26a00] dark:text-[#ffb74d]'
        : 'text-[11px] text-success dark:text-[#7ee787]';
}

/** A target that refused the patch (dirty tree, conflicts, repo-mismatch), with its Run answer. */
class ApplyRefused extends Error {
    constructor(readonly run: RunResponse) {
        super(run.message || tr('git.cherryPickTransferFailed'));
    }
}

function getApplyErrorMessage(error: unknown, commitCount = 1): string {
    if (error instanceof ApplyRefused) {
        const r = error.run;
        if (r.conflicts) {
            const progress = commitCount > 1
                ? `${tr('git.appliedAppliedCountOfCommitCountCommitsCommit', { appliedCount: r.appliedCount, commitCount, appliedCount2: r.appliedCount + 1 })} `
                : '';
            return tr('git.progressCherryPickTransferHasConflicts', { progress });
        }
        if (r.code === 'repo-mismatch') {
            return tr('git.theTargetWorkspaceIsNotA');
        }
        if (r.dirty) {
            return tr('git.theTargetWorkspaceHasUncommittedChanges');
        }
        return error.message;
    }
    return getSpaCocClientErrorMessage(error, tr('git.cherryPickTransferFailed'));
}
