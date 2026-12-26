/**
 * Playwright fakes for the dashboard's chat reads, which go over ChatService
 * RPC (`/rpc/coc.v1.ChatService/*`) instead of `GET /api/processes/:id`.
 *
 * Specs keep thinking in process records and conversation turns: these
 * helpers decode the RPC answer to the old process JSON (coc-api
 * `processFromChat`), let the spec change it, and encode it back.
 */
import type { Page, Route } from '@playwright/test';
import { create, fromJson, toJson, type JsonValue } from '@bufbuild/protobuf';
import {
    ChatSchema, GetChatResponseSchema, ListMessagesResponseSchema, MessageSchema, Role,
    turnToProto,
    type TurnInput,
} from '@plusplusoneplusplus/coc-api';
import { processFromChat } from '../../../src/server/rpc/chat-detail';
import { chatDetailToProto, chatMetadataToProto } from '../../helpers/chat-to-proto';

type ProcessJson = Record<string, any>;
type ChatMatch = string | ((chatId: string) => boolean);

const matches = (match: ChatMatch, id: string) => (typeof match === 'string' ? match === id : match(id));

function requestBody(route: Route): Record<string, any> {
    try { return JSON.parse(route.request().postData() || '{}'); } catch { return {}; }
}

/** Encode a process record (old REST JSON) as the chat GetChat answers with. */
function chatFromProcess(process: ProcessJson, base?: ReturnType<typeof create<typeof ChatSchema>>) {
    const chat = base ?? create(ChatSchema, { id: process.id, title: process.customTitle || process.title || process.promptPreview || '' });
    chat.detail = chatDetailToProto(process, { full: true });
    chat.metadata = chatMetadataToProto(process);
    chat.archived = !!process.archived;
    return chat;
}

/**
 * Change the process record the dashboard reads for matching chats. `patch`
 * gets the real server's record (old REST shape, without the conversation)
 * and returns the record to show (or mutates it in place).
 */
export async function patchChatProcess(page: Page, match: ChatMatch, patch: (process: ProcessJson) => ProcessJson | void): Promise<void> {
    await page.route('**/rpc/coc.v1.ChatService/GetChat', async route => {
        const body = requestBody(route);
        if (!matches(match, String(body.id ?? ''))) {return route.fallback();}
        try {
            const response = await route.fetch();
            if (!response.ok()) {return route.fulfill({ response });}
            const answer = fromJson(GetChatResponseSchema, await response.json() as JsonValue, { ignoreUnknownFields: true });
            const process = processFromChat(answer.chat!);
            const next = patch(process) ?? process;
            answer.chat = chatFromProcess(next, answer.chat);
            await route.fulfill({ response, json: toJson(GetChatResponseSchema, answer) });
        } catch {
            // The page may close while a read is in flight.
        }
    });
}

/** Answer GetChat for a chat entirely from a fake process record (no server record needed). */
export async function fakeChatProcess(page: Page, process: ProcessJson): Promise<void> {
    await page.route('**/rpc/coc.v1.ChatService/GetChat', async route => {
        if (requestBody(route).id !== process.id) {return route.fallback();}
        const answer = create(GetChatResponseSchema, { chat: chatFromProcess(process) });
        await route.fulfill({ status: 200, contentType: 'application/json', json: toJson(GetChatResponseSchema, answer) });
    });
}

/** Answer the full-view ListMessages of a chat with these conversation turns. */
export async function routeChatTurns(page: Page, match: ChatMatch, turns: TurnInput[] | (() => TurnInput[])): Promise<void> {
    await page.route('**/rpc/coc.v1.ChatService/ListMessages', async route => {
        const body = requestBody(route);
        const chatId = String(body.chatId ?? '');
        if (!matches(match, chatId)) {return route.fallback();}
        const all = typeof turns === 'function' ? turns() : turns;
        const answer = create(ListMessagesResponseSchema, {
            messages: all.map(turn => create(MessageSchema, {
                id: `t${turn.turnIndex}`, chatId, role: turn.role === 'user' ? Role.USER : Role.ASSISTANT, turn: turnToProto(turn),
            })),
            oldestTurnIndex: all[0]?.turnIndex,
            hasMore: false,
            totalTurns: all.length,
        });
        await route.fulfill({ status: 200, contentType: 'application/json', json: toJson(ListMessagesResponseSchema, answer) });
    });
}

// ---------------------------------------------------------------------------
// Live chat activity (EventService.Watch with a chat `activity` subscription),
// which replaced the `/api/processes/:id/stream` SSE route.
// ---------------------------------------------------------------------------

/** URL glob of the one live-update stream. */
export const WATCH_ROUTE = '**/rpc/coc.v1.EventService/Watch';

/** Chat subscriptions on a multiplexed Watch request. */
export function watchedChats(route: Route): { id: string; chatId: string; warmOnly: boolean }[] {
    const raw = route.request().postDataBuffer();
    if (!raw || raw.length < 5) {return [];}
    try {
        const body = JSON.parse(raw.subarray(5).toString('utf8'));
        return (body.subscriptions ?? []).filter((s: any) => s.chat?.activity)
            .map((s: any) => ({ id: s.id, chatId: s.chat.chatId, warmOnly: s.chat.warmOnly === true }));
    } catch { return []; }
}

/** Prefer the main chat when its warm-status subscription shares the request. */
export function watchedChat(route: Route): ReturnType<typeof watchedChats>[number] | undefined {
    const chats = watchedChats(route);
    return chats.find(chat => !chat.warmOnly) ?? chats[0];
}

/** A Connect JSON server-stream body carrying these chat activity events (and an end frame when `end`). */
export function chatActivityBody(events: { kind: string; data: Record<string, unknown> }[], end = true, subscriptionIds = ['chat']): Buffer {
    const frame = (flags: number, body: unknown) => {
        const json = Buffer.from(JSON.stringify(body), 'utf8');
        const head = Buffer.alloc(5);
        head[0] = flags;
        head.writeUInt32BE(json.length, 1);
        return Buffer.concat([head, json]);
    };
    return Buffer.concat([
        frame(0, { heartbeat: true }),
        ...subscriptionIds.flatMap(subscriptionId => events.map(e => frame(0, { subscriptionId, activity: e }))),
        ...(end ? [frame(2, {})] : []),
    ]);
}

/** Answer the main (not warm-only) activity stream of matching chats with these events. */
export async function routeChatActivity(page: Page, match: ChatMatch, events: { kind: string; data: Record<string, unknown> }[]): Promise<void> {
    await page.route(WATCH_ROUTE, async route => {
        const chats = watchedChats(route).filter(chat => !chat.warmOnly && matches(match, chat.chatId));
        if (!chats.length) {
            await route.fallback();
            return;
        }
        await route.fulfill({ status: 200, contentType: 'application/connect+json', body: chatActivityBody(events, false, chats.map(chat => chat.id)) });
    });
}

/** Where the dashboard sends a chat message (ChatService.SendMessage, the composer's body as `options`). */
export const SEND_MESSAGE_PATH = '/rpc/coc.v1.ChatService/SendMessage';

/** The SendMessage request a route carries: chat id, text, workspace and the composer's extra fields. */
export interface SentMessage { chatId: string; text: string; workspaceId: string; options: Record<string, unknown> }

export function sentMessage(route: Route): SentMessage {
    const body = route.request().postDataJSON() as Partial<SentMessage>;
    return { chatId: body.chatId ?? '', text: body.text ?? '', workspaceId: body.workspaceId ?? '', options: body.options ?? {} };
}

/** Fakes SendMessage for one chat: `handle` answers it (or continues it); other chats go through. */
export async function routeSendMessage(page: Page, chatId: string, handle: (route: Route, sent: SentMessage) => Promise<void> | void): Promise<void> {
    await page.route(url => url.pathname === SEND_MESSAGE_PATH, async route => {
        const sent = sentMessage(route);
        if (sent.chatId !== chatId) {return route.fallback();}
        await handle(route, sent);
    });
}

/**
 * A Connect error answer. `httpStatus` is the status the old REST route sent
 * (e.g. 410 for an ended session), which the dashboard still reads.
 */
export function connectError(code: string, message: string, httpStatus?: number, errorCode?: string) {
    const status = code === 'internal' || code === 'unknown' ? 500 : code === 'unavailable' ? 503 : code === 'not_found' ? 404 : 400;
    return {
        status,
        contentType: 'application/json',
        headers: { ...(httpStatus ? { 'coc-http-status': String(httpStatus) } : {}), ...(errorCode ? { 'coc-error-code': errorCode } : {}) },
        body: JSON.stringify({ code, message }),
    };
}
