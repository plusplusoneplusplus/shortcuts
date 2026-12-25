import type { PullRequest, PullRequestCheck } from './pr-utils';

export type MergeMethod = 'squash' | 'merge' | 'rebase';

export const MERGE_METHODS: readonly MergeMethod[] = ['squash', 'merge', 'rebase'];

export type MergeBlock = 'notOpen' | 'draft' | 'conflicts' | 'checksFailing' | 'checksRunning' | 'checksLoading' | 'checksUnavailable' | 'blocked';

/** Why the page can't offer a merge right now; null when it can. */
export function mergeBlock(pr: PullRequest, checks: readonly PullRequestCheck[], checksLoadFailed = false, checksLoading = false): MergeBlock | null {
    if (pr.status === 'draft' || pr.isDraft) return 'draft';
    if (pr.status !== 'open') return 'notOpen';
    if (pr.mergeability?.state === 'conflicting') return 'conflicts';
    if (checks.some(check => check.status === 'failure')) return 'checksFailing';
    if (checks.some(check => check.status === 'running' || check.status === 'pending')) return 'checksRunning';
    if (checksLoading) return 'checksLoading';
    if (checksLoadFailed) return 'checksUnavailable';
    if (pr.mergeability?.state === 'blocked') return 'blocked';
    return null;
}
