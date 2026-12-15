/**
 * Chat reads on an agent's ChatService (`/rpc/coc.v1.ChatService/*`) through
 * whatever path reaches that agent: the inbound WebSocket relay, an SSH or
 * tunnel bridge, or plain HTTP. Answers in the old `/api/processes` read
 * shapes (`{ process }`, `{ summaries }`, ...) via coc-api's chat reads facade.
 */

import { ChatService, createChatReadsFacade, createCocClient, createCocTransport, type ChatReadsFacade } from '@plusplusoneplusplus/coc-api';

/** One buffered request to the agent: method, path (with query), headers and text body. */
export type AgentSend = (
    method: string,
    path: string,
    init: { headers: Record<string, string>; body?: string },
) => Promise<{ status: number; body: string }>;

/** Placeholder origin: `send` only sees the path, so the host never matters. */
const AGENT_ORIGIN = 'http://agent.invalid';

export function agentChatReads(send: AgentSend): ChatReadsFacade {
    const fetchViaAgent = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const headers: Record<string, string> = {};
        new Headers(init?.headers).forEach((value, key) => { headers[key] = value; });
        const raw = init?.body;
        const body = raw === undefined || raw === null ? undefined
            : typeof raw === 'string' ? raw
                : new TextDecoder().decode(raw as Uint8Array);
        const res = await send(init?.method ?? 'GET', `${url.pathname}${url.search}`, { headers, body });
        return new Response(res.body, { status: res.status, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    return createChatReadsFacade(createCocClient(ChatService, createCocTransport({ baseUrl: AGENT_ORIGIN, fetch: fetchViaAgent })));
}

/** Chat reads straight over HTTP at an agent's address. */
export function agentChatReadsAt(address: string, fetchImpl: typeof fetch = fetch): ChatReadsFacade {
    return createChatReadsFacade(createCocClient(ChatService, createCocTransport({ baseUrl: address, fetch: fetchImpl })));
}
