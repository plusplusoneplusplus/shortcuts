/**
 * Bridge suites fake agents with the old `/api/processes` REST answers
 * (`{ process: { conversationTurns } }`). The bridges now read chats over the
 * agent's ChatService; this wraps such a fake fetch so ChatService calls are
 * answered from it: GetChat / ListMessages from `GET /api/processes/:id`,
 * ListChats from `GET /api/processes`. Other requests go to the fake as is.
 */

import { create, toJson } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import {
    ChatSchema, GetChatResponseSchema, ListChatsResponseSchema, ListMessagesResponseSchema, MessageSchema, Role,
    chatDetailToProto, chatMetadataToProto, turnToProto, type TurnInput,
} from '@plusplusoneplusplus/coc-api';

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

async function restBody(res: any): Promise<Rec | undefined> {
    if (!res) {return undefined;}
    if (typeof res.json === 'function') {
        try { return await res.json(); } catch { return undefined; }
    }
    return undefined;
}

export function chatRpcOverRest(fake: FetchLike): FetchLike {
    const lastProcess = new Map<string, Rec>();
    return async (input: any, init?: any) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const rpc = RPC.exec(url.pathname);
        if (!rpc) {return fake(input, init);}
        const body: Rec = init?.body ? JSON.parse(typeof init.body === 'string' ? init.body : new TextDecoder().decode(init.body)) : {};
        const base = url.pathname.slice(0, url.pathname.indexOf('/rpc/'));
        const rest = (path: string) => fake(`${url.origin}${base}${path}`, { signal: init?.signal });
        const failed = (res: any) => json(res?.status && res.status >= 400 ? res.status : 404, { code: 'not_found', message: `HTTP ${res?.status ?? 404}` });

        if (rpc[1] === 'ListChats') {
            const q = new URLSearchParams();
            if (body.workspaceId) {q.set('workspace', body.workspaceId);}
            if (body.pageSize) {q.set('limit', String(body.pageSize));}
            const res = await rest(`/api/processes?${q}`);
            if (res?.ok === false) {return failed(res);}
            const payload = await restBody(res) ?? {};
            const rows: Rec[] = payload.summaries ?? payload.processes ?? [];
            const chats = rows.map(chatOf);
            return json(200, toJson(ListChatsResponseSchema, create(ListChatsResponseSchema, { chats, total: chats.length })));
        }

        const id = String(body.id ?? body.chatId ?? '');
        let process = rpc[1] === 'ListMessages' ? lastProcess.get(id) : undefined;
        if (!process) {
            const ws = body.workspaceId ? `?workspaceId=${encodeURIComponent(body.workspaceId)}` : '';
            const res = await rest(`/api/processes/${id}${ws}`);
            if (!res || res.ok === false) {return failed(res);}
            const payload = await restBody(res);
            if (!payload) {return failed({ status: 404 });}
            process = (payload.process ?? payload) as Rec;
            lastProcess.set(id, process);
        }
        if (rpc[1] === 'GetChat') {
            return json(200, toJson(GetChatResponseSchema, create(GetChatResponseSchema, { chat: chatOf({ id, ...process }) })));
        }
        lastProcess.delete(id);
        const turns: TurnInput[] = ((process.conversationTurns ?? process.conversation ?? process.turns ?? []) as Rec[])
            .map((turn, i) => ({ ...turn, content: turn.content ?? turn.text, turnIndex: turn.turnIndex ?? i }) as TurnInput);
        const messages = turns.map(turn => create(MessageSchema, {
            id: `t${turn.turnIndex}`, chatId: id, role: turn.role === 'user' ? Role.USER : Role.ASSISTANT, turn: turnToProto(turn),
        }));
        return json(200, toJson(ListMessagesResponseSchema, create(ListMessagesResponseSchema, {
            messages, oldestTurnIndex: turns[0]?.turnIndex, hasMore: false, totalTurns: turns.length,
        })));
    };
}
