/**
 * The old git-info REST calls (GET /api/workspaces/:id/git-info and
 * POST /api/git-info/batch) over ProjectService.ListRepos with `git`, keeping
 * the REST answers' shapes, so repo lists and switchers move onto the RPC
 * without changing their shapes. Browser-safe.
 */
import { Code, ConnectError, type Client } from '@connectrpc/connect';
import type { ProjectService, Repo } from './gen/coc/v1/project_pb';

/** The REST shape (coc-client contracts/workspaces.ts GitInfoResponse). */
export interface RepoGitInfoRecord {
    branch: string | null;
    dirty: boolean;
    ahead?: number;
    behind?: number;
    upstream?: string | null;
    detached?: boolean;
    isGitRepo: boolean;
    remoteUrl: string | null;
}

export interface RepoGitFacade {
    /** One repo's summary; rejects when the repo is unknown or git could not be read. */
    gitInfo(workspaceId: string, options?: { refresh?: boolean; signal?: AbortSignal }): Promise<RepoGitInfoRecord>;
    /** Several repos' summaries in one call; unknown or unreadable ones are null. */
    gitInfoBatch(workspaceIds: string[], options?: { refresh?: boolean; trigger?: string; signal?: AbortSignal }): Promise<{ results: Record<string, RepoGitInfoRecord | null> }>;
}

/** A repo's git summary in the REST shape; null when it has none or the read failed. */
export function repoGitInfoRecord(repo: Repo): RepoGitInfoRecord | null {
    const g = repo.git;
    if (!g || g.error) {return null;}
    if (!g.isGitRepo) {return { branch: null, dirty: false, isGitRepo: false, remoteUrl: null };}
    return {
        branch: g.branch || null,
        dirty: g.dirty,
        ahead: g.ahead,
        behind: g.behind,
        upstream: g.upstream || null,
        detached: g.detached,
        isGitRepo: true,
        remoteUrl: g.remoteUrl || null,
    };
}

export function createRepoGitFacade(rpc: Client<typeof ProjectService>): RepoGitFacade {
    const list = (ids: string[], options: { refresh?: boolean; trigger?: string; signal?: AbortSignal } = {}) =>
        rpc.listRepos({ ids, git: true, refresh: options.refresh === true, trigger: options.trigger ?? '' }, { signal: options.signal });
    return {
        async gitInfo(workspaceId, options) {
            const repo = (await list([workspaceId], options)).repos.find(r => r.id === workspaceId);
            if (!repo) {throw new ConnectError(`workspace ${workspaceId} not found`, Code.NotFound);}
            const info = repoGitInfoRecord(repo);
            if (!info) {throw new ConnectError('Could not read Git status.', Code.Unavailable);}
            return info;
        },
        async gitInfoBatch(workspaceIds, options) {
            const results: Record<string, RepoGitInfoRecord | null> = Object.fromEntries(workspaceIds.map(id => [id, null]));
            if (!workspaceIds.length) {return { results };}
            for (const repo of (await list(workspaceIds, options)).repos) {
                if (repo.id in results) {results[repo.id] = repoGitInfoRecord(repo);}
            }
            return { results };
        },
    };
}
