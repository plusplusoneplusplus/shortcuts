/**
 * Chat reads (one chat with its history, older turns, process lists, the summaries index, full-text search) on
 * ChatService, aimed at the same server (and through the same fetch) as the clone-aware `CocClient` the caller holds.
 */

import type { Client } from '@connectrpc/connect';
import { Code, ConnectError } from '@connectrpc/connect';
import { timestampDate, timestampFromDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import { ChatService, ChatState, ChatView, MessageView, turnFromProto, type Message, type TurnJson } from '@plusplusoneplusplus/coc-api';
import type { CocClient, CocRequestOptions } from './coc-client';
import type { ConversationTurnsPage, PinnedTurnsResponse, ProcessDetailResponse, ProcessGetOptions, ProcessListQuery, ProcessListResponse, ProcessSearchQuery, ProcessSearchResponse, ProcessSearchResult, ProcessSummariesResponse, ProcessTurnsQuery } from '@plusplusoneplusplus/coc-shared/coc';
import { localLimitTimes } from '@plusplusoneplusplus/coc-shared/coc';
import { rpcTargetOf as targetOf, createRpcClient } from './rpc';
import { HISTORY_READ_LIMITS } from './toolOutputLimit';
import { processFromChat, summaryFromChat } from './chatRecords';

type CallOptions = Pick<CocRequestOptions, 'signal' | 'priority'>;
type Chats = Client<typeof ChatService>;
type Rec = Record<string, unknown>;

async function call<T>(work: () => Promise<unknown>): Promise<T> {
    try {
        return await work() as T;
    } catch (error) {
        if (error instanceof ConnectError) {
            throw Object.assign(new Error(error.rawMessage || error.message), error.code === Code.NotFound ? { status: 404 } : {});
        }
        throw error;
    }
}

const list = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const statuses = (v: unknown): string[] => list(v as string | string[] | undefined).flatMap(s => String(s).split(',')).map(s => s.trim()).filter(Boolean);

function ts(value: unknown): Timestamp | undefined {
    if (value === undefined || value === null || value === '') {return undefined;}
    const date = value instanceof Date ? value : new Date(value as string | number);
    return Number.isNaN(date.getTime()) ? undefined : timestampFromDate(date);
}

const iso = (value: Timestamp | undefined): string | undefined => (value ? timestampDate(value).toISOString() : undefined);

/** A page's turns as process turn JSON. */
function turnsOf(messages: Message[], exclude: string[]): TurnJson[] {
    const turns = messages.filter(m => m.turn).map(m => turnFromProto(m.turn!))
        // A notice that a thread hit its limit.
        .map(turn => (turn.displayOnly ? { ...turn, content: localLimitTimes(turn.content) } : turn));
    return exclude.includes('toolCalls') ? turns.map(({ toolCalls: _drop, ...rest }) => rest as TurnJson) : turns;
}

async function allTurns(chats: Chats, chatId: string, exclude: string[], signal?: AbortSignal): Promise<TurnJson[]> {
    const turns: TurnJson[] = [];
    let pageToken = '';
    for (;;) {
        const page = await chats.listMessages({ chatId, pageSize: 200, pageToken, view: MessageView.FULL }, { signal });
        turns.unshift(...turnsOf(page.messages, exclude));
        if (!page.nextPageToken) {return turns;}
        pageToken = page.nextPageToken;
    }
}

async function getChat(chats: Chats, id: string, query: ProcessGetOptions & { preview?: boolean }, signal?: AbortSignal) {
    const exclude = list(query.exclude as string | string[] | undefined);
    const light = exclude.includes('conversation');
    const { chat, children } = await chats.getChat({
        id, view: light ? ChatView.RECORD : ChatView.FULL, turnsLimit: query.turnsLimit ?? 0, workspaceId: query.workspace ?? '',
        includeChildren: list(query.include as string | string[] | undefined).includes('children'), jobPreview: query.preview === true,
    }, { signal });
    const process = processFromChat(chat!);
    if (query.preview) {return { process, children: [], total: 0 };}
    let history: { oldestTurnIndex: number | null; hasMore: boolean; totalTurns: number; historyRevision: number } | undefined;
    if (light) {
        // The record view has no prompt, result or structured result already.
    } else if (query.turnsLimit !== undefined) {
        const page = await chats.listMessages({ chatId: chat!.id, pageSize: query.turnsLimit, view: MessageView.FULL, ...HISTORY_READ_LIMITS }, { signal });
        process.conversationTurns = turnsOf(page.messages, exclude);
        history = { oldestTurnIndex: page.oldestTurnIndex ?? null, hasMore: page.hasMore, totalTurns: page.totalTurns, historyRevision: Number(page.historyRevision) };
    } else {
        process.conversationTurns = await allTurns(chats, chat!.id, exclude, signal);
    }
    return { process, children: children.map(processFromChat), total: children.length, ...(history ? { history } : {}) };
}

async function summaries(chats: Chats, query: ProcessListQuery = {}, signal?: AbortSignal) {
    const limit = query.limit ?? 100;
    const offset = query.offset ?? 0;
    const q = query as ProcessListQuery & { since?: unknown; until?: unknown; archived?: boolean };
    const res = await chats.listChats({
        allWorkspaces: true, includeDetail: true, workspaceId: query.workspace ?? '',
        statusIn: statuses(query.status), type: query.type ?? '', archived: q.archived,
        since: ts(q.since), until: ts(q.until), pageSize: limit, offset,
    }, { signal });
    return { summaries: res.chats.map(summaryFromChat), total: res.total, limit, offset };
}

export function chatReads(client: CocClient) {
    const chats = createRpcClient(ChatService, targetOf(client));
    return {
        get: (id: string, query?: ProcessGetOptions & { preview?: boolean }, options?: CallOptions): Promise<ProcessDetailResponse> =>
            call(() => getChat(chats, id, query ?? {}, options?.signal)),

        listTurns: (id: string, query: ProcessTurnsQuery = {}, options?: CallOptions): Promise<ConversationTurnsPage> =>
            call(async () => {
                const page = await chats.listMessages({
                    chatId: id, pageSize: query.limit ?? 0, view: MessageView.FULL, ...HISTORY_READ_LIMITS,
                    pageToken: query.beforeTurnIndex !== undefined ? String(query.beforeTurnIndex) : '',
                }, { signal: options?.signal });
                return {
                    turns: turnsOf(page.messages, []), oldestTurnIndex: page.oldestTurnIndex ?? null,
                    hasMore: page.hasMore, totalTurns: page.totalTurns, historyRevision: Number(page.historyRevision),
                };
            }),

        /** One turn with its tool outputs whole: the list read above cuts them. Newest-first paging, so the token is index + 1. */
        turn: (id: string, turnIndex: number, options?: Pick<CocRequestOptions, 'signal'>): Promise<TurnJson | undefined> =>
            call(async () => {
                const page = await chats.listMessages({
                    chatId: id, pageSize: 1, pageToken: String(turnIndex + 1), view: MessageView.FULL, omitAttachmentData: true,
                }, { signal: options?.signal });
                return turnsOf(page.messages, []).find(t => t.turnIndex === turnIndex);
            }),

        pinnedTurns: (id: string, query?: { workspace?: string }, options?: Pick<CocRequestOptions, 'signal'>): Promise<PinnedTurnsResponse> =>
            call(async () => {
                const page = await chats.listMessages({ chatId: id, pinnedOnly: true, view: MessageView.FULL, ...HISTORY_READ_LIMITS, workspaceId: query?.workspace ?? '' }, { signal: options?.signal });
                return { turns: turnsOf(page.messages, []) };
            }),

        /** Full process records (no conversation) for a summaries page. */
        list: (query: ProcessListQuery = {}): Promise<ProcessListResponse> =>
            call(async () => {
                const page = await summaries(chats, query);
                const exclude = list(query.exclude as string | string[] | undefined);
                const processes = await Promise.all(page.summaries.map(s => getChat(chats, String(s.id), { workspace: query.workspace, exclude: (exclude.length ? exclude : 'conversation') as ProcessGetOptions['exclude'] })
                    .then(r => r.process).catch(() => undefined)));
                return { processes: processes.filter((p): p is Rec => !!p), total: page.total, limit: page.limit, offset: page.offset };
            }),

        summaries: (query?: ProcessListQuery, options?: Pick<CocRequestOptions, 'signal'>): Promise<ProcessSummariesResponse> =>
            call(() => summaries(chats, query, options?.signal)),

        /** One result per chat of a workspace (repo or project) whose title, prompt or messages match; summary rows. */
        searchWorkspaceChats: (query: { q: string; workspace: string; limit?: number }, options?: Pick<CocRequestOptions, 'signal'>): Promise<{ summaries: Rec[] }> =>
            call(async () => {
                if (!query.q.trim()) {return { summaries: [] };}
                const res = await chats.searchChats({ query: query.q, projectId: query.workspace, limit: query.limit ?? 50 }, { signal: options?.signal });
                return {
                    summaries: res.results.flatMap(r => (r.chat ? [r.chat] : [])).map(chat => ({
                        id: chat.id, workspaceId: query.workspace, title: chat.title, promptPreview: chat.preview,
                        status: chat.state === ChatState.WORKING ? 'running' : chat.state === ChatState.FAILED ? 'failed' : 'completed',
                        ...(chat.state === ChatState.NEEDS_YOU ? { pendingAskUserCount: 1 } : {}),
                        ...(chat.parentChatId ? { parentProcessId: chat.parentChatId } : {}),
                        startTime: iso(chat.createdAt) ?? '', activityAt: iso(chat.updatedAt),
                    })),
                };
            }),

        search: (query: ProcessSearchQuery, options?: Pick<CocRequestOptions, 'signal'>): Promise<ProcessSearchResponse> =>
            call(async () => {
                const limit = query.limit ?? 50;
                const offset = query.offset ?? 0;
                const q = query.q;
                if (!q.trim()) {return { results: [], total: 0, query: '', limit, offset };}
                const res = await chats.searchChats({
                    query: q, messagesOnly: true, workspaceId: query.workspace ?? '', statusIn: statuses(query.status), type: query.type ?? '',
                    since: ts(query.since), until: ts(query.until), limit, offset,
                }, { signal: options?.signal });
                return {
                    results: res.results.map(r => ({
                        processId: r.chat?.id ?? '', turnIndex: r.turnIndex, role: r.role, snippet: r.rawSnippet, rank: r.rank,
                        ...(r.chat?.detail?.generatedTitle ? { processTitle: r.chat.detail.generatedTitle } : {}),
                        promptPreview: r.chat?.detail?.promptPreview ?? '', processStatus: r.chat?.detail?.status ?? '', processType: r.chat?.detail?.type ?? '',
                        workspaceId: r.chat?.detail?.workspaceId ?? '', startTime: iso(r.chat?.createdAt) ?? '',
                    })),
                    total: res.total, query: q, limit, offset,
                };
            }),

        /**
         * The chats whose title has the query, in `workspace` (or every workspace), newest first, as `search` results
         * with no message: `search` finds only messages. No snippet, as the title shows the match, and no turn.
         * The per-chat search has no offset or total and answers at most 100 chats, so this asks for 100 once: past
         * 100 title matches, only the newest 100 are found and counted.
         */
        searchTitles: (query: { q: string; workspace?: string }, options?: Pick<CocRequestOptions, 'signal'>): Promise<Omit<ProcessSearchResult, 'turnIndex'>[]> =>
            call(async () => {
                if (!query.q.trim()) {return [];}
                const res = await chats.searchChats({ query: query.q, projectId: query.workspace ?? '', limit: TITLES_LIMIT }, { signal: options?.signal });
                return res.results.flatMap(({ chat, messageId, snippet }) => (chat && !messageId && inTitle(chat.title, snippet) ? [{
                    processId: chat.id, role: '', snippet: '', rank: 0, processTitle: chat.title, promptPreview: '',
                    processStatus: chat.state === ChatState.WORKING ? 'running' : chat.state === ChatState.FAILED ? 'failed' : 'completed', processType: '',
                    workspaceId: query.workspace || chat.repoId || chat.projectId || GLOBAL_WORKSPACE_ID, startTime: iso(chat.createdAt) ?? '',
                }] : []));
            }),

        /**
         * One result per chat, in every workspace (or `workspace`'s), as the server ranks them: chats whose title has
         * the query, then chats whose messages have it (with the message's `<mark>` snippet), then chats whose last
         * message has it. A title match has no snippet: the title shows it.
         */
        findChats: (query: { q: string; workspace?: string; limit?: number }, options?: Pick<CocRequestOptions, 'signal'>): Promise<{ results: ProcessSearchResult[] }> =>
            call(async () => {
                if (!query.q.trim()) {return { results: [] };}
                const res = await chats.searchChats({ query: query.q, projectId: query.workspace ?? '', limit: query.limit ?? 50 }, { signal: options?.signal });
                return {
                    results: res.results.flatMap(r => (r.chat ? [{
                        processId: r.chat.id, turnIndex: r.turnIndex, role: r.role, rank: r.rank,
                        snippet: r.messageId ? r.rawSnippet : inTitle(r.chat.title, r.snippet) ? '' : marked(r.snippet, r.highlights),
                        ...(r.chat.title ? { processTitle: r.chat.title } : {}), promptPreview: '', processStatus: '', processType: '',
                        workspaceId: r.chat.repoId || r.chat.projectId || GLOBAL_WORKSPACE_ID, startTime: iso(r.chat.createdAt) ?? '',
                    }] : [])),
                };
            }),
    };
}

const GLOBAL_WORKSPACE_ID = 'global-workspace-00';

/** The most chats SearchChats answers without `messagesOnly`. */
const TITLES_LIMIT = 100;

/** Whether an excerpt is of the title (an excerpt may be cut with "…" at either end). */
const inTitle = (title: string, snippet: string) => !!snippet && title.includes(snippet.replace(/^…|…$/g, ''));

/** Plain text with its highlights (in code points) as `<mark>` tags, as the full-text index marks a message. */
function marked(text: string, highlights: readonly { start: number; length: number }[]): string {
    const points = Array.from(text);
    let out = '';
    let at = 0;
    for (const { start, length } of [...highlights].sort((a, b) => a.start - b.start)) {
        if (start < at) {continue;}
        out += points.slice(at, start).join('') + '<mark>' + points.slice(start, start + length).join('') + '</mark>';
        at = start + length;
    }
    return out + points.slice(at).join('');
}

export type ChatReads = ReturnType<typeof chatReads>;
