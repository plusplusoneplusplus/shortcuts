/**
 * CommitRowBadges — the right-hand mini-flag cluster on a commit row:
 * active comment count, fixup count, merge, and unpushed.
 */

import type { GitCommitItem } from './commitListTypes';
import type { CommitRowViewModel } from './commitRowViewModel';
import { tr } from '../../../../i18n';

export function CommitRowBadges({ commit, vm }: { commit: GitCommitItem; vm: CommitRowViewModel }) {
    const { commentCount, hasFixups, targetGroup, groupColor, isMerge, isUnpushed } = vm;
    return (
        <span className="flex items-center gap-1 flex-shrink-0 self-center">
            {commentCount > 0 && (
                <span
                    className="inline-flex items-center justify-center min-w-[15px] h-[15px] px-1 rounded-full text-[9px] font-semibold border border-accent/30 dark:border-accent-dark/35 bg-accent-tint dark:bg-accent-dark/15 text-accent dark:text-accent-dark tabular-nums"
                    title={tr('git.countActiveComments', { count: commentCount })}
                    data-testid={`commit-comment-badge-${commit.hash}`}
                >
                    {commentCount}
                </span>
            )}
            {hasFixups && (
                <span
                    className="inline-flex items-center justify-center min-w-[15px] h-[15px] px-1 rounded-full text-[9px] font-semibold border border-[#f5d9a1] bg-[#fff8c5] dark:bg-[#9a6700]/25 text-[#9a6700] dark:text-[#ffb74d] tabular-nums whitespace-nowrap"
                    style={{ color: groupColor }}
                    title={tr('git.fixupsValue', { value: targetGroup!.fixupHashes.map(h => h.substring(0, 7)).join(', ') })}
                    data-testid={`fixup-count-${commit.shortHash}`}
                >
                    {tr('git.countFix', { count: targetGroup!.fixupHashes.length })}
                </span>
            )}
            {isMerge && (
                <span
                    className="inline-flex items-center justify-center w-[15px] h-[15px] rounded-full text-[9px] font-semibold border border-[#8250df]/30 dark:border-[#a371f7]/35 bg-[#f3e8ff] dark:bg-[#a371f7]/15 text-[#8250df] dark:text-[#a371f7]"
                    title={tr('git.mergeCommit')}
                    data-testid={`commit-merge-flag-${commit.shortHash}`}
                    aria-label={tr('git.mergeCommit')}
                >
                    M
                </span>
            )}
            {isUnpushed && (
                <span
                    className="inline-flex items-center justify-center w-[15px] h-[15px] rounded-full text-[9px] font-semibold border border-[#f5d9a1] bg-[#fff8c5] dark:bg-[#9a6700]/25 text-[#9a6700] dark:text-[#ffb74d]"
                    title={tr('git.unpushedCommit')}
                    data-testid={`commit-unpushed-flag-${commit.shortHash}`}
                    aria-label={tr('git.unpushedCommit')}
                >
                    ↑
                </span>
            )}
        </span>
    );
}
