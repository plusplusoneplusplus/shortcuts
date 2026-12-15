/**
 * Chat groups (Ralph loops, dreams, ... that tie chats together) and the
 * composer's recent first prompts, over ChatService, aimed at the same server
 * (and through the same fetch) as the `CocClient` the caller holds. Answers
 * keep the old REST shapes (`TaskGroupSummary`, `{ items }`).
 */

import { timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import { ChatService, type ChatGroup } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import type { TaskGroupStatus, TaskGroupSummary } from '@plusplusoneplusplus/coc-shared/coc';
import { targetOf } from './notesGit';
import { createRpcClient } from './rpc';

const iso = (t: Timestamp | undefined) => (t ? timestampDate(t).toISOString() : '');

/** A ChatService group in the old task-group summary shape. */
export function taskGroupSummaryOf(g: ChatGroup): TaskGroupSummary {
    return {
        groupId: g.id,
        workspaceId: g.projectId,
        type: g.type,
        ...(g.title ? { title: g.title } : {}),
        status: g.status as TaskGroupStatus,
        ...(g.hidden ? { hidden: true } : {}),
        ...(g.originChatId ? { originProcessId: g.originChatId } : {}),
        createdAt: iso(g.createdAt),
        updatedAt: iso(g.updatedAt),
        ...(g.completedAt ? { completedAt: iso(g.completedAt) } : {}),
        childCount: g.memberCount,
        children: g.members.map(m => ({
            role: m.role,
            ...(m.taskId ? { taskId: m.taskId } : {}),
            ...(m.chatId ? { processId: m.chatId } : {}),
            ...(m.itemKey ? { itemKey: m.itemKey } : {}),
            ...(m.memberIndex !== undefined ? { memberIndex: m.memberIndex } : {}),
            linkedAt: iso(m.linkedAt),
        })),
        ...(g.extra ? { extra: g.extra as Record<string, unknown> } : {}),
    };
}

export function chatGroupsApi(client: CocClient) {
    const chats = createRpcClient(ChatService, targetOf(client));
    return {
        /** The project's visible chat groups. */
        list: async (workspaceId: string): Promise<TaskGroupSummary[]> =>
            (await chats.listChatGroups({ projectId: workspaceId })).groups.map(taskGroupSummaryOf),
    };
}

export function promptHistoryApi(client: CocClient) {
    const chats = createRpcClient(ChatService, targetOf(client));
    return {
        /** Recent unique first prompts in a workspace, newest first. */
        list: async (input: { workspaceId: string; limit?: number }): Promise<{ items: string[] }> =>
            ({ items: (await chats.listRecentPrompts({ projectId: input.workspaceId, limit: input.limit ?? 0 })).prompts }),
    };
}
