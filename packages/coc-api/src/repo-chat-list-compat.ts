/**
 * The REST repo chat list calls (`client.workspaces.history`, `pinned`,
 * `deleteHistory`, `deleteHistoryBulk` in coc-client) over
 * ChatService.ListChats (repo_id + include_detail) and DeleteChat, keeping the
 * REST answers: history rows with ms timestamps, pinned entries with ISO
 * strings, bulk delete results per id. Lets the dashboard move onto the RPC
 * without changing its chat list shapes. Browser-safe.
 */
import { Code, ConnectError, type CallOptions, type Client } from '@connectrpc/connect';
import { timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import type { Chat, ChatListDetail, ChatService } from './gen/coc/v1/chat_pb';

/** Finished statuses the repo history list shows (running chats come from the queue). */
export const REPO_HISTORY_STATUSES = ['completed', 'failed', 'cancelled'] as const;

export interface RepoChatBotControl {
    state: 'active';
    source: 'teams' | 'whatsapp';
    controllerLabel: string;
    externalThreadUrl?: string;
}

export interface RepoChatHistoryItem {
    id: string;
    type: string;
    status: string;
    title: string;
    promptPreview?: string;
    customTitle?: string;
    lastMessagePreview?: string;
    startTime: number;
    endTime?: number;
    error?: string;
    mode?: string;
    model?: string;
    workspaceId: string;
    planFilePath?: string;
    workItemId?: string;
    turnCount: number;
    lastActivityAt?: number;
    parentProcessId?: string;
    seenAt?: string;
    pinnedAt?: string;
    archived?: boolean;
    ralph?: { sessionId: string; phase?: 'grilling' | 'executing' | 'awaiting-input' | 'complete'; currentIteration?: number; originalGoal?: string };
    taskGroup?: { groupId: string; groupType: string; role: string; itemKey?: string; workspaceId: string };
    botControl?: RepoChatBotControl;
}

export interface RepoChatHistoryPage {
    history: RepoChatHistoryItem[];
    hasMore: boolean;
    offset: number;
    limit: number;
}

export interface RepoPinnedChatEntry {
    id: string;
    workspaceId?: string;
    type: string;
    status: string;
    title?: string;
    customTitle?: string;
    promptPreview?: string;
    lastMessagePreview?: string;
    parentProcessId?: string;
    pinnedAt?: string;
    archived?: boolean;
    mode?: string;
    executionMode?: string | null;
    workItemId?: string;
    sessionCategory?: string;
    botControl?: RepoChatBotControl;
}

export interface RepoChatHistoryQuery {
    limit?: number;
    offset?: number;
    /** Only unread rows (seen stamp differs from completion). */
    unseen?: boolean;
}

const ms = (t: Timestamp | undefined) => (t ? timestampDate(t).getTime() : undefined);
const iso = (t: Timestamp | undefined) => (t ? timestampDate(t).toISOString() : undefined);
const opt = (s: string) => s || undefined;

function botControlOf(d: ChatListDetail | undefined): RepoChatBotControl | undefined {
    const b = d?.botControl;
    return b ? { state: b.state as 'active', source: b.source as RepoChatBotControl['source'], controllerLabel: b.controllerLabel, ...(b.externalThreadUrl ? { externalThreadUrl: b.externalThreadUrl } : {}) } : undefined;
}

function strip<T extends object>(o: T): T {
    for (const k of Object.keys(o) as (keyof T)[]) {if (o[k] === undefined) {delete o[k];}}
    return o;
}

/** A ListChats row with detail as the old history item. */
export function historyItemOf(chat: Chat, workspaceId: string): RepoChatHistoryItem {
    const d = chat.detail;
    return strip<RepoChatHistoryItem>({
        id: chat.id,
        type: d?.type ?? 'chat',
        status: d?.status ?? '',
        title: chat.title,
        promptPreview: opt(d?.promptPreview ?? ''),
        customTitle: opt(d?.customTitle ?? ''),
        lastMessagePreview: opt(d?.lastMessagePreview ?? ''),
        startTime: ms(chat.createdAt) ?? 0,
        endTime: ms(d?.endedAt),
        error: opt(d?.error ?? ''),
        mode: opt(d?.mode ?? ''),
        model: opt(chat.model?.model ?? ''),
        workspaceId,
        planFilePath: opt(d?.planFilePath ?? ''),
        workItemId: opt(d?.workItemId ?? ''),
        turnCount: d?.turnCount ?? 0,
        lastActivityAt: ms(chat.updatedAt),
        parentProcessId: opt(d?.parentProcessId ?? ''),
        seenAt: iso(d?.seenAt),
        pinnedAt: iso(d?.pinnedAt),
        archived: chat.archived || undefined,
        ralph: d?.ralph ? strip({
            sessionId: d.ralph.sessionId,
            phase: opt(d.ralph.phase) as NonNullable<RepoChatHistoryItem['ralph']>['phase'],
            currentIteration: d.ralph.currentIteration || undefined,
            originalGoal: opt(d.ralph.originalGoal),
        }) : undefined,
        taskGroup: d?.taskGroup ? strip({ groupId: d.taskGroup.groupId, groupType: d.taskGroup.groupType, role: d.taskGroup.role, itemKey: opt(d.taskGroup.itemKey), workspaceId: d.taskGroup.workspaceId }) : undefined,
        botControl: botControlOf(d),
    });
}

/** A pinned ListChats row with detail as the old pinned entry. */
export function pinnedEntryOf(chat: Chat, workspaceId: string): RepoPinnedChatEntry {
    const d = chat.detail;
    return strip<RepoPinnedChatEntry>({
        id: chat.id,
        workspaceId,
        type: d?.type ?? 'chat',
        status: d?.status ?? '',
        title: chat.title,
        customTitle: opt(d?.customTitle ?? ''),
        promptPreview: opt(d?.promptPreview ?? ''),
        lastMessagePreview: opt(d?.lastMessagePreview ?? ''),
        parentProcessId: opt(d?.parentProcessId ?? ''),
        pinnedAt: iso(d?.pinnedAt),
        archived: chat.archived || undefined,
        mode: opt(d?.mode ?? ''),
        ...(d?.type === 'chat' ? { executionMode: d.executionMode || null } : {}),
        workItemId: opt(d?.workItemId ?? ''),
        sessionCategory: opt(d?.sessionCategory ?? ''),
        botControl: botControlOf(d),
    });
}

export function createRepoChatListFacade(rpc: Client<typeof ChatService>) {
    return {
        async history(workspaceId: string, query: RepoChatHistoryQuery = {}, options?: Pick<CallOptions, 'signal'>): Promise<RepoChatHistoryPage> {
            const limit = Math.min(query.limit ?? 100, 200);
            const offset = query.offset ?? 0;
            const res = await rpc.listChats({
                repoId: workspaceId, includeDetail: true, includeArchived: true, includeDone: true,
                statusIn: [...REPO_HISTORY_STATUSES], unseenOnly: query.unseen === true,
                pageSize: limit, pageToken: offset > 0 ? String(offset) : '',
            }, options);
            return { history: res.chats.map(c => historyItemOf(c, workspaceId)), hasMore: !!res.nextPageToken, offset, limit };
        },

        async pinned(workspaceId: string): Promise<{ entries: RepoPinnedChatEntry[] }> {
            const res = await rpc.listChats({ repoId: workspaceId, pinnedOnly: true, includeDetail: true, includeArchived: true, includeDone: true });
            return { entries: res.chats.map(c => pinnedEntryOf(c, workspaceId)) };
        },

        async deleteHistory(_workspaceId: string, processId: string): Promise<void> {
            await rpc.deleteChat({ id: processId });
        },

        async deleteHistoryBulk(_workspaceId: string, processIds: string[]): Promise<{ results: Array<{ processId: string; status: 'deleted' | 'notFound' | 'conflict' }> }> {
            const results: Array<{ processId: string; status: 'deleted' | 'notFound' | 'conflict' }> = [];
            for (const processId of processIds) {
                try {
                    await rpc.deleteChat({ id: processId });
                    results.push({ processId, status: 'deleted' });
                } catch (error) {
                    const code = ConnectError.from(error).code;
                    if (code === Code.NotFound) {results.push({ processId, status: 'notFound' });}
                    else if (code === Code.FailedPrecondition) {results.push({ processId, status: 'conflict' });}
                    else {throw error;}
                }
            }
            return { results };
        },
    };
}

export type ChatListFacade = ReturnType<typeof createRepoChatListFacade>;
