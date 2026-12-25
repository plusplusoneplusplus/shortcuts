/**
 * What coc's pull request reads need, decided natively
 * (`rust/core/src/triggers/pr_status.rs`, `settled_wake.rs`): the PR status
 * fetcher's service plan and snapshot, and the pick of the wake-up a settled
 * PR runs early. Credentials and the wake-up store stay in coc.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

/** The slice of the addon this capability needs. */
export interface NativeTriggerFetchAddon {
    prServicePlan: typeof Bindings.prServicePlan;
    prRepoName: typeof Bindings.prRepoName;
    branchMergedTarget: typeof Bindings.branchMergedTarget;
    prStatusSnapshot: typeof Bindings.prStatusSnapshot;
    prSettledWake: typeof Bindings.prSettledWake;
}

const REQUIRED: readonly (keyof NativeTriggerFetchAddon)[] = [
    'prServicePlan', 'prRepoName', 'branchMergedTarget', 'prStatusSnapshot', 'prSettledWake',
];

let cached: NativeTriggerFetchAddon | undefined;

/** Required trigger fetch capability; a missing or stale addon is a hard error. */
export function loadNativeTriggerFetch(): NativeTriggerFetchAddon {
    if (cached) return cached;
    const addon = loadNativeAddon() as Record<string, unknown> | null;
    if (addon && REQUIRED.every(name => typeof addon[name] === 'function')) {
        return (cached = addon as unknown as NativeTriggerFetchAddon);
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the PR trigger fetch capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

// ============================================================================
// PR status fetcher
// ============================================================================

/** The provider service that reads a PR, and the remote its credentials are for. */
export type PrServicePlan =
    | { remoteUrl: string; provider: 'github'; owner?: string; repo?: string }
    | { remoteUrl: string; provider: 'ado'; orgUrl: string; project?: string; repo?: string };

/**
 * The service plan for a PR identity. The ADO organization always comes from
 * the PR (never a configured default org).
 */
export function prServicePlan(pr: { provider: string; host: string; repoPath: string }): PrServicePlan {
    const plan = loadNativeTriggerFetch().prServicePlan(pr.provider, pr.host, pr.repoPath);
    if (plan.provider === 'github') {
        return { remoteUrl: plan.remoteUrl, provider: 'github', owner: plan.owner ?? undefined, repo: plan.repo ?? undefined };
    }
    return { remoteUrl: plan.remoteUrl, provider: 'ado', orgUrl: plan.orgUrl!, project: plan.project ?? undefined, repo: plan.repo ?? undefined };
}

/** The repository name a checks or list call takes (`repoPath`'s last segment). */
export function prRepoName(repoPath: string): string {
    return loadNativeTriggerFetch().prRepoName(repoPath);
}

/**
 * The repository identity a branch-merged lookup reads (a made-up PR number;
 * only the repo part is used) and the repository its list call takes. Null
 * for an unsupported URL.
 */
export function branchMergedTarget(repoUrl: string): { pr: Bindings.PrIdentity; repo: string } | null {
    return loadNativeTriggerFetch().branchMergedTarget(repoUrl) ?? null;
}

/** The state of a watched PR. */
export interface PrStatusSnapshot {
    status: 'open' | 'closed' | 'merged' | 'draft';
    title: string;
    url: string;
    mergeCommit?: string;
    mergedAt?: string;
    /** Diff size, when the provider reports it (GitHub). */
    additions?: number;
    deletions?: number;
    changedFiles?: number;
}

/** A property of a provider's raw PR object (`undefined` for primitives). */
function rawField(raw: unknown, key: string): unknown {
    return raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>)[key] : undefined;
}

/**
 * The snapshot a PR read becomes: the title cut to 300 characters, the merge
 * commit of a merged PR, GitHub's diff size, the merge time of a valid date.
 */
export function prStatusSnapshot(
    pr: { provider: string; url: string },
    result: { status: string; title?: unknown; raw?: unknown; mergedAt?: unknown },
): PrStatusSnapshot {
    const raw = result.raw ?? {};
    const snapshot = loadNativeTriggerFetch().prStatusSnapshot(pr.provider, pr.url, {
        status: result.status,
        title: typeof result.title === 'string' ? result.title : undefined,
        rawJson: JSON.stringify({
            mergeCommitSha: rawField(raw, 'merge_commit_sha'),
            lastMergeCommitId: rawField(rawField(raw, 'lastMergeCommit'), 'commitId'),
            additions: rawField(raw, 'additions'),
            deletions: rawField(raw, 'deletions'),
            changedFiles: rawField(raw, 'changed_files'),
        }),
        mergedAtMs: result.mergedAt instanceof Date ? result.mergedAt.getTime() : undefined,
    });
    return {
        status: snapshot.status as PrStatusSnapshot['status'],
        title: snapshot.title,
        url: snapshot.url,
        ...(snapshot.mergeCommit != null ? { mergeCommit: snapshot.mergeCommit } : {}),
        ...(snapshot.additions != null ? { additions: snapshot.additions } : {}),
        ...(snapshot.deletions != null ? { deletions: snapshot.deletions } : {}),
        ...(snapshot.changedFiles != null ? { changedFiles: snapshot.changedFiles } : {}),
        ...(snapshot.mergedAt != null ? { mergedAt: snapshot.mergedAt } : {}),
    };
}

// ============================================================================
// Settled-PR wake-up
// ============================================================================

/**
 * The owner thread's earliest pending wake-up among `wakeups` (agent
 * wake-ups only: the caller filters) and the note it runs with now that its
 * PR merged or closed. Undefined when none is pending.
 */
export function pickPrSettledWake(
    wakeups: readonly { id: string; status: string; firesAt: string }[],
    settled: { status: 'merged' | 'closed'; prNumber: string },
): { id: string; note: string } | undefined {
    const wake = loadNativeTriggerFetch().prSettledWake(
        wakeups.map(w => ({ id: w.id, status: w.status, firesAt: w.firesAt, firesAtMs: Date.parse(w.firesAt) })),
        settled.status,
        settled.prNumber,
    );
    return wake ? { id: wake.id, note: wake.note } : undefined;
}
