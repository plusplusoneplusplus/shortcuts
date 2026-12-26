/**
 * What this server asks coc-server about pull requests: to read a repo's list
 * again, and a pull request's state and checks for what waits for them.
 */
import { internalChannel, resolveCanonicalOriginId, type OriginPullRequestChecksSnapshot } from '@plusplusoneplusplus/coc-native';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { needsRustServer } from '../shared/needs-rust-server';
import { pullRequestScope } from './front-registration';
import { RepoTreeService } from './tree-service';
import type { RepoInfo } from './types';

/** Asks coc-server to read the repo's list of open pull requests again. */
export async function refreshPullRequestList(repoId: string): Promise<void> {
    const front = internalChannel();
    if (front.configured) {await front.call('pull_requests', 'refresh-list', { repoId });}
}

export interface PullRequestRepoOptions {
    dataDir: string;
    workspaceId: string;
    originId: string;
    /**
     * A repo the caller resolved itself because it is not a registered
     * workspace (a sandbox repo). Its remote must resolve to `originId`.
     */
    repo?: RepoInfo;
    store?: ProcessStore;
}

/** The repo a read of checks is about, as coc-server needs it to read the pull request. */
export async function pullRequestRepoScope({ dataDir, workspaceId, originId, repo: given, store }: PullRequestRepoOptions) {
    const repo = given ?? await new RepoTreeService(dataDir, store).resolveRepo(workspaceId);
    if (!repo) {throw new Error(`Repo ${workspaceId} not found`);}
    const repoId = given ? given.id : workspaceId;
    const scope = await pullRequestScope(dataDir, given ? undefined : store, { ...repo, id: repoId });
    const found = given ? resolveCanonicalOriginId({ remoteUrl: given.remoteUrl, workspaceId: repoId }) : scope.storageOriginId;
    if (found !== originId) {throw new Error(`Repo ${given?.name ?? workspaceId} resolves to origin ${found}, not ${originId}`);}
    return { repoId, scope };
}

/** A pull request's state, merge preview and checks, all of one head commit. */
export async function fetchPullRequestChecks(options: PullRequestRepoOptions & { prId: string }): Promise<OriginPullRequestChecksSnapshot> {
    if (!internalChannel().configured) {throw needsRustServer('Pull requests need');}
    return internalChannel().call('pull_requests', 'checks', { ...await pullRequestRepoScope(options), number: options.prId });
}
