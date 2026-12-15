/**
 * Repos' git summaries (`RepoGit`: branch, dirty, ahead/behind, remote URL)
 * over ProjectService.ListRepos with `git`, on the server behind the
 * `CocClient` the caller holds (so a remote clone reads its own server).
 * Empty strings mean "none" (no branch when detached, no upstream, no remote).
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { ProjectService, type RepoGit } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '../api/coc-client';
import { createRpcClient, rpcTargetOf } from '../api/rpc';

export type { RepoGit };

export interface RepoGitReadOptions {
    refresh?: boolean;
    /** Why the read happened (server-side logging), e.g. `manual-refresh`. */
    trigger?: string;
    signal?: AbortSignal;
}

type Target = Pick<CocClient, 'options'>;

/** Several repos' summaries in one call; unknown repos and failed reads are null. */
export async function listRepoGit(client: Target, ids: string[], options: RepoGitReadOptions = {}): Promise<Record<string, RepoGit | null>> {
    const results: Record<string, RepoGit | null> = Object.fromEntries(ids.map(id => [id, null]));
    if (!ids.length) {return results;}
    const rpc = createRpcClient(ProjectService, rpcTargetOf(client));
    const { repos } = await rpc.listRepos(
        { ids, git: true, refresh: options.refresh === true, trigger: options.trigger ?? '' },
        { signal: options.signal },
    );
    for (const repo of repos) {
        if (repo.id in results && repo.git && !repo.git.error) {results[repo.id] = repo.git;}
    }
    return results;
}

/** One repo's summary; rejects when the repo is unknown or git could not be read. */
export async function getRepoGit(client: Target, id: string, options: RepoGitReadOptions = {}): Promise<RepoGit> {
    const git = (await listRepoGit(client, [id], options))[id];
    if (!git) {throw new ConnectError('Could not read Git status.', Code.Unavailable);}
    return git;
}
