/**
 * The REST-era repo chat list calls, kept for tests only. The server serves a
 * repo's chat list over ChatService.ListChats/DeleteChat now, but component
 * tests still fake it as fetches to the old `/api/workspaces/:id/history` and
 * `/pinned` routes; the repo chat list shim (test/shims/repo-chat-list.ts)
 * routes `repoChatList(client)` here when the client a test hands in has no
 * `workspaces.<op>` fake.
 */

import { encodePathSegment, HttpTransport, type CocClient } from '@plusplusoneplusplus/coc-client';
import { type ProcessHistoryResponse, type WorkspaceHistoryQuery, type WorkspacePinnedResponse } from '@plusplusoneplusplus/coc-shared/coc';

export function restRepoChatListFor(client: Pick<CocClient, 'options'>) {
    const transport = new HttpTransport(client.options);
    const ws = (id: string) => `/workspaces/${encodePathSegment(id)}`;
    return {
        history: (workspaceId: string, query?: WorkspaceHistoryQuery, options?: { signal?: AbortSignal; priority?: 'high' | 'low' }) =>
            transport.request<ProcessHistoryResponse>(`${ws(workspaceId)}/history`, {
                query: query ? { limit: query.limit, offset: query.offset, unseen: query.unseen } : undefined,
                signal: options?.signal,
                ...(options?.priority ? { priority: options.priority } : {}),
            }),
        pinned: (workspaceId: string) => transport.request<WorkspacePinnedResponse>(`${ws(workspaceId)}/pinned`),
        deleteHistory: (workspaceId: string, processId: string) =>
            transport.request<void>(`${ws(workspaceId)}/history/${encodePathSegment(processId)}`, { method: 'DELETE' }),
        deleteHistoryBulk: (workspaceId: string, processIds: string[]) =>
            transport.request<{ results: Array<{ processId: string; status: string }> }>(`${ws(workspaceId)}/history`, { method: 'DELETE', body: { processIds: [...processIds] } }),
    };
}
