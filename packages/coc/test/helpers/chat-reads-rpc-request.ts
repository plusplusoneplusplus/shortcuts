/**
 * Old chat read REST calls (`GET /api/processes`, `/summaries`, `/search`,
 * `/:id`, `/:id/turns`) sent over ChatService instead, for server suites
 * written against that wire. Answers in the old JSON shapes through coc-api's
 * chat reads facade; RPC errors come back as the HTTP status the route sent.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { ChatService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { createChatReadsFacade, type ChatReadsFacade } from './chat-reads-facade';

export interface WireResponse { status: number; body: string; headers: Record<string, string> }

const HTTP_OF: Partial<Record<Code, number>> = {
    [Code.InvalidArgument]: 400, [Code.NotFound]: 404, [Code.FailedPrecondition]: 409, [Code.Aborted]: 409, [Code.Unimplemented]: 501,
};

function reply(status: number, payload: unknown): WireResponse {
    return { status, body: JSON.stringify(payload), headers: { 'content-type': 'application/json' } };
}

/** The chat reads facade on the server at `origin`. */
export function chatReadsAt(origin: string): ChatReadsFacade {
    return createChatReadsFacade(createCocClient(ChatService, createCocTransport({ baseUrl: origin })));
}

const num = (v: string | null) => (v === null || v === '' ? undefined : Number(v));
const list = <T extends string>(v: string | null) => (v ? v.split(',').filter(Boolean) as T[] : undefined);

/** Whether `url` (with `method`) is one of the removed chat read routes. */
export function isChatReadUrl(url: string, method = 'GET'): boolean {
    if (method.toUpperCase() !== 'GET') {return false;}
    const path = new URL(url).pathname;
    return /^\/api\/processes(\/summaries|\/search)?$/.test(path)
        || /^\/api\/processes\/[^/]+(\/turns|\/turns\/pinned)?$/.test(path);
}

/** The old route's answer over RPC, or undefined when `url` is not one of those routes. */
export async function chatReadsRequest(url: string, options: { method?: string } = {}): Promise<WireResponse | undefined> {
    if (!isChatReadUrl(url, options.method ?? 'GET')) {return undefined;}
    const parsed = new URL(url);
    const q = parsed.searchParams;
    const reads = chatReadsAt(parsed.origin);
    const workspace = q.get('workspace') ?? q.get('workspaceId') ?? undefined;
    const filter = {
        workspace,
        status: list<string>(q.get('status')),
        type: q.get('type') ?? undefined,
        limit: num(q.get('limit')),
        offset: num(q.get('offset')),
        archived: q.has('archived') ? q.get('archived') === 'true' : undefined,
        since: q.get('since') ?? undefined,
        until: q.get('until') ?? undefined,
    };
    try {
        const path = parsed.pathname;
        if (path === '/api/processes/summaries') {return reply(200, await reads.summaries(filter));}
        if (path === '/api/processes/search') {
            const result = await reads.search({ ...filter, q: q.get('q') ?? '' });
            return reply(200, result.query ? result : { results: [], total: 0, query: '' });
        }
        if (path === '/api/processes') {
            return reply(200, await reads.list({ ...filter, exclude: list<'conversation' | 'toolCalls'>(q.get('exclude')) }));
        }
        const m = /^\/api\/processes\/([^/]+)(\/turns|\/turns\/pinned)?$/.exec(path)!;
        const id = decodeURIComponent(m[1]);
        if (m[2] === '/turns/pinned') {return reply(200, await reads.pinnedTurns(id, { workspace }));}
        if (m[2]) {
            return reply(200, await reads.listTurns(id, { workspace, limit: num(q.get('limit')), beforeTurnIndex: num(q.get('beforeTurnIndex')) }));
        }
        return reply(200, await reads.get(id, {
            workspace,
            exclude: list<'conversation' | 'toolCalls'>(q.get('exclude')),
            include: list<'children'>(q.get('include')),
            turnsLimit: num(q.get('turnsLimit')),
            preview: q.get('preview') === 'true',
        }));
    } catch (error) {
        if (error instanceof ConnectError) {
            const status = HTTP_OF[error.code] ?? 500;
            return reply(status, { error: error.rawMessage, ...(status === 404 ? { code: 'NOT_FOUND' } : {}) });
        }
        throw error;
    }
}
