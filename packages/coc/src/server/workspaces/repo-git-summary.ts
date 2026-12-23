/**
 * Repos' git summaries (branch, dirty, ahead/behind) from the shared
 * git-info cache, for ProjectService.ListRepos with `git`.
 */

import { create } from '@bufbuild/protobuf';
import { RepoGitSchema, type RepoGit } from '@plusplusoneplusplus/coc-api';
import { gitInfoCache as sharedCache, type GitInfoCacheRead, type GitInfoResult } from '../git/git-info-cache';
import { frontKeepsGitStatus, readFrontGitStatus } from '../git/repo-git-status';
import { getServerLogger } from '../logging/server-logger';

export type GitInfoReader = { getOrFetchWithOutcome(workspaceId: string, refresh?: boolean, options?: { staleOk?: boolean }): Promise<GitInfoCacheRead> };

const CONCURRENCY = 4;
const TRIGGERS = new Set(['initial-topology-load', 'remote-topology-load', 'topology-change', 'manual-refresh', 'reconnect']);

export function toRepoGit(data: GitInfoResult): RepoGit {
    return create(RepoGitSchema, {
        isGitRepo: data.isGitRepo,
        branch: data.branch ?? '',
        detached: data.detached === true,
        dirty: data.dirty,
        upstream: data.upstream ?? '',
        ahead: data.ahead ?? 0,
        behind: data.behind ?? 0,
        remoteUrl: data.remoteUrl ?? '',
    });
}

/** Reads the summaries of `ids` (four at a time); a failed read answers `error`. */
export async function readRepoGitSummaries(
    ids: string[],
    options: { refresh?: boolean; trigger?: string; cache?: GitInfoReader } = {},
): Promise<Map<string, RepoGit>> {
    if (!options.cache && frontKeepsGitStatus()) {return readFrontGitStatus(ids, options.refresh === true);}
    const cache = options.cache ?? sharedCache;
    const out = new Map<string, RepoGit>();
    const outcomes: Record<string, number> = {};
    let liveFetches = 0;
    let cacheHits = 0;
    let gitProcessCount = 0;
    let gitDurationMs = 0;
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ids.length) }, async () => {
        while (next < ids.length) {
            const id = ids[next++];
            try {
                // A list never waits for a re-read after a git change: it shows the last
                // status, and open pages hear (git-changed) when the re-read differs.
                const read = await cache.getOrFetchWithOutcome(id, options.refresh === true, { staleOk: true });
                out.set(id, toRepoGit(read.data));
                outcomes[read.outcome] = (outcomes[read.outcome] ?? 0) + 1;
                if (read.outcome === 'hit' || read.outcome === 'inflight' || read.outcome === 'error-retry') {cacheHits++;}
                if (read.gitProcessCount > 0) {liveFetches++;}
                gitProcessCount += read.gitProcessCount;
                gitDurationMs += read.gitDurationMs;
            } catch {
                out.set(id, create(RepoGitSchema, { error: true }));
            }
        }
    }));
    if (ids.length > 1 && (liveFetches > 0 || (outcomes['error-retry'] ?? 0) > 0 || Math.random() < 0.1)) {
        getServerLogger().debug({
            requestedWorkspaces: ids.length,
            liveFetches,
            cacheHits,
            gitProcessCount,
            gitDurationMs,
            outcomes,
            trigger: options.trigger && TRIGGERS.has(options.trigger) ? options.trigger : 'unspecified',
            scope: 'local-server',
        }, 'Git-info batch summary');
    }
    return out;
}
