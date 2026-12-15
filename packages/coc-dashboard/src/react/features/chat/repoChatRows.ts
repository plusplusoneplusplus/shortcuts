/**
 * A repo's chat list rows straight from ChatService.ListChats (repo_id +
 * include_detail): finished chats page by page and pinned chats, turned into
 * the row shapes the chat list renders (ms timestamps for history rows, ISO
 * strings for pinned rows). Deletes go to `chatRpc(client).deleteChat`.
 */
import { ConnectError } from '@connectrpc/connect';
import { timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import type { Chat, ChatListDetail } from '@plusplusoneplusplus/coc-api';
import type { ProcessHistoryResponse, WorkspaceHistoryQuery, WorkspacePinnedResponse } from '@plusplusoneplusplus/coc-shared/coc';
import type { CocClient } from '../../api/coc-client';
import { chatRpc } from '../../api/chatRpc';

/** Finished statuses the repo history list shows (running chats come from the queue). */
export const REPO_HISTORY_STATUSES = ['completed', 'failed', 'cancelled'];

type HistoryRow = ProcessHistoryResponse['history'][number];
type PinnedRow = WorkspacePinnedResponse['entries'][number];

const ms = (t: Timestamp | undefined) => (t ? timestampDate(t).getTime() : undefined);
const iso = (t: Timestamp | undefined) => (t ? timestampDate(t).toISOString() : undefined);
const opt = (s: string | undefined) => s || undefined;

function strip<T extends object>(o: T): T {
    for (const k of Object.keys(o) as (keyof T)[]) {if (o[k] === undefined) {delete o[k];}}
    return o;
}

function botControlOf(d: ChatListDetail | undefined) {
    const b = d?.botControl;
    return b ? strip({ state: 'active' as const, source: b.source as 'teams' | 'whatsapp', controllerLabel: b.controllerLabel, externalThreadUrl: opt(b.externalThreadUrl) }) : undefined;
}

/** A ListChats row (with detail) as a history row. */
export function historyRowOf(chat: Chat, workspaceId: string): HistoryRow {
    const d = chat.detail;
    return strip({
        id: chat.id,
        type: d?.type || 'chat',
        status: d?.status ?? '',
        title: chat.title,
        promptPreview: opt(d?.promptPreview),
        customTitle: opt(d?.customTitle),
        lastMessagePreview: opt(d?.lastMessagePreview),
        startTime: ms(chat.createdAt) ?? 0,
        endTime: ms(d?.endedAt),
        error: opt(d?.error),
        mode: opt(d?.mode),
        model: opt(chat.model?.model),
        workspaceId,
        planFilePath: opt(d?.planFilePath),
        workItemId: opt(d?.workItemId),
        turnCount: d?.turnCount ?? 0,
        lastActivityAt: ms(chat.updatedAt),
        parentProcessId: opt(d?.parentProcessId),
        seenAt: iso(d?.seenAt),
        pinnedAt: iso(d?.pinnedAt),
        archived: chat.archived || undefined,
        ralph: d?.ralph ? strip({
            sessionId: d.ralph.sessionId,
            phase: opt(d.ralph.phase),
            currentIteration: d.ralph.currentIteration || undefined,
            originalGoal: opt(d.ralph.originalGoal),
        }) : undefined,
        taskGroup: d?.taskGroup ? strip({ groupId: d.taskGroup.groupId, groupType: d.taskGroup.groupType, role: d.taskGroup.role, itemKey: opt(d.taskGroup.itemKey), workspaceId: d.taskGroup.workspaceId }) : undefined,
        botControl: botControlOf(d),
    }) as unknown as HistoryRow;
}

/** A pinned ListChats row (with detail) as a pinned row. */
export function pinnedRowOf(chat: Chat, workspaceId: string): PinnedRow {
    const d = chat.detail;
    return strip({
        id: chat.id,
        workspaceId,
        type: d?.type || 'chat',
        status: d?.status ?? '',
        title: chat.title,
        customTitle: opt(d?.customTitle),
        promptPreview: opt(d?.promptPreview),
        lastMessagePreview: opt(d?.lastMessagePreview),
        parentProcessId: opt(d?.parentProcessId),
        pinnedAt: iso(d?.pinnedAt),
        archived: chat.archived || undefined,
        mode: opt(d?.mode),
        ...(d?.type === 'chat' ? { executionMode: d.executionMode || null } : {}),
        workItemId: opt(d?.workItemId),
        sessionCategory: opt(d?.sessionCategory),
        botControl: botControlOf(d),
    }) as unknown as PinnedRow;
}

async function call<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (error) {
        if (error instanceof ConnectError) {throw new Error(error.rawMessage || error.message);}
        throw error;
    }
}

/** One page of a repo's finished chats (newest first). */
export function listRepoChatHistory(client: CocClient, workspaceId: string, query: WorkspaceHistoryQuery = {}, signal?: AbortSignal): Promise<ProcessHistoryResponse> {
    const limit = Math.min(query.limit ?? 100, 200);
    const offset = query.offset ?? 0;
    return call(async () => {
        const res = await chatRpc(client).listChats({
            repoId: workspaceId, includeDetail: true, includeArchived: true, includeDone: true,
            statusIn: REPO_HISTORY_STATUSES, unseenOnly: query.unseen === true,
            pageSize: limit, pageToken: offset > 0 ? String(offset) : '',
        }, signal ? { signal } : undefined);
        return { history: res.chats.map(c => historyRowOf(c, workspaceId)), hasMore: !!res.nextPageToken, offset, limit } as unknown as ProcessHistoryResponse;
    });
}

/** A repo's pinned chats. */
export function listRepoPinnedChats(client: CocClient, workspaceId: string): Promise<WorkspacePinnedResponse> {
    return call(async () => {
        const res = await chatRpc(client).listChats({ repoId: workspaceId, pinnedOnly: true, includeDetail: true, includeArchived: true, includeDone: true });
        return { entries: res.chats.map(c => pinnedRowOf(c, workspaceId)) } as unknown as WorkspacePinnedResponse;
    });
}
