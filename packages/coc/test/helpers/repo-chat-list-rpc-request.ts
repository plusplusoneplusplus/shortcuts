/**
 * Runs a repo chat list request written against the old
 * `/api/workspaces/:ws/history` and `/pinned` routes (GET history page, GET
 * pinned, DELETE one, DELETE bulk) through ChatService on the same server,
 * via the dashboard's facade, and answers in that wire's shape: the HTTP
 * status the route used to send and its JSON body.
 *
 * The REST routes are gone; this keeps the suites' scenarios running end to
 * end over the RPC.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { ChatService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { createRepoChatListFacade } from './repo-chat-list-facade';

export interface ChatListWireResponse {
    status: number;
    body: string;
}

const ROUTE = /^\/api\/workspaces\/([^/]+)\/(history|pinned)(?:\/([^/]+))?$/;

/** Whether a URL names one of the old repo history / pinned routes. */
export function isRepoChatListUrl(url: string): boolean {
    return ROUTE.test(new URL(url).pathname);
}

const STATUS: Partial<Record<Code, number>> = {
    [Code.InvalidArgument]: 400,
    [Code.NotFound]: 404,
    [Code.FailedPrecondition]: 409,
};

const json = (status: number, body?: unknown): ChatListWireResponse => ({ status, body: body === undefined ? '' : JSON.stringify(body) });

export async function repoChatListRequest(url: string, options: { method?: string; body?: string } = {}): Promise<ChatListWireResponse> {
    const parsed = new URL(url);
    const m = ROUTE.exec(parsed.pathname);
    if (!m) {throw new Error(`not a chat list URL: ${url}`);}
    const ws = decodeURIComponent(m[1]);
    const route = m[2];
    const id = m[3] ? decodeURIComponent(m[3]) : undefined;
    const method = (options.method ?? 'GET').toUpperCase();
    const list = createRepoChatListFacade(createCocClient(ChatService, createCocTransport({ baseUrl: parsed.origin })));
    try {
        if (method === 'GET' && route === 'history' && !id) {
            const num = (name: string, fallback: number) => {
                const raw = parsed.searchParams.get(name);
                return raw == null ? fallback : Number(raw);
            };
            const limit = num('limit', 100);
            const offset = num('offset', 0);
            if (!Number.isFinite(limit) || limit < 0) {return json(400, { error: 'Invalid "limit" parameter' });}
            if (!Number.isFinite(offset) || offset < 0) {return json(400, { error: 'Invalid "offset" parameter' });}
            return json(200, await list.history(ws, { limit, offset, unseen: parsed.searchParams.get('unseen') === 'true' }));
        }
        if (method === 'GET' && route === 'pinned' && !id) {return json(200, await list.pinned(ws));}
        if (method === 'DELETE' && route === 'history' && id) {
            await list.deleteHistory(ws, id);
            return json(204);
        }
        if (method === 'DELETE' && route === 'history') {
            let ids: unknown;
            try { ids = options.body ? (JSON.parse(options.body) as { processIds?: unknown }).processIds : undefined; } catch { ids = undefined; }
            if (!Array.isArray(ids) || ids.length === 0) {return json(400, { error: 'processIds array required' });}
            return json(200, await list.deleteHistoryBulk(ws, ids as string[]));
        }
        return json(404, { error: 'Not found' });
    } catch (error) {
        const err = ConnectError.from(error);
        if (err.code === Code.NotFound && method === 'DELETE') {return json(404, { error: 'History entry not found' });}
        if (err.code === Code.FailedPrecondition && method === 'DELETE') {return json(409, { error: 'Task is still running or queued; cannot delete' });}
        return json(STATUS[err.code] ?? 500, { error: err.rawMessage });
    }
}
