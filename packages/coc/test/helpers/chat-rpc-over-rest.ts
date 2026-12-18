/**
 * Suites that fake a remote CoC server with the old `/api/processes` REST
 * answers. The server now reads remote chats over the remote's ChatService;
 * this wraps such a fake fetch so ChatService reads are answered from it, the
 * fake seeing the REST request the code used to send:
 *
 * - ListChats (all_workspaces) -> `GET /api/processes/summaries?workspace&type&limit&offset&since&until`
 * - GetChat, record view       -> `GET /api/processes/:id?workspace&exclude=conversation,toolCalls`
 * - GetChat, full view         -> `GET /api/processes/:id?workspaceId[&turnsLimit]`
 * - ListMessages               -> the turns of the GetChat answer just read (or `GET /api/processes/:id?workspaceId`)
 *
 * Other requests reach the fake unchanged.
 */

import { create, toJson } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import {
    ChatSchema, ChatView, GetChatResponseSchema, ListChatsResponseSchema, ListMessagesResponseSchema, MessageSchema, Role,
    turnToProto, type TurnInput,
} from '@plusplusoneplusplus/coc-api';
import { chatDetailToProto, chatMetadataToProto } from '../../src/server/rpc/chat-detail';

type FetchLike = (input: any, init?: any) => Promise<any>;
type Rec = Record<string, any>;

const RPC = /\/rpc\/coc\.v1\.ChatService\/(GetChat|ListMessages|ListChats)$/;

function chatOf(process: Rec) {
    const chat = create(ChatSchema, { id: String(process.id ?? ''), title: process.customTitle || process.title || process.promptPreview || '' });
    chat.detail = chatDetailToProto(process, { full: true });
    chat.metadata = chatMetadataToProto(process);
    chat.archived = !!process.archived;
    if (process.startTime) {chat.createdAt = timestampFromDate(new Date(process.startTime));}
    return chat;
}

function json(status: number, payload: unknown): Response {
    return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
}

const CODE_OF: Record<number, string> = { 400: 'invalid_argument', 401: 'unauthenticated', 403: 'permission_denied', 404: 'not_found', 409: 'aborted', 500: 'internal', 501: 'unimplemented' };

async function failed(res: any): Promise<Response> {
    const status = res?.status && res.status >= 400 ? res.status : 404;
    let message = `HTTP ${status}`;
    try { const body = await res.json(); if (typeof body?.error === 'string') {message = body.error;} } catch { /* no body */ }
    return json(status, { code: CODE_OF[status] ?? 'unknown', message });
}

const iso = (t: Rec | undefined) => (t ? new Date(Number(BigInt(t.seconds ?? 0)) * 1000 + Math.floor((t.nanos ?? 0) / 1e6)).toISOString() : undefined);
const isoJson = (v: unknown) => (typeof v === 'string' ? new Date(v).toISOString() : iso(v as Rec));

export function chatRpcOverRest(fake: FetchLike): FetchLike {
    const lastProcess = new Map<string, Rec>();
    return async (input: any, init?: any) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const rpc = RPC.exec(url.pathname);
        if (!rpc) {return fake(input, init);}
        const body: Rec = init?.body ? JSON.parse(typeof init.body === 'string' ? init.body : new TextDecoder().decode(init.body)) : {};
        const auth = url.username ? `${url.username}${url.password ? `:${url.password}` : ''}@` : '';
        const base = `${url.protocol}//${auth}${url.host}${url.pathname.slice(0, url.pathname.indexOf('/rpc/'))}`;
        const rest = (path: string) => fake(`${base}${path}`, init?.signal ? { signal: init.signal } : undefined);

        if (rpc[1] === 'ListChats') {
            const q = new URLSearchParams();
            if (body.workspaceId) {q.set('workspace', body.workspaceId);}
            if (body.type) {q.set('type', body.type);}
            if (body.pageSize) {q.set('limit', String(body.pageSize));}
            q.set('offset', String(body.offset ?? 0));
            if (body.since) {q.set('since', isoJson(body.since)!);}
            if (body.until) {q.set('until', isoJson(body.until)!);}
            const res = await rest(`/api/processes/summaries?${q}`);
            if (!res || res.ok === false) {return failed(res);}
            const payload = await res.json() ?? {};
            const rows: Rec[] = payload.summaries ?? payload.processes ?? [];
            const chats = rows.map(chatOf);
            return json(200, toJson(ListChatsResponseSchema, create(ListChatsResponseSchema, { chats, total: payload.total ?? chats.length })));
        }

        const id = String(body.id ?? body.chatId ?? '');
        const ws = String(body.workspaceId ?? '');
        let process = rpc[1] === 'ListMessages' ? lastProcess.get(id) : undefined;
        if (!process) {
            const record = rpc[1] === 'GetChat' && (body.view === 'CHAT_VIEW_RECORD' || body.view === ChatView.RECORD);
            const q = new URLSearchParams();
            if (record) {
                if (ws) {q.set('workspace', ws);}
                q.set('exclude', 'conversation,toolCalls');
            } else {
                if (ws) {q.set('workspaceId', ws);}
                if (body.turnsLimit) {q.set('turnsLimit', String(body.turnsLimit));}
            }
            const query = q.toString();
            const res = await rest(`/api/processes/${encodeURIComponent(id)}${query ? `?${query}` : ''}`);
            if (!res || res.ok === false) {return failed(res);}
            const payload = await res.json();
            if (!payload) {return failed({ status: 404 });}
            process = (payload.process ?? payload) as Rec;
            if (!record) {lastProcess.set(id, process);}
        }
        if (rpc[1] === 'GetChat') {
            return json(200, toJson(GetChatResponseSchema, create(GetChatResponseSchema, { chat: chatOf({ id, ...process }) })));
        }
        lastProcess.delete(id);
        const turns: TurnInput[] = ((process.conversationTurns ?? []) as Rec[])
            .map((turn, i) => ({ ...turn, turnIndex: turn.turnIndex ?? i }) as TurnInput);
        const messages = turns.map(turn => create(MessageSchema, {
            id: `t${turn.turnIndex}`, chatId: id, role: turn.role === 'user' ? Role.USER : Role.ASSISTANT, turn: turnToProto(turn),
        }));
        return json(200, toJson(ListMessagesResponseSchema, create(ListMessagesResponseSchema, {
            messages, oldestTurnIndex: turns[0]?.turnIndex, hasMore: false, totalTurns: turns.length,
        })));
    };
}
