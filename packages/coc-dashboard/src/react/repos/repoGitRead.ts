/**
 * Repos' git summaries (`RepoGit`: branch, dirty, ahead/behind, remote URL)
 * over ProjectService.ListRepos with `git`, on the server behind the
 * `CocClient` the caller holds (so a remote clone reads its own server).
 * Empty strings mean "none" (no branch when detached, no upstream, no remote).
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { ProjectService, type RepoGit } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '../api/coc-client';
import { createRpcClient, rpcBaseFromApiBase, rpcTargetOf } from '../api/rpc';
import { batchReadsSupported } from '../api/rpcReadBatch';

export type { RepoGit };

export interface RepoGitReadOptions {
    refresh?: boolean;
    /** Why the read happened (server-side logging), e.g. `manual-refresh`. */
    trigger?: string;
    signal?: AbortSignal;
    /** Publish each repo independently instead of waiting for an all-results RPC. */
    onResult?: (id: string, git: RepoGit | null) => void;
}

type Target = Pick<CocClient, 'options'>;

/** Batch summaries, or individual reads with onResult (all at once where reads are batched); failures are null. */
export async function listRepoGit(client: Target, ids: string[], options: RepoGitReadOptions = {}): Promise<Record<string, RepoGit | null>> {
    const results: Record<string, RepoGit | null> = Object.fromEntries(ids.map(id => [id, null]));
    if (!ids.length) {return results;}
    const onResult = options.onResult;
    if (onResult) {
        const remaining = [...new Set(ids)];
        let next = 0;
        // A server that takes BatchReads gets every repo's read at once: they leave
        // together as one batch and each answer still arrives on its own. Elsewhere
        // four at a time, so they don't take every browser connection.
        const together = batchReadsSupported(rpcBaseFromApiBase(rpcTargetOf(client).apiBase));
        await Promise.all(Array.from({ length: together ? remaining.length : Math.min(4, remaining.length) }, async () => {
            while (next < remaining.length) {
                options.signal?.throwIfAborted();
                const id = remaining[next++];
                let git: RepoGit | null;
                try {
                    const read = await listRepoGit(client, [id], { ...options, onResult: undefined });
                    git = read[id];
                } catch (error) {
                    options.signal?.throwIfAborted();
                    if (!(error instanceof ConnectError)) {throw error;}
                    git = null;
                }
                options.signal?.throwIfAborted();
                results[id] = git;
                onResult(id, git);
            }
        }));
        return results;
    }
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
