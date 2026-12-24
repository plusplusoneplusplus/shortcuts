/**
 * ChatService reads for clients that need a chat's whole record (the
 * dashboard): GetChat with CHAT_VIEW_FULL, ListMessages with
 * MESSAGE_VIEW_FULL, ListChats over every workspace's index
 * (all_workspaces) and per-message full-text SearchChats (messages_only).
 * Data comes from the same chat read ops as the `/api/processes` routes.
 */

import { create } from '@bufbuild/protobuf';
import { timestampDate, timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError } from '@connectrpc/connect';
import {
    ChatKind, ChatSchema, ChatSearchResultSchema, ChatView, MessageView,
    limitToolOutputs, limitTurnToolOutputs, snippetFromMarked, turnToProto, withAttachmentRefs,
    type Chat, type GetChatRequest, type ListChatsRequest, type ListMessagesRequest, type Message, type SearchChatsRequest,
} from '@plusplusoneplusplus/coc-api';
import type { AIProcess, AIProcessStatus, ConversationTurn, ProcessFilter, ProcessIndexEntry } from '@plusplusoneplusplus/forge';
import { APIError } from '../errors';
import type { ChatReadOps } from '../processes/chat-read-ops';
import { chatDetailToProto, chatMetadataToProto } from './chat-detail';
import { continuePage, offsetOf } from './paging';
import { askUserAnswersOf, withAskUserAnswers } from '../llm-tools/ask-user-answers';

const STATUSES = new Set<string>(['queued', 'running', 'cancelling', 'completed', 'failed', 'cancelled']);

export interface ChatReadRpcDeps {
    reads: ChatReadOps;
    /** A Chat for an index entry, as ChatService lists it. */
    toChat: (entry: ProcessIndexEntry, process?: AIProcess) => Chat;
    /**
     * Chats for a page of index entries, reading each workspace's read state and
     * group once for the whole page (toChat reads them per chat). Folder ids are
     * left to the caller. Falls back to toChat per entry when omitted.
     */
    toChats?: (entries: ProcessIndexEntry[]) => Chat[];
    /** The index entry a process would have. */
    entryOf: (process: AIProcess) => ProcessIndexEntry;
    /** A turn as a light message (parts), as ChatService sends it. */
    /** `startHint`: the prompt time before an assistant turn, for replies stored without a timeline. */
    toMessage: (chatId: string, turn: ConversationTurn, process: AIProcess, startHint?: Date | string) => Message;
}

/** APIErrors from the read ops as Connect errors. */
async function connect<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (error) {
        if (error instanceof APIError) {
            throw new ConnectError(error.message, error.statusCode === 404 ? Code.NotFound : error.statusCode === 400 ? Code.InvalidArgument : Code.Internal);
        }
        throw error;
    }
}

export function chatSearchError(error: unknown): ConnectError {
    if (error instanceof ConnectError) {return error;}
    return new ConnectError(`searching the messages failed: ${error instanceof Error ? error.message : String(error)}`, Code.Internal);
}

/** FULL reads keep attachments as stored; only a caller that asks leaves their bytes out. */
const withoutAttachmentData = (message: Message, req: ListMessagesRequest): Message =>
    req.omitAttachmentData ? withAttachmentRefs(message, true) : message;

const statusFilter = (values: string[]): AIProcessStatus[] | undefined => {
    const valid = values.filter(s => STATUSES.has(s)) as AIProcessStatus[];
    return valid.length ? valid : undefined;
};

/** A project's own chat reads as "<project> project chat" unless the user renamed it (toChat sets the title). */
function nameProjectChat(chat: Chat): void {
    if (chat.kind === ChatKind.PROJECT_CHAT && chat.detail && !chat.detail.customTitle) {chat.detail.generatedTitle = chat.title;}
}

export function createChatReadRpc(deps: ChatReadRpcDeps) {
    const { reads } = deps;

    /** A chat with its full detail, from a process (or an index entry) record. */
    function fullChat(process: AIProcess, full: boolean): Chat {
        const record = process as unknown as Record<string, unknown>;
        const chat = deps.toChat(deps.entryOf(process), process);
        chat.detail = chatDetailToProto(record, { full });
        nameProjectChat(chat);
        chat.metadata = full ? chatMetadataToProto(record) : undefined;
        return chat;
    }

    /** True when GetChat needs the read ops rather than the light path. */
    function wantsDetail(req: GetChatRequest): boolean {
        return req.view === ChatView.FULL || req.view === ChatView.RECORD || req.includeChildren || req.jobPreview || !!req.workspaceId;
    }

    async function getChat(req: GetChatRequest): Promise<{ chat: Chat; children: Chat[] }> {
        const full = req.view === ChatView.FULL;
        const detail = await connect(() => reads.get(req.id, {
            workspaceId: req.workspaceId || undefined,
            // Only the full view reads the conversation (for the prompt, result and cost estimate).
            ...(full ? {} : { exclude: ['conversation'] }),
            ...(full && req.turnsLimit > 0 ? { history: { limit: Math.min(req.turnsLimit, 200) } } : {}),
            includeChildren: req.includeChildren,
            preview: req.jobPreview,
        }));
        if (!detail) {throw new ConnectError(`chat ${req.id} not found`, Code.NotFound);}
        return {
            chat: fullChat(detail.process, full || req.view === ChatView.RECORD || req.jobPreview),
            children: detail.children.map(child => fullChat(child, true)),
        };
    }

    async function listMessages(req: ListMessagesRequest, fallback: () => Promise<{ messages: Message[]; nextPageToken: string }>) {
        if (req.pinnedOnly) {return pinnedMessages(req);}
        if (req.view !== MessageView.FULL) {
            return fallback();
        }
        const before = req.pageToken ? offsetOf(req.pageToken) : undefined;
        const limit = req.pageSize > 0 ? Math.min(req.pageSize, 200) : 200;
        const workspaceId = req.workspaceId || undefined;
        const detail = await connect(() => reads.get(req.chatId, { workspaceId, exclude: ['conversation'] }));
        if (!detail) {throw new ConnectError(`chat ${req.chatId} not found`, Code.NotFound);}
        const page = await reads.turns(req.chatId, workspaceId, { limit, ...(before !== undefined ? { beforeTurnIndex: before } : {}) });
        const turns = page?.turns ?? [];
        const answers = askUserAnswersOf(detail.process);
        const messages = turns.map((turn, i) => {
            const previous = i > 0 ? turns[i - 1] : undefined;
            const message = deps.toMessage(detail.process.id, turn, detail.process, previous?.role === 'user' ? previous.timestamp : undefined);
            // The dashboard's ask_user card reads the call's result: give an answered card its answers.
            message.turn = limitTurnToolOutputs(
                turnToProto(withAskUserAnswers(turn, answers) as unknown as Parameters<typeof turnToProto>[0]), req.toolOutputMaxBytes, req.keepToolNames);
            return withoutAttachmentData(limitToolOutputs(message, req.toolOutputMaxBytes, req.keepToolNames), req);
        });
        return {
            messages,
            nextPageToken: page?.hasMore && page.oldestTurnIndex !== null ? String(page.oldestTurnIndex) : '',
            oldestTurnIndex: page?.oldestTurnIndex ?? undefined,
            hasMore: page?.hasMore ?? false,
            totalTurns: page?.totalTurns ?? 0,
            historyRevision: BigInt(page?.historyRevision ?? 0),
        };
    }

    /** A chat's pinned messages (ListMessages pinned_only), newest pin first. */
    async function pinnedMessages(req: ListMessagesRequest) {
        const pinned = await connect(() => reads.pinnedTurns(req.chatId, req.workspaceId || undefined));
        if (!pinned) {throw new ConnectError(`chat ${req.chatId} not found`, Code.NotFound);}
        const { process } = pinned;
        const full = req.view === MessageView.FULL;
        const messages = pinned.turns.map(turn => {
                const message = deps.toMessage(process.id, turn, process);
                message.pinned = true;
                if (turn.pinnedAt) {message.pinnedAt = timestampFromDate(new Date(turn.pinnedAt));}
                if (full) {message.turn = limitTurnToolOutputs(turnToProto(turn as unknown as Parameters<typeof turnToProto>[0]), req.toolOutputMaxBytes, req.keepToolNames);}
                return withoutAttachmentData(limitToolOutputs(message, req.toolOutputMaxBytes, req.keepToolNames), req);
            });
        return { messages, nextPageToken: '' };
    }

    /** ListChats with all_workspaces: the raw index, every workspace, in index order. */
    async function listIndex(req: ListChatsRequest): Promise<{ chats: Chat[]; nextPageToken: string; total: number }> {
        const limit = req.pageSize > 0 ? req.pageSize : 100;
        const offset = Math.max(0, req.offset);
        const filter: ProcessFilter = {
            ...(req.workspaceId ? { workspaceId: req.workspaceId } : {}),
            ...(statusFilter(req.statusIn) ? { status: statusFilter(req.statusIn) } : {}),
            ...(req.type ? { type: req.type as ProcessFilter['type'] } : {}),
            ...(req.archived !== undefined ? { archived: req.archived } : {}),
            ...(req.since ? { since: timestampDate(req.since) } : {}),
            ...(req.until ? { until: timestampDate(req.until) } : {}),
            limit, offset,
        };
        const page = await connect(() => reads.summaries(filter));
        const entries = page.summaries as ProcessIndexEntry[];
        const base = deps.toChats ? deps.toChats(entries) : entries.map(entry => deps.toChat(entry));
        const chats = entries.map((entry, i) => {
            const chat = base[i];
            chat.detail = chatDetailToProto(entry as unknown as Record<string, unknown>);
            nameProjectChat(chat);
            chat.folderId = typeof entry.folderId === 'string' ? entry.folderId : '';
            return chat;
        });
        return { chats, nextPageToken: continuePage(offset, chats.length, offset + chats.length < page.total), total: page.total };
    }

    /** SearchChats with messages_only: every full-text hit, best first. */
    async function searchMessages(req: SearchChatsRequest) {
        const limit = req.limit > 0 ? Math.min(req.limit, 200) : 50;
        const filter: ProcessFilter = {
            ...(req.workspaceId ? { workspaceId: req.workspaceId } : {}),
            ...(statusFilter(req.statusIn) ? { status: statusFilter(req.statusIn) } : {}),
            ...(req.type ? { type: req.type as ProcessFilter['type'] } : {}),
            ...(req.since ? { since: timestampDate(req.since) } : {}),
            ...(req.until ? { until: timestampDate(req.until) } : {}),
            limit, offset: Math.max(0, req.offset),
        };
        const { results, total } = await connect(() => reads.search(req.query, filter)).catch(error => { throw chatSearchError(error); });
        return {
            total,
            results: results.map(hit => {
                const start = new Date(hit.startTime);
                const chat = create(ChatSchema, {
                    id: hit.processId,
                    title: hit.processTitle || hit.promptPreview,
                    createdAt: Number.isNaN(start.getTime()) ? undefined : timestampFromDate(start),
                    detail: { type: hit.processType, status: hit.processStatus, promptPreview: hit.promptPreview, workspaceId: hit.workspaceId, generatedTitle: hit.processTitle ?? '' },
                });
                return create(ChatSearchResultSchema, {
                    chat, messageId: `t${hit.turnIndex}`, ...snippetFromMarked(hit.snippet),
                    turnIndex: hit.turnIndex, role: hit.role, rank: hit.rank, rawSnippet: hit.snippet,
                });
            }),
        };
    }

    return { wantsDetail, getChat, listMessages, listIndex, searchMessages };
}
