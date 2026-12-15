import { CocClient } from '@plusplusoneplusplus/coc-client';
import { type WorkspacesResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { ProjectService, createCocClient, createCocTransport, createWorkspacesFacade } from '@plusplusoneplusplus/coc-api';

/** A CocClient that can also list the server's workspaces. */
export type CocClientWithWorkspaceList = CocClient & { workspaces: CocClient['workspaces'] & { list(): Promise<WorkspacesResponse> } };

/**
 * A CocClient whose `workspaces.list()` reads ProjectService.ListRepos `all`
 * (the /api/workspaces REST list is gone). For server-side and CLI callers
 * that still hold a CocClient.
 */
export function cocClientWithRpcWorkspaces(baseUrl: string): CocClientWithWorkspaceList {
    const client = new CocClient({ baseUrl });
    const facade = createWorkspacesFacade(createCocClient(ProjectService, createCocTransport({ baseUrl })));
    const workspaces = Object.assign(Object.create(client.workspaces) as CocClient['workspaces'], {
        list: async (): Promise<WorkspacesResponse> => (await facade.list()) as WorkspacesResponse,
    });
    return Object.assign(Object.create(client) as CocClient, { workspaces });
}
