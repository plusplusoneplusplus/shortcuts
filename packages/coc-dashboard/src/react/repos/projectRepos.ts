/**
 * The workspace (repo) registry over ProjectService: `repoClient(client)`
 * reaches the server (and fetch) behind a `CocClient`, and
 * `workspaceInfoFromRepo` turns a listed `Repo` into the dashboard's
 * workspace row (`WorkspaceInfo`), which the repo grid, clone routing and
 * remote aggregation still extend with their own fields.
 */

import { timestampDate } from '@bufbuild/protobuf/wkt';
import { ProjectService, type Repo } from '@plusplusoneplusplus/coc-api';
import type { WorkspaceInfo } from '@plusplusoneplusplus/coc-shared/coc';
import type { CocClient } from '../api/coc-client';
import { createRpcClient, rpcTargetOf } from '../api/rpc';

/** ProjectService on the server behind `client`. */
export function repoClient(client: Pick<CocClient, 'options'>) {
    return createRpcClient(ProjectService, rpcTargetOf(client));
}

/** A listed repo as a workspace row; empty fields are left out. */
export function workspaceInfoFromRepo(r: Repo): WorkspaceInfo {
    return {
        id: r.id,
        name: r.name,
        rootPath: r.rootPath,
        ...(r.color ? { color: r.color } : {}),
        ...(r.remoteUrl ? { remoteUrl: r.remoteUrl } : {}),
        ...(r.description ? { description: r.description } : {}),
        isGitRepo: r.isGitRepo,
        copyPath: r.copyPath || r.rootPath,
        ...(r.wsl ? { wsl: { distro: r.wsl.distro || null } } : {}),
        ...(r.virtual ? { virtual: true } : {}),
        ...(r.projectIcon ? { projectIcon: r.projectIcon } : {}),
        ...(r.projectColor ? { projectColor: r.projectColor } : {}),
        ...(r.archivedAt ? { archivedAt: timestampDate(r.archivedAt).toISOString() } : {}),
        ...(r.projectPinned !== undefined ? { projectPinned: r.projectPinned } : {}),
        ...(r.projectSortOrder !== undefined ? { projectSortOrder: r.projectSortOrder } : {}),
    };
}

/** Every workspace the server behind `client` has registered, as workspace rows. */
export async function listWorkspaceRows(client: Pick<CocClient, 'options'>, signal?: AbortSignal): Promise<WorkspaceInfo[]> {
    const { repos } = await repoClient(client).listRepos({ all: true }, signal ? { signal } : undefined);
    return repos.map(workspaceInfoFromRepo);
}

/**
 * Every workspace row plus each repo's Plans count (ListRepos `tasks`), in
 * one call: the repo grid used to fetch every repo's whole task tree just to
 * count it.
 */
export async function listWorkspaceRowsWithPlanCounts(client: Pick<CocClient, 'options'>, signal?: AbortSignal): Promise<{ workspaces: WorkspaceInfo[]; planCounts: Record<string, number> }> {
    const { repos } = await repoClient(client).listRepos({ all: true, tasks: true }, signal ? { signal } : undefined);
    return {
        workspaces: repos.map(workspaceInfoFromRepo),
        planCounts: Object.fromEntries(repos.map(r => [r.id, r.taskCount])),
    };
}
