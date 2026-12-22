/**
 * Which sandbox repo a sandbox chat's pull request tools act on. Native
 * (coc-native's `rust/core/src/sandboxes/pr_record.rs`).
 */

import type { SandboxInfo, SandboxRepo } from '@plusplusoneplusplus/coc-shared/coc';
import { resolveCanonicalOriginId, runSandboxOpSync } from '@plusplusoneplusplus/coc-native';
import type { RepoInfo } from '../repos/types';

export type SandboxPullRequestRepoSelection =
    | { ok: true; repo: SandboxRepo; root: string }
    | { ok: false; code: 'repository-selection-required' | 'invalid-repository'; error: string; repositories: string[] };

/**
 * Pick the writable sandbox repo for a PR: the one named by `name` (its folder
 * name), else the only writable repo. Its worktree must still be a folder
 * inside the sandbox root.
 */
export function selectSandboxPullRequestRepo(record: SandboxInfo | undefined, name?: string): SandboxPullRequestRepoSelection {
    return runSandboxOpSync('pullRequests.selectRepo', { record, name });
}

/** Canonical origin id of a sandbox repo, from the URL the sandbox cloned. */
export function sandboxRepoOriginId(record: Pick<SandboxInfo, 'workspaceId'>, repo: Pick<SandboxRepo, 'url'>): string {
    return resolveCanonicalOriginId({ remoteUrl: repo.url, workspaceId: record.workspaceId });
}

/**
 * The sandbox repo a PR origin belongs to, as a `RepoInfo` for the PR
 * services (sandbox repos are not registered workspaces). Writable repos win.
 */
export function sandboxRepoInfoForOrigin(record: SandboxInfo | undefined, originId: string): RepoInfo | undefined {
    return runSandboxOpSync('pullRequests.repoInfo', { record, originId });
}
