/** Per-repo results of a repo-group "Pull all", shown as a small popover. */

import type { RepoGroupPullResult } from './repoGroupService';
import type { RepoGroupMemberGitInfo } from './useRepoGroupMemberGitInfo';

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
                ? { icon: '=', tone: 'same', text: 'already up to date' }
                : { icon: '✓', tone: 'updated', text: 'pulled' };
        case 'skipped-dirty': return { icon: '⚠', tone: 'skipped', text: 'skipped: uncommitted changes' };
        case 'skipped-in-progress': return { icon: '⚠', tone: 'skipped', text: 'skipped: rebase, merge, or cherry-pick in progress' };
        case 'skipped-in-flight': return { icon: '⚠', tone: 'skipped', text: 'skipped: a pull is already running' };
        case 'skipped-precheck-error': return { icon: '⚠', tone: 'skipped', text: 'skipped: could not check the working tree' };
        case 'skipped-stale':
            return { icon: '─', tone: 'skipped', text: result.message === 'workspace-removed' ? 'skipped: workspace removed' : 'skipped: path missing' };
        case 'failed-conflict': return { icon: '✗', tone: 'failed', text: result.message ?? 'conflict, rebase aborted' };
        default: return { icon: '✗', tone: 'failed', text: result.message ?? 'pull failed' };
    }
}

const TONE_CLASS: Record<Tone, string> = {
    updated: 'text-[#16825d] dark:text-[#89d185]',
    same: 'text-[#616161] dark:text-[#999]',
    skipped: 'text-[#b26b00] dark:text-[#cca700]',
    failed: 'text-[#d32f2f] dark:text-[#f48771]',
};

export function summarizePullAll(results: readonly RepoGroupPullResult[]): string {
    const counts = { updated: 0, same: 0, skipped: 0, failed: 0 };
    for (const result of results) counts[describe(result).tone]++;
    const parts = [
        counts.updated && `${counts.updated} updated`,
        counts.same && `${counts.same} up to date`,
        counts.skipped && `${counts.skipped} skipped`,
        counts.failed && `${counts.failed} failed`,
    ].filter(Boolean);
    return `Pull all — ${parts.join(', ') || 'no repos'}`;
}

export function RepoGroupPullAllResults({ results, gitInfo, onSelect, onClose }: RepoGroupPullAllResultsProps) {
    return (
        <div
            className="absolute right-2 top-1 z-40 w-[360px] max-w-[calc(100%-16px)] rounded border border-[#d0d0d0] dark:border-[#555] bg-white dark:bg-[#252526] shadow-lg text-xs"
            role="dialog"
            aria-label="Pull all results"
            data-testid="repo-group-pull-all-results"
        >
            <div className="flex items-center justify-between px-3 py-1.5 border-b border-[#e0e0e0] dark:border-[#3c3c3c] font-medium text-[#1e1e1e] dark:text-[#ccc]">
                <span data-testid="repo-group-pull-all-summary">{summarizePullAll(results)}</span>
                <button
                    type="button"
                    className="px-1 text-[#616161] dark:text-[#999] hover:text-[#1e1e1e] dark:hover:text-[#ccc]"
                    onClick={onClose}
                    aria-label="Close"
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
                                className="flex w-full items-center gap-2 px-3 py-0.5 text-left hover:bg-[#f3f3f3] dark:hover:bg-[#2a2d2e] disabled:hover:bg-transparent disabled:cursor-default"
                                onClick={() => onSelect(result.workspaceId)}
                                disabled={!selectable}
                                title={result.message}
                                data-testid="repo-group-pull-all-row"
                                data-member={result.workspaceId}
                                data-outcome={result.outcome}
                            >
                                <span className={`w-3 shrink-0 text-center ${TONE_CLASS[tone]}`}>{icon}</span>
                                <span className="w-[96px] shrink-0 truncate text-[#1e1e1e] dark:text-[#ccc]">{result.name || result.workspaceId}</span>
                                <span className="w-[56px] shrink-0 truncate text-[#848484]">{gitInfo[result.workspaceId]?.branch ?? ''}</span>
                                <span className={`min-w-0 flex-1 truncate ${TONE_CLASS[tone]}`}>{text}</span>
                            </button>
                        </li>
                    );
                })}
            </ul>
        </div>
    );
}
