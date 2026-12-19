/**
 * Test-only: the old `ProcessesClient` read methods over ChatService, in the
 * JSON shapes the removed `/api/processes` read routes answered with. Server
 * suites written against that wire use it through chat-reads-rpc-request.ts.
 * The dashboard's own copy lives in coc-dashboard src/react/api/chatReads.ts.
 */

import type { Client } from '@connectrpc/connect';
import { timestampDate, timestampFromDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import { ChatView, MessageView, turnFromProto, type ChatService, type TurnJson } from '@plusplusoneplusplus/coc-api';
import { processFromChat, summaryFromChat } from '../../src/server/rpc/chat-detail';

type DateLike = Date | string | number | null | undefined;
type Rec = Record<string, unknown>;

function ts(value: unknown): Timestamp | undefined {
    if (value === undefined || value === null || value === '') {return undefined;}
    const date = value instanceof Date ? value : new Date(value as string | number);
    return Number.isNaN(date.getTime()) ? undefined : timestampFromDate(date);
}

function iso(value: Timestamp | undefined): string | undefined {
    return value ? timestampDate(value).toISOString() : undefined;
}

export type ProcessStatusFilter = string | string[] | undefined;

export interface ChatReadsListQuery {
    workspace?: string;
    status?: ProcessStatusFilter;
    type?: string;
    limit?: number;
    offset?: number;
    archived?: boolean;
    /** Only chats started at or after / before these times (summaries). */
    since?: DateLike;
    until?: DateLike;
    exclude?: 'conversation' | 'toolCalls' | Array<'conversation' | 'toolCalls'>;
}

export interface ChatReadsGetQuery {
    workspace?: string;
    exclude?: 'conversation' | 'toolCalls' | Array<'conversation' | 'toolCalls'>;
    include?: 'children' | Array<'children'>;
    turnsLimit?: number;
    preview?: boolean;
}

export interface ChatReadsSearchQuery {
    q: string;
    workspace?: string;
    status?: ProcessStatusFilter;
    type?: string;
    since?: string;
    until?: string;
    limit?: number;
    offset?: number;
}

export interface ChatReadsCallOptions { signal?: AbortSignal }

const list = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const statuses = (v: ProcessStatusFilter): string[] => list(v).flatMap(s => s.split(',')).map(s => s.trim()).filter(Boolean);

/** Every turn of a page as the old routes' JSON turns. */
function turnsOf(messages: { turn?: Parameters<typeof turnFromProto>[0] }[], exclude: string[]): TurnJson[] {
    const turns = messages.filter(m => m.turn).map(m => turnFromProto(m.turn!));
    return exclude.includes('toolCalls') ? turns.map(({ toolCalls: _drop, ...rest }) => rest as TurnJson) : turns;
}

/**
 * The old ProcessesClient read methods over ChatService, answering with the
 * same JSON shapes (`{ process, children, total, history? }`, turn pages,
 * `{ summaries, total, limit, offset }`, `{ results, total, query, ... }`).
 */
export function createChatReadsFacade(chats: Client<typeof ChatService>) {
    async function allTurns(chatId: string, exclude: string[], signal?: AbortSignal) {
        const turns: TurnJson[] = [];
        let pageToken = '';
        for (;;) {
            const page = await chats.listMessages({ chatId, pageSize: 200, pageToken, view: MessageView.FULL }, { signal });
            turns.unshift(...turnsOf(page.messages, exclude));
            if (!page.nextPageToken) {return turns;}
            pageToken = page.nextPageToken;
        }
    }

    return {
        /** `GET /api/processes/:id`. */
        async get(id: string, query: ChatReadsGetQuery = {}, options: ChatReadsCallOptions = {}) {
            const exclude = list(query.exclude);
            const light = exclude.includes('conversation');
            const { chat, children } = await chats.getChat({
                id, view: light ? ChatView.RECORD : ChatView.FULL, turnsLimit: query.turnsLimit ?? 0, workspaceId: query.workspace ?? '',
                includeChildren: list(query.include).includes('children'), jobPreview: query.preview === true,
            }, { signal: options.signal });
            const process = processFromChat(chat!);
            if (query.preview) {return { process, children: [], total: 0 };}
            let history: { oldestTurnIndex: number | null; hasMore: boolean; totalTurns: number; historyRevision: number } | undefined;
            if (light) {
                // The record view has no prompt, result or structured result already.
            } else if (query.turnsLimit !== undefined) {
                const page = await chats.listMessages({ chatId: chat!.id, pageSize: query.turnsLimit, view: MessageView.FULL }, { signal: options.signal });
                process.conversationTurns = turnsOf(page.messages, exclude);
                history = { oldestTurnIndex: page.oldestTurnIndex ?? null, hasMore: page.hasMore, totalTurns: page.totalTurns, historyRevision: Number(page.historyRevision) };
            } else {
                process.conversationTurns = await allTurns(chat!.id, exclude, options.signal);
            }
            return {
                process, children: children.map(processFromChat), total: children.length,
                ...(history ? { history } : {}),
            };
        },

        /** `GET /api/processes/:id/turns`. */
        async listTurns(id: string, query: { workspace?: string; beforeTurnIndex?: number; limit?: number } = {}, options: ChatReadsCallOptions = {}) {
            const page = await chats.listMessages({
                chatId: id, pageSize: query.limit ?? 0, view: MessageView.FULL,
                pageToken: query.beforeTurnIndex !== undefined ? String(query.beforeTurnIndex) : '',
            }, { signal: options.signal });
            return {
                turns: turnsOf(page.messages, []), oldestTurnIndex: page.oldestTurnIndex ?? null,
                hasMore: page.hasMore, totalTurns: page.totalTurns, historyRevision: Number(page.historyRevision),
            };
        },

        /** `GET /api/processes/:id/turns/pinned`: the chat's pinned turns. */
        async pinnedTurns(id: string, query: { workspace?: string } = {}, options: ChatReadsCallOptions = {}) {
            const page = await chats.listMessages({ chatId: id, pinnedOnly: true, view: MessageView.FULL, workspaceId: query.workspace ?? '' }, { signal: options.signal });
            return { turns: turnsOf(page.messages, []) };
        },

        /** `GET /api/processes/summaries`. */
        async summaries(query: ChatReadsListQuery = {}, options: ChatReadsCallOptions = {}) {
            const limit = query.limit ?? 100;
            const offset = query.offset ?? 0;
            const res = await chats.listChats({
                allWorkspaces: true, includeDetail: true, workspaceId: query.workspace ?? '',
                statusIn: statuses(query.status), type: query.type ?? '', archived: query.archived,
                since: ts(query.since), until: ts(query.until),
                pageSize: limit, offset,
            }, { signal: options.signal });
            return { summaries: res.chats.map(summaryFromChat), total: res.total, limit, offset };
        },

        /** `GET /api/processes`: full process records (no conversation). */
        async list(query: ChatReadsListQuery = {}, options: ChatReadsCallOptions = {}) {
            const page = await this.summaries(query, options);
            const processes = await Promise.all(page.summaries.map(s => this.get(String(s.id), { workspace: query.workspace, exclude: list(query.exclude).length ? query.exclude : 'conversation' }, options)
                .then(r => r.process).catch(() => undefined)));
            return { processes: processes.filter((p): p is Rec => !!p), total: page.total, limit: page.limit, offset: page.offset };
        },

        /** `GET /api/processes/search`. */
        async search(query: ChatReadsSearchQuery, options: ChatReadsCallOptions = {}) {
            const limit = query.limit ?? 50;
            const offset = query.offset ?? 0;
            const q = query.q.trim();
            if (!q) {return { results: [], total: 0, query: '', limit, offset };}
            const res = await chats.searchChats({
                query: q, messagesOnly: true, workspaceId: query.workspace ?? '', statusIn: statuses(query.status), type: query.type ?? '',
                since: ts(query.since as DateLike), until: ts(query.until as DateLike), limit, offset,
            }, { signal: options.signal });
            return {
                results: res.results.map(r => ({
                    processId: r.chat?.id ?? '', turnIndex: r.turnIndex, role: r.role, snippet: r.rawSnippet, rank: r.rank,
                    ...(r.chat?.detail?.generatedTitle ? { processTitle: r.chat.detail.generatedTitle } : {}),
                    promptPreview: r.chat?.detail?.promptPreview ?? '', processStatus: r.chat?.detail?.status ?? '', processType: r.chat?.detail?.type ?? '',
                    workspaceId: r.chat?.detail?.workspaceId ?? '', startTime: iso(r.chat?.createdAt) ?? '',
                })),
                total: res.total, query: q, limit, offset,
            };
        },
    };
}

export type ChatReadsFacade = ReturnType<typeof createChatReadsFacade>;
