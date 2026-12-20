/**
 * Prompts the `ci-failure` condition monitor injects into the originating
 * conversation. The CI-fix and conflict-repair texts live in coc-shared
 * (`ci-fix-prompt.ts`), shared with the dashboard's "Fix now" button; this
 * file adds the conflict give-up notice.
 */

export {
    buildBranchDeliveryContract,
    buildCiFixPrompt as buildCiFailurePrompt,
    buildConflictRepairPrompt,
    buildLogExcerptBlock,
    type CiFixCheck as CiFailingCheck,
} from '@plusplusoneplusplus/coc-shared/coc';

/** Strip the trailing "; human action required" from a repair status. */
function plainReason(reason: string): string {
    return reason.replace(/;\s*human action required\s*$/i, '').trim();
}

/**
 * The display-only note posted in the owner thread when automatic conflict
 * repair stops for a PR/head/base: what happened and what to do next.
 */
export function buildConflictGaveUpNotice(args: {
    prNumber: string | number; reason: string; headRef?: string; baseRef?: string;
}): string {
    const base = args.baseRef ? `\`${args.baseRef}\`` : 'the target branch';
    const head = args.headRef ? `\`${args.headRef}\`` : 'the PR branch';
    return [
        `Auto-fix couldn't resolve the merge conflict on PR #${args.prNumber}: ${plainReason(args.reason)}.`,
        `Merge ${base} into ${head}, resolve the conflict and push, or ask this thread to do it.`,
        'Auto-fix tries again on its own once the PR has a new commit.',
    ].join(' ');
}

/**
 * Steered into the owner thread's running turn when its PR becomes (or stays)
 * conflicted after a push or after the target branch moved, so a long turn
 * does not finish unaware that its PR cannot merge.
 */
export function buildConflictHeadsUp(args: {
    prNumber: string | number; headRef?: string; baseRef?: string; headSha?: string; baseSha?: string;
}): string {
    const base = args.baseRef ? `\`${args.baseRef}\`` : 'the target branch';
    const head = args.headRef ? `\`${args.headRef}\`` : 'the PR branch';
    const at = args.headSha && args.baseSha ? ` (head ${args.headSha.slice(0, 7)}, ${base} at ${args.baseSha.slice(0, 7)})` : '';
    return [
        `PR #${args.prNumber} now has a merge conflict with ${base}${at}.`,
        `Before you finish this turn, merge the latest ${base} into ${head}, resolve the conflict and push.`,
        'A queued conflict-fix request is dropped on its own once the PR has a new commit.',
    ].join(' ');
}
