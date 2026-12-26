import type { DashboardChatQuery, DashboardChatSearchResult, DashboardVisibleWorkspace } from '@plusplusoneplusplus/coc-shared/coc';
import type { FrontPageSockets } from './front-page-sockets';

/** Read-only, owner-scoped requests to one dashboard, which coc-server picks and whose answers it checks. */
export class DashboardDiscoveryRelay {
    constructor(private readonly pages: FrontPageSockets) {}

    listWorkspaces(workspaceId: string, signal?: AbortSignal): Promise<DashboardVisibleWorkspace[]> {
        return this.pages.ask('discover', { workspaceId, query: undefined }, signal);
    }

    searchChats(workspaceId: string, query: DashboardChatQuery, signal?: AbortSignal): Promise<DashboardChatSearchResult> {
        return this.pages.ask('discover', { workspaceId, query: query ?? null }, signal);
    }
}
