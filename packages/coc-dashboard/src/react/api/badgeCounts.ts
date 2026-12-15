/**
 * List badge counts for many repos/projects of one server in one call
 * (ProjectService.ListRepos `badges`): unread chats and Ralph sessions
 * awaiting input. Replaces an unread-count and a Ralph-attention request per
 * repo. Ids the server doesn't know count 0.
 */

import { ProjectService } from '@plusplusoneplusplus/coc-api';
import { getCocClientFor } from './cocClient';
import { createRpcClient } from './rpc';

export interface BadgeCounts {
    unread: number;
    ralphAwaitingInput: number;
}

/** Same cap as the server's ListRepos `badges`. */
const MAX_SCOPES = 500;

/** `baseUrl` undefined = this page's server. */
export async function fetchBadgeCounts(baseUrl: string | undefined, scopeIds: readonly string[]): Promise<Map<string, BadgeCounts> | undefined> {
    const { baseUrl: base, apiBasePath, fetch } = getCocClientFor(baseUrl).options ?? {};
    const rpc = createRpcClient(ProjectService, { apiBase: `${base ?? ''}${apiBasePath ?? '/api'}`, fetch });
    const ids = [...new Set(scopeIds)];
    const out = new Map<string, BadgeCounts>(ids.map(id => [id, { unread: 0, ralphAwaitingInput: 0 }]));
    for (let i = 0; i < ids.length; i += MAX_SCOPES) {
        const { repos } = await rpc.listRepos({ ids: ids.slice(i, i + MAX_SCOPES), badges: true });
        for (const r of repos) out.set(r.id, { unread: r.unreadCount, ralphAwaitingInput: r.ralphAwaitingInput });
    }
    return out;
}
