/**
 * The prompts CoC sends to a PR's owner thread when CI fails or the PR has a
 * merge conflict. One copy serves the server's auto-fix monitor and the
 * dashboard's "Fix now" button, so both read the same.
 *
 * A repair turn must end soon after it pushes: CoC watches the PR and wakes the
 * thread again when a check fails, so the turn never waits for CI itself.
 */

/** Minimal shape of a failing check needed to render the fix prompt. */
import type { CiFixCheck, CiFixOtherChecks } from './generated-helper-types';
export type { CiFixCheck, CiFixOtherChecks } from './generated-helper-types';

/**
 * After the push, a repair turn checks once that the push arrived and ends.
 * Shared by the CI and conflict prompts.
 */
export function buildPushThenStopRules(): string[] {
    return [
        'After you push: check once that the push arrived (the PR head is your new commit), then end the turn.',
        'Do NOT sleep, poll or wait for CI (no `sleep`, no repeated `gh pr checks`, no `gh run watch`). CoC wakes this thread again if a check fails.',
    ];
}

/**
 * Render the fixed "how to deliver the fix" contract. The agent must stay on the
 * PR's existing branch and push there; it must not create new PRs, switch
 * branches, hard-reset, or commit to `main`. When the branch name is known it is
 * named explicitly; otherwise the contract still binds the agent to "the PR's
 * existing branch".
 */
export function buildBranchDeliveryContract(branch?: string): string[] {
    const branchRef = branch?.trim();
    const target = branchRef ? `the PR's existing branch \`${branchRef}\`` : "the PR's existing branch";
    return [
        'How to deliver the fix (follow exactly):',
        `- Work ONLY on ${target} in an isolated PR worktree; verify the PR identity and head before editing and pushing.`,
        '- Validate, commit only the fix and push normally to that same branch. Preserve concurrent work and check for other PR writers.',
        '- Do NOT create a new pull request.',
        '- Do NOT switch branches while fixing this PR: no `git checkout`, no `git switch`. (This rule ends with this fix: once the PR merges, new work goes on a fresh branch from the latest base.)',
        '- Do NOT run `git reset --hard`.',
        '- Do NOT commit to `main`.',
        '- Do NOT resolve merge conflicts unless this monitor explicitly authorizes conflicts; report them as a blocker.',
        ...buildPushThenStopRules().map(rule => `- ${rule}`),
    ];
}

/**
 * Rules for which failures this turn may act on: only the newest commit's run,
 * and only a failure this PR caused.
 */
export function buildFailureScopeRules(): string[] {
    return [
        'Before you change anything:',
        '- Check that the failing run is for the PR\'s newest commit (compare the run\'s head SHA with the PR head, e.g. `gh pr view --json headRefOid`). If it is for an older commit, say so and end the turn.',
        '- Never run `gh run rerun` on a run that is not for the PR\'s newest commit. CI allows one run per branch, so that rerun cancels the run of the newest commit.',
        '- If the failure is not caused by this PR (it also fails on `main`, or a package server is broken), say so and end the turn. Do not fix it here.',
    ];
}

/**
 * Render a truncated failure-log excerpt as a fenced block. Returns an empty
 * array when no excerpt is available so the prompt degrades to the "fetch the
 * logs yourself" behavior. The excerpt is fenced with a backtick run long
 * enough to survive any triple-backtick fences inside the logs themselves.
 */
export function buildLogExcerptBlock(logExcerpt?: string): string[] {
    const excerpt = logExcerpt?.replace(/\s+$/, '');
    if (!excerpt || !excerpt.trim()) return [];
    const fence = longestSafeFence(excerpt);
    return [
        'Recent failure log excerpt (truncated — fetch the full logs if you need more):',
        `${fence}text`,
        excerpt,
        fence,
    ];
}

/**
 * Pick a backtick fence at least 3 long that does not collide with any run of
 * backticks inside the content, so log lines containing ``` cannot break out of
 * the fenced block.
 */
function longestSafeFence(content: string): string {
    let longestRun = 0;
    const matches = content.match(/`+/g);
    if (matches) {
        for (const run of matches) longestRun = Math.max(longestRun, run.length);
    }
    return '`'.repeat(Math.max(3, longestRun + 1));
}

/** Checks of the same head that did not fail but matter to the fix. */

function checkLine(check: CiFixCheck): string {
    const name = check.name?.trim() ? check.name.trim() : 'unnamed check';
    return check.detailsUrl ? `- ${name} — ${check.detailsUrl}` : `- ${name}`;
}

/**
 * Build the fix-CI prompt for a pull request and its failing checks.
 *
 * @param prNumber PR number/id (rendered as `#<n>`).
 * @param failingChecks Every currently-failing check of the PR head.
 * @param branch The PR's existing head branch, named in the delivery contract
 *   when known.
 * @param logExcerpt A truncated excerpt of the failing jobs' logs, injected as
 *   a fenced block when present.
 * @param others Cancelled and still-running checks of the same head.
 */
export function buildCiFixPrompt(
    prNumber: string | number,
    failingChecks: readonly CiFixCheck[],
    branch?: string,
    logExcerpt?: string,
    others: CiFixOtherChecks = {},
): string {
    const lines: string[] = [];
    lines.push(`The CI for PR #${prNumber} is failing. Please investigate and fix ALL of the failing CI checks below.`);
    lines.push('');
    lines.push(`Failing checks (${failingChecks.length}):`);
    if (failingChecks.length === 0) {
        lines.push('- (no check details available)');
    } else {
        lines.push(...failingChecks.map(checkLine));
    }
    const cancelled = others.cancelledChecks ?? [];
    if (cancelled.length > 0) {
        lines.push('');
        lines.push('Cancelled checks (often stopped because another job failed; make sure they pass after your fix):');
        lines.push(...cancelled.map(checkLine));
    }
    const pending = others.pendingChecks ?? [];
    if (pending.length > 0) {
        lines.push('');
        lines.push('Still running when this was sent (their result is not known yet; check them once before you push):');
        lines.push(...pending.map(checkLine));
    }
    const excerptBlock = buildLogExcerptBlock(logExcerpt);
    if (excerptBlock.length > 0) {
        lines.push('');
        lines.push(...excerptBlock);
    }
    lines.push('');
    lines.push(...buildFailureScopeRules());
    lines.push('');
    lines.push(
        'Fix every listed failure in ONE push: each CI round takes a long time, so never push a fix for one failure ' +
            'while another listed failure is still unaddressed.',
    );
    lines.push(
        '- Read the logs of EACH failing job (the excerpt above may be cut; fetch the full logs where needed) ' +
            'and find the root cause of each one before editing.',
    );
    lines.push('- Re-run only the failing tests/steps locally to confirm your fixes; do not run the whole suite.');
    lines.push(
        '- Do not push until every listed failure is either fixed or shown to be unrelated to this PR ' +
            '(say which, and why).',
    );
    lines.push('Also read and address any unresolved review comments on the PR.');
    lines.push('');
    lines.push(...buildBranchDeliveryContract(branch));
    return lines.join('\n');
}

export function buildConflictRepairPrompt(args: {
    prNumber: string | number; prKey: string; headRef: string; headSha: string;
    baseRef?: string; baseSha: string;
}): string {
    return [
        `PR #${args.prNumber} has a confirmed merge conflict. This existing-PR repair is explicitly authorized.`,
        `Provider-qualified PR: ${args.prKey}`,
        `Expected source branch: ${JSON.stringify(args.headRef)}; head: ${args.headSha}.`,
        `Observed target branch: ${JSON.stringify(args.baseRef ?? '')}; tip when the conflict was detected: ${args.baseSha}.`,
        'Re-read the PR in this owning workspace/server before editing and before pushing. Stop if the PR identity, PR head, target branch name or permissions changed; a newer target-branch commit alone is not a reason to stop.',
        'If the conflict is already gone, report that and end without pushing.',
        'Use an isolated PR worktree on the existing PR branch; never switch the active workspace branch or modify its unrelated work.',
        'Check for other PR writers first. If the branch is already being repaired, wait; do not race it.',
        'Merge the latest commit from the named target branch into the PR branch. Inspect both sides and their commit history; preserve both sides\' intended behavior.',
        'If the target branch advances again before the push, still attempt the normal push; stop only if the provider reports that the PR now conflicts.',
        'No blind ours/theirs resolution, destructive resets, force pushes, weakened coverage, or unrelated commits.',
        'If intent is genuinely ambiguous, do not guess or push: report the exact ambiguity and request human resolution.',
        'Validate the resolved behavior with the existing targeted tests/build, add regression coverage, then commit only the resolution and push normally to this same PR branch.',
        'Do NOT create another PR or invoke create_pull_request or the submission workflow to resolve conflicts.',
        'Do not bypass provider policies, approvals or permission blockers. Report them.',
        ...buildPushThenStopRules(),
        'Report the new head SHA; this monitor checks fresh CI on that head, not stale green checks.',
    ].join('\n');
}
