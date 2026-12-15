/**
 * The old `POST /api/processes/:id/message` and `POST /api/processes/:id/note`
 * calls sent over ChatService instead (SendMessage with the body as
 * `options`, UpdateChat mask "note"), for server suites written against that
 * wire. Answers in the old JSON shapes, and failures come back with the HTTP
 * status and error code the route sent (coc-http-status / coc-error-code).
 */

import { HTTP_STATUS_HEADER, TURN_ACTION_ERROR_CODE_HEADER } from '@plusplusoneplusplus/coc-api';

export interface WireResponse { status: number; body: string; headers: Record<string, string> }

const MESSAGE_ROUTE = /^\/api\/processes\/([^/]+)\/(message|note)$/;

const CONNECT_HTTP: Record<string, number> = {
    invalid_argument: 400, not_found: 404, failed_precondition: 409, aborted: 409, permission_denied: 403, unimplemented: 501, unavailable: 503,
};

/** Whether `url` (with `method`) is the removed send-message or note-retarget route. */
export function isChatMessageWireRequest(url: string, method = 'GET'): boolean {
    return method.toUpperCase() === 'POST' && MESSAGE_ROUTE.test(new URL(url).pathname);
}

function parse(body: unknown): Record<string, unknown> {
    if (body === undefined || body === null || body === '') {return {};}
    if (typeof body === 'string') {
        try { return JSON.parse(body) as Record<string, unknown>; } catch { return { __invalid: body }; }
    }
    if (Buffer.isBuffer(body)) {return parse(body.toString('utf-8'));}
    return body as Record<string, unknown>;
}

/** The old route's answer over RPC, or undefined when `url` is not one of those routes. */
export async function chatMessageRequest(url: string, options: { method?: string; body?: unknown } = {}): Promise<WireResponse | undefined> {
    if (!isChatMessageWireRequest(url, options.method)) {return undefined;}
    const parsed = new URL(url);
    const [, rawId, kind] = MESSAGE_ROUTE.exec(parsed.pathname)!;
    const chatId = decodeURIComponent(rawId);
    const body = parse(options.body);
    if ('__invalid' in body) {return { status: 400, body: JSON.stringify({ error: 'Invalid JSON' }), headers: { 'content-type': 'application/json' } };}
    const workspaceId = parsed.searchParams.get('workspaceId') ?? parsed.searchParams.get('workspace') ?? '';

    let method: string;
    let request: unknown;
    if (kind === 'message') {
        const { content, ...rest } = body;
        method = 'SendMessage';
        request = { chatId, text: typeof content === 'string' ? content : '', options: rest, workspaceId, deliveryOnly: true };
        // The route answered 400 for a missing content; SendMessage needs text or images.
        if (typeof content !== 'string' || !content) {
            return { status: 400, body: JSON.stringify({ error: 'Missing required fields: content', code: 'MISSING_FIELDS' }), headers: { 'content-type': 'application/json' } };
        }
    } else {
        method = 'UpdateChat';
        if (typeof body.notePath !== 'string' || !body.notePath) {
            return { status: 400, body: JSON.stringify({ error: 'Missing required fields: notePath', code: 'MISSING_FIELDS' }), headers: { 'content-type': 'application/json' } };
        }
        request = { chat: { id: chatId, note: { path: body.notePath, title: typeof body.noteTitle === 'string' ? body.noteTitle : '' } }, updateMask: 'note' };
    }

    const res = await fetch(`${parsed.origin}/rpc/coc.v1.ChatService/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'connect-protocol-version': '1' },
        body: JSON.stringify(request),
    });
    const json = await res.json().catch(() => ({})) as Record<string, any>;
    if (!res.ok) {
        const status = Number(res.headers.get(HTTP_STATUS_HEADER)) || CONNECT_HTTP[json.code as string] || 500;
        const code = res.headers.get(TURN_ACTION_ERROR_CODE_HEADER) ?? undefined;
        return { status, body: JSON.stringify({ error: json.message ?? `HTTP ${status}`, ...(code ? { code } : {}) }), headers: { 'content-type': 'application/json' } };
    }
    const answer = kind === 'message'
        ? json.delivery ?? {}
        : { notePath: json.chat?.note?.path ?? body.notePath, noteTitle: json.chat?.note?.title ?? '' };
    return { status: kind === 'message' ? 202 : 200, body: JSON.stringify(answer), headers: { 'content-type': 'application/json' } };
}

/** `fetchImpl` with the removed message and note routes answered over ChatService. */
export function fetchWithChatMessages(fetchImpl: typeof fetch = globalThis.fetch): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
        if (isChatMessageWireRequest(url, method)) {
            const answer = (await chatMessageRequest(url, { method, body: init?.body as string | undefined }))!;
            return new Response(answer.body, { status: answer.status, headers: answer.headers });
        }
        return fetchImpl(input as never, init);
    }) as typeof fetch;
}
