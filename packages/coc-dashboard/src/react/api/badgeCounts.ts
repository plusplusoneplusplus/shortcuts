/**
 * List badge counts for many repos/projects of one server in one call
 * (ProjectService.GetBadgeCounts): unread chats and Ralph sessions awaiting
 * input. Replaces an unread-count and a Ralph-attention request per repo.
 *
 * A server without the RPC answers Unimplemented; `fetchBadgeCounts` then
 * resolves `undefined` and remembers it, so callers fall back to the
 * per-repo calls without retrying that server.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { ProjectService } from '@plusplusoneplusplus/coc-api';
import { getCocClientFor } from './cocClient';
import { createRpcClient } from './rpc';

export interface BadgeCounts {
    unread: number;
    ralphAwaitingInput: number;
}

/** Same cap as the server's GetBadgeCounts. */
const MAX_SCOPES = 500;
const unsupported = new Set<string>();

/** `baseUrl` undefined = this page's server. */
export async function fetchBadgeCounts(baseUrl: string | undefined, scopeIds: readonly string[]): Promise<Map<string, BadgeCounts> | undefined> {
    const key = baseUrl ?? '';
    if (unsupported.has(key)) return undefined;
    const { baseUrl: base, apiBasePath, fetch } = getCocClientFor(baseUrl).options ?? {};
    const rpc = createRpcClient(ProjectService, { apiBase: `${base ?? ''}${apiBasePath ?? '/api'}`, fetch });
    const ids = [...new Set(scopeIds)];
    const out = new Map<string, BadgeCounts>();
    try {
        for (let i = 0; i < ids.length; i += MAX_SCOPES) {
            const { counts } = await rpc.getBadgeCounts({ scopeIds: ids.slice(i, i + MAX_SCOPES) });
            for (const [id, c] of Object.entries(counts)) out.set(id, { unread: c.unreadCount, ralphAwaitingInput: c.ralphAwaitingInput });
        }
    } catch (error) {
        if (ConnectError.from(error).code === Code.Unimplemented) {
            unsupported.add(key);
            return undefined;
        }
        throw error;
    }
    return out;
}

/** Tests: forget which servers lacked the RPC. */
export function resetBadgeCountsForTests(): void {
    unsupported.clear();
}
