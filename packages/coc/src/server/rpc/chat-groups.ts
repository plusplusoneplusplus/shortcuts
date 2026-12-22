/**
 * ChatService.ListChatGroups and ListRecentPrompts: the run groups (Ralph
 * loops, dreams, ...) that tie a project's chats together, and the composer's
 * Up-arrow history of first prompts.
 */

import { create, type JsonObject } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { ChatGroupSchema, type ChatGroup } from '@plusplusoneplusplus/coc-api';
import type { ListTaskGroupsOptions, TaskGroupSummaryRecord } from '@plusplusoneplusplus/coc-native';

/** What ListChatGroups reads (TaskGroupService). */
export interface ChatGroupSource {
    listGroups(workspaceId: string, options?: ListTaskGroupsOptions): TaskGroupSummaryRecord[];
}

/** The optional recent-first-prompts store method (SqliteProcessStore). */
export interface RecentPromptsStore {
    getRecentUserPrompts?(workspaceId: string, opts?: { limit?: number }): string[];
}

const DEFAULT_PROMPT_LIMIT = 50;
const MAX_PROMPT_LIMIT = 200;

const ts = (value: string | undefined) => {
    const date = value ? new Date(value) : undefined;
    return date && Number.isFinite(date.getTime()) ? timestampFromDate(date) : undefined;
};

export function toChatGroup(g: TaskGroupSummaryRecord): ChatGroup {
    return create(ChatGroupSchema, {
        id: g.groupId, projectId: g.workspaceId, type: g.type, title: g.title ?? '', status: g.status,
        hidden: !!g.hidden, originChatId: g.originProcessId ?? '',
        createdAt: ts(g.createdAt), updatedAt: ts(g.updatedAt), completedAt: ts(g.completedAt),
        memberCount: g.childCount,
        members: g.children.map(c => ({
            role: c.role, chatId: c.processId ?? '', taskId: c.taskId ?? '', itemKey: c.itemKey ?? '',
            memberIndex: typeof c.memberIndex === 'number' ? c.memberIndex : undefined,
            linkedAt: ts(c.linkedAt),
        })),
        extra: g.extra && Object.keys(g.extra).length ? JSON.parse(JSON.stringify(g.extra)) as JsonObject : undefined,
    });
}

export function listChatGroups(source: ChatGroupSource | undefined, projectId: string, type: string, includeHidden: boolean): ChatGroup[] {
    if (!source) {return [];}
    return source.listGroups(projectId, { type: type.trim() || undefined, includeHidden }).map(toChatGroup);
}

/** Newest first, no repeats. Never fails: history is a convenience, so any error answers nothing. */
export function listRecentPrompts(store: RecentPromptsStore, projectId: string, limit: number): string[] {
    if (!projectId || typeof store.getRecentUserPrompts !== 'function') {return [];}
    const n = limit >= 1 ? Math.min(limit, MAX_PROMPT_LIMIT) : DEFAULT_PROMPT_LIMIT;
    try {
        const items = store.getRecentUserPrompts(projectId, { limit: n });
        return Array.isArray(items) ? items : [];
    } catch {
        return [];
    }
}
