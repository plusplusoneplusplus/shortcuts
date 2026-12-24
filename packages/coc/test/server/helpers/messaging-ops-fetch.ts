/**
 * A `fetch` over the Teams/WhatsApp connection ops by their former REST
 * shape, for tests written against `/api/messaging/...` URLs.
 * MessagingService calls the ops directly; these tests check op behaviour,
 * so this maps each path to its op and an APIError to its status and
 * `{ error }` body. Paging query values that are not plain non-negative
 * integers become NaN, which the ops reject.
 */
import { APIError } from '../../../src/server/errors';
import type { TeamsMessagingOps } from '../../../src/server/messaging/teams-messaging-handler';
import type { WhatsAppMessagingOps } from '../../../src/server/messaging/whatsapp-messaging-handler';

export interface MessagingOpsResponse {
    status: number;
    ok: boolean;
    json(): Promise<any>;
}

export type MessagingOpsFetch = (url: string, init?: { method?: string; body?: string; headers?: unknown }) => Promise<MessagingOpsResponse>;

function answer(status: number, body: unknown): MessagingOpsResponse {
    const copy = JSON.parse(JSON.stringify(body ?? null));
    return { status, ok: status < 400, json: async () => copy };
}

function pageNumber(value: string | null): number | undefined {
    if (value === null) {return undefined;}
    return /^(0|[1-9][0-9]*)$/.test(value) ? Number(value) : NaN;
}

async function route(ops: { teams?: TeamsMessagingOps; whatsapp?: WhatsAppMessagingOps }, method: string,
    path: string, query: URLSearchParams, body: Record<string, unknown>): Promise<MessagingOpsResponse> {
    const { teams, whatsapp } = ops;
    if (teams && path.startsWith('/api/messaging/teams/')) {
        const rest = path.slice('/api/messaging/teams'.length);
        const attempt = rest.match(/^\/attempts\/([^/]+)$/);
        if (method === 'GET' && rest === '/status') {return answer(200, await teams.getStatus());}
        if (method === 'POST' && rest === '/config') {return answer(200, await teams.updateConfig(body));}
        if (method === 'POST' && rest === '/reconnect') {return answer(200, await teams.reconnect());}
        if (method === 'POST' && rest === '/auth/start' && teams.startSignIn) {return answer(200, await teams.startSignIn());}
        if (method === 'GET' && rest === '/attempts') {
            return answer(200, await teams.listAttempts({ offset: pageNumber(query.get('offset')), limit: pageNumber(query.get('limit')) }));
        }
        if (method === 'GET' && attempt) {return answer(200, await teams.getAttempt(decodeURIComponent(attempt[1])));}
        if (method === 'GET' && rest === '/channel-binding') {return answer(200, await teams.getChannelBinding());}
        if (method === 'POST' && rest === '/channel-binding') {return answer(200, await teams.setChannelBinding(body));}
        if (method === 'GET' && rest === '/channel-binding/chats') {
            return answer(200, await teams.listBindableChats({ workspaceId: query.get('workspaceId') ?? '', offset: pageNumber(query.get('offset')) ?? 0 }));
        }
    }
    if (whatsapp && path.startsWith('/api/messaging/whatsapp/')) {
        const rest = path.slice('/api/messaging/whatsapp'.length);
        if (method === 'GET' && rest === '/status') {return answer(200, whatsapp.getStatus());}
        if (method === 'POST' && rest === '/config') {return answer(200, await whatsapp.updateConfig(body));}
        if (method === 'POST' && rest === '/reconnect') {return answer(200, await whatsapp.reconnect(body));}
        if (method === 'GET' && rest === '/groups') {return answer(200, await whatsapp.listGroups());}
        if (method === 'POST' && rest === '/groups') {return answer(201, await whatsapp.createGroup(body));}
    }
    return answer(404, { error: 'Not found' });
}

/** A fetch-shaped caller of the messaging ops; the URL's host is ignored. */
export function messagingOpsFetch(ops: { teams?: TeamsMessagingOps; whatsapp?: WhatsAppMessagingOps }): MessagingOpsFetch {
    return async (url, init = {}) => {
        const parsed = new URL(url, 'http://localhost');
        let body: Record<string, unknown> = {};
        if (init.body) {
            try { body = JSON.parse(init.body); } catch { return answer(400, { error: 'Invalid JSON' }); }
        }
        try {
            return await route(ops, (init.method ?? 'GET').toUpperCase(), parsed.pathname, parsed.searchParams, body);
        } catch (error) {
            if (error instanceof APIError) {return answer(error.statusCode, { error: error.message });}
            return answer(500, { error: 'Internal server error' });
        }
    };
}
