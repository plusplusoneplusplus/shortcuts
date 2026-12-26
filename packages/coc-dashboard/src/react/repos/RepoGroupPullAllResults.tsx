/** Per-repo results of a repo-group "Pull all", shown as a small popover. */

import type { RepoGroupPullResult } from './repoGroupService';
import type { RepoGroupMemberGitInfo } from './useRepoGroupMemberGitInfo';
import { tr } from '../../i18n';

export interface RepoGroupPullAllResultsProps {
    results: readonly RepoGroupPullResult[];
    gitInfo: RepoGroupMemberGitInfo;
    /** Opens a member's Git history; only offered for live members. */
    onSelect: (memberId: string) => void;
    onClose: () => void;
}

type Tone = 'updated' | 'same' | 'skipped' | 'failed';

function describe(result: RepoGroupPullResult): { icon: string; tone: Tone; text: string } {
    switch (result.outcome) {
        case 'success':
            return result.updated === false
                ? { icon: '=', tone: 'same', text: tr('repos.alreadyUpToDate') }
                : { icon: '✓', tone: 'updated', text: tr('repos.pulled') };
        case 'skipped-dirty': return { icon: '⚠', tone: 'skipped', text: tr('repos.skippedUncommittedChanges') };
        case 'skipped-in-progress': return { icon: '⚠', tone: 'skipped', text: tr('repos.skippedRebaseMergeOrCherryPick') };
        case 'skipped-in-flight': return { icon: '⚠', tone: 'skipped', text: tr('repos.skippedAPullIsAlreadyRunning') };
        case 'skipped-precheck-error': return { icon: '⚠', tone: 'skipped', text: tr('repos.skippedCouldNotCheckTheWorking') };
        case 'skipped-stale':
            return { icon: '─', tone: 'skipped', text: result.message === 'workspace-removed' ? tr('repos.skippedWorkspaceRemoved') : tr('repos.skippedPathMissing') };
        case 'failed-conflict': return { icon: '✗', tone: 'failed', text: result.message ?? tr('repos.conflictRebaseAborted') };
        default: return { icon: '✗', tone: 'failed', text: result.message ?? tr('repos.pullFailed') };
    }
}

const TONE_CLASS: Record<Tone, string> = {
    updated: 'text-success dark:text-[#89d185]',
    same: 'text-ink-soft dark:text-ink-dark-faint',
    skipped: 'text-[#b26b00] dark:text-[#cca700]',
    failed: 'text-danger dark:text-danger-dark',
};

export function summarizePullAll(results: readonly RepoGroupPullResult[]): string {
    const counts = { updated: 0, same: 0, skipped: 0, failed: 0 };
    for (const result of results) counts[describe(result).tone]++;
    const parts = [
        counts.updated && tr('repos.updatedUpdated', { updated: counts.updated }),
        counts.same && tr('repos.sameUpToDate', { same: counts.same }),
        counts.skipped && tr('repos.skippedSkipped', { skipped: counts.skipped }),
        counts.failed && tr('repos.failedFailed', { failed: counts.failed }),
    ].filter(Boolean);
    return tr('repos.pullAllParts', { parts: parts.join(', ') || tr('repos.noRepos') });
}

export function RepoGroupPullAllResults({ results, gitInfo, onSelect, onClose }: RepoGroupPullAllResultsProps) {
    return (
        <div
            className="absolute right-2 top-1 z-40 w-[360px] max-w-[calc(100%-16px)] rounded border border-line-strong dark:border-line-dark-strong bg-white dark:bg-panel-dark shadow-lg text-xs"
            role="dialog"
            aria-label={tr('repos.pullAllResults')}
            data-testid="repo-group-pull-all-results"
        >
            <div className="flex items-center justify-between px-3 py-1.5 border-b border-line dark:border-line-dark font-medium text-ink dark:text-ink-dark">
                <span data-testid="repo-group-pull-all-summary">{summarizePullAll(results)}</span>
                <button
                    type="button"
                    className="px-1 text-ink-soft dark:text-ink-dark-faint hover:text-ink dark:hover:text-ink-dark"
                    onClick={onClose}
                    aria-label={tr('common.close')}
                    data-testid="repo-group-pull-all-close"
                >
                    ✕
                </button>
            </div>
            <ul className="max-h-[280px] overflow-y-auto py-1">
                {results.map(result => {
                    const { icon, tone, text } = describe(result);
                    const selectable = result.outcome !== 'skipped-stale';
                    return (
                        <li key={result.workspaceId}>
                            <button
                                type="button"
                                className="flex w-full items-center gap-2 px-3 py-0.5 text-left hover:bg-panel dark:hover:bg-hover-dark disabled:hover:bg-transparent disabled:cursor-default"
                                onClick={() => onSelect(result.workspaceId)}
                                disabled={!selectable}
                                title={result.message}
                                data-testid="repo-group-pull-all-row"
                                data-member={result.workspaceId}
                                data-outcome={result.outcome}
                            >
                                <span className={`w-3 shrink-0 text-center ${TONE_CLASS[tone]}`}>{icon}</span>
                                <span className="w-[96px] shrink-0 truncate text-ink dark:text-ink-dark">{result.name || result.workspaceId}</span>
                                <span className="w-[56px] shrink-0 truncate text-ink-faint">{gitInfo[result.workspaceId]?.branch ?? ''}</span>
                                <span className={`min-w-0 flex-1 truncate ${TONE_CLASS[tone]}`}>{text}</span>
                            </button>
                        </li>
                    );
                })}
            </ul>
        </div>
    );
}
