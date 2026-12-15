/**
 * The workspace (repo) list and edits over ProjectService (ListRepos `all`,
 * CreateRepo, UpdateRepo, DeleteRepo, DiscoverRepos, ReportActiveRepo), aimed
 * at the same server (and through the same fetch) as the `CocClient` the
 * caller holds. Answers in the REST-era /api/workspaces shapes.
 */

import { ProjectService, createWorkspacesFacade, type WorkspacesFacade } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import { createRpcClient } from './rpc';

export type { WorkspacesFacade as WorkspacesApi, WorkspaceJson } from '@plusplusoneplusplus/coc-api';

export function workspacesApi(client: Pick<CocClient, 'options'>): WorkspacesFacade {
    const { baseUrl, apiBasePath, fetch } = client.options;
    return createWorkspacesFacade(createRpcClient(ProjectService, { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch }));
}
