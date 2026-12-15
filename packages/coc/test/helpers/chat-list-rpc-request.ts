/**
 * Runs a request written against the old chat-list REST wire
 * (`/api/workspaces/:ws/{chat-folders,group-folders,group-pins,pin-order,seen-state}`)
 * through ProjectService (and ChatService.UpdateChat for "mark unseen") on the
 * same server, and answers in that wire's shape: the HTTP status the route used
 * to send and its JSON body.
 *
 * The REST routes are gone; this keeps the chat-list suites' scenarios running
 * end to end over the RPCs. Bodies the typed RPCs can't even carry (a number
 * for a name, a missing `entries` array) are not covered any more.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { ChatService, ProjectService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { createChatListFacade } from './chat-list-facade';

export interface ChatListWireResponse {
    status: number;
    body: string;
}

const ROUTE = /^\/api\/workspaces\/([^/]+)\/(chat-folders|group-folders|group-pins|pin-order|seen-state)(?:\/([^/]+))?(?:\/([^/]+))?$/;

/** Whether a URL names the old chat-list wire. */
export function isChatListUrl(url: string): boolean {
    return ROUTE.test(new URL(url).pathname);
}

const STATUS: Partial<Record<Code, number>> = {
    [Code.InvalidArgument]: 400,
    [Code.NotFound]: 404,
    [Code.FailedPrecondition]: 409,
};

const ok = (body: unknown): ChatListWireResponse => ({ status: 200, body: JSON.stringify(body) });

export async function chatListRequest(url: string, options: { method?: string; body?: string } = {}): Promise<ChatListWireResponse> {
    const parsed = new URL(url);
    const m = ROUTE.exec(parsed.pathname);
    if (!m) {throw new Error(`not a chat-list URL: ${url}`);}
    const ws = decodeURIComponent(m[1]);
    const area = m[2];
    const a = m[3] ? decodeURIComponent(m[3]) : undefined;
    const b = m[4] ? decodeURIComponent(m[4]) : undefined;
    const method = (options.method ?? 'GET').toUpperCase();
    let body: Record<string, any> = {};
    if (options.body) {
        try { body = JSON.parse(options.body) as Record<string, any>; } catch { return { status: 400, body: JSON.stringify({ error: 'Invalid JSON body' }) }; }
    }
    const transport = createCocTransport({ baseUrl: parsed.origin });
    const api = createChatListFacade(createCocClient(ProjectService, transport), createCocClient(ChatService, transport));
    try {
        switch (`${method} ${area}${a ? '/x' : ''}${b ? '/y' : ''}`) {
            case 'GET chat-folders': return ok(await api.listChatFolders(ws));
            case 'POST chat-folders': return ok(await api.createChatFolder(ws, body as { name: string; color?: string }));
            case 'PATCH chat-folders/x': return ok(await api.updateChatFolder(ws, a!, body));
            case 'DELETE chat-folders/x': return ok(await api.deleteChatFolder(ws, a!));
            case 'GET group-folders': return ok(await api.listGroupFolders(ws));
            case 'PATCH group-folders/x/y': {
                const result = await api.setGroupFolder(ws, a!, b!, body.folderId ?? null);
                return ok(result);
            }
            case 'GET group-pins': return ok(await api.listGroupPins(ws));
            case 'PATCH group-pins/x/y': return ok(await api.pinGroup(ws, a!, b!, body.pinned === true));
            case 'PUT pin-order': return ok(await api.setPinOrder(ws, Array.isArray(body.entries) ? body.entries : []));
            case 'GET seen-state': return ok(await api.getMap(ws));
            case 'PATCH seen-state': return ok(await api.updateMany(ws, Array.isArray(body.entries) ? body.entries : []));
            case 'GET seen-state/x':
                if (a === 'count') {return ok(await api.getUnseenCount(ws));}
                break;
            case 'DELETE seen-state/x': return ok(await api.markUnseen(ws, a!));
        }
        return { status: 404, body: JSON.stringify({ error: 'Not found' }) };
    } catch (error) {
        if (error instanceof ConnectError) {
            return { status: STATUS[error.code] ?? 500, body: JSON.stringify({ error: error.rawMessage }) };
        }
        throw error;
    }
}
