/**
 * Work items over WorkItemService, aimed at the same server (and through the
 * same fetch) as the clone-aware `CocClient` the caller holds.
 *
 * `workItemsApi(client)` keeps the old `client.workItems.<op>ForOrigin`
 * signatures and REST answers (`WorkItemsApi`), so the work item views keep
 * their shapes. Failures throw with the old HTTP `status` (404 for a missing
 * item or chat binding).
 */

import { WorkItemService, createWorkItemsFacade } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import type { WorkItemsApi } from '@plusplusoneplusplus/coc-shared/coc';
import { createRpcClient } from './rpc';

export type { WorkItemsApi };

/** The RPC target behind a CocClient: its REST base and its fetch. */
function targetOf(client: Pick<CocClient, 'options'>): { apiBase: string; fetch?: (url: string, init?: RequestInit) => Promise<Response> } {
    const { baseUrl, apiBasePath, fetch } = client.options;
    return { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch };
}

export function workItemsApi(client: Pick<CocClient, 'options'>): WorkItemsApi {
    return createWorkItemsFacade(createRpcClient(WorkItemService, targetOf(client))) as unknown as WorkItemsApi;
}
