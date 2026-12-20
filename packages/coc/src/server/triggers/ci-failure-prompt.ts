/**
 * Prompts the `ci-failure` condition monitor injects into the originating
 * conversation. Rust owns the CI-fix and conflict-repair texts; the dashboard
 * keeps its browser implementation and generated contracts. This
 * file adds the conflict give-up notice.
 */

export {
    buildBranchDeliveryContract,
    buildCiFixPrompt as buildCiFailurePrompt,
    buildConflictRepairPrompt,
    buildLogExcerptBlock,
    type CiFixCheck as CiFailingCheck,
} from '@plusplusoneplusplus/coc-native';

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

/** A failed CI job classified as a CI infrastructure failure. */
export interface CiInfraFailedJob {
    name: string;
    reason: string;
}

/** Why a CI-fix turn names infrastructure failures. */
export type CiInfraPromptMode =
    /** Some failures are real: fix those, leave the infra ones to the next CI run. */
    | 'mixed'
    /** Every failure is infra, but CoC could not re-run the jobs itself. */
    | 'rerun-unavailable'
    /** Every failure is infra and CoC already re-ran them once (or used its rerun budget). */
    | 'already-rerun';

function infraJobLines(jobs: readonly CiInfraFailedJob[]): string[] {
    return jobs.map(job => `- ${job.name} (${job.reason})`);
}

/**
 * The section a CI-fix prompt gets when some failed jobs are CI
 * infrastructure failures (registry limits, lost runners, download timeouts).
 */
export function buildCiInfraSection(args: {
    prNumber: string | number; mode: CiInfraPromptMode; jobs: readonly CiInfraFailedJob[];
}): string {
    const { mode, jobs } = args;
    if (mode === 'mixed') {
        return [
            'CoC classified these failed jobs as CI infrastructure failures (they never got to test this PR\'s code):',
            ...infraJobLines(jobs),
            'Do not change code for them and do not re-run them: your push starts a new CI run. Fix the other failing checks.',
        ].join('\n');
    }
    if (mode === 'already-rerun') {
        return [
            'Every failing check is a CI infrastructure failure, and CoC already re-ran the failed jobs once automatically; they failed on CI infrastructure again:',
            ...infraJobLines(jobs),
            'Do not re-run them again and do not change code for them. This overrides the instructions below.',
            `Post ONE comment on PR #${args.prNumber} that names the blocker (job, reason, run link), then end the turn.`,
        ].join('\n');
    }
    return [
        'Every failing check is a CI infrastructure failure (it never got to test this PR\'s code), and CoC could not re-run it automatically:',
        ...infraJobLines(jobs),
        'Do not change code for them. This overrides the instructions below: re-run only the failed jobs, once (`gh run rerun <run-id> --failed`, and only for a run of the PR\'s newest commit), then end the turn.',
    ].join('\n');
}

/** Insert `section` after the first paragraph of a CI-fix prompt (its summary line). */
export function withCiInfraSection(prompt: string, section: string): string {
    const index = prompt.indexOf('\n\n');
    return index < 0 ? `${prompt}\n\n${section}` : `${prompt.slice(0, index)}\n\n${section}${prompt.slice(index)}`;
}

/** The PR chip note after CoC re-ran infra-failed jobs itself. */
export function buildInfraRerunNote(jobs: readonly CiInfraFailedJob[]): string {
    const reasons = [...new Set(jobs.map(job => job.reason))].join(', ');
    return `Re-ran ${jobs.length} job${jobs.length === 1 ? '' : 's'} that failed on CI infrastructure (${reasons})`;
}
