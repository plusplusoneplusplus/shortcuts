/**
 * Chat.detail (ChatListDetail): the raw process data behind a dashboard chat
 * row, from a repo list row or a pinned entry.
 */

import { create } from '@bufbuild/protobuf';
import { timestampFromDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import {
    ChatBotControlSchema, ChatListDetailSchema, ChatRalphInfoSchema, ChatTaskGroupSchema,
    type ChatListDetail,
} from '@plusplusoneplusplus/coc-api';
import type { BotControlPresentation } from '@plusplusoneplusplus/coc-shared/coc';
import { plainChatFailure } from '@plusplusoneplusplus/coc-shared/coc';
import type { ProcessHistoryItem } from '../shared/process-history-item';
import type { PinnedChatEntry } from '../processes/repo-chat-history-ops';

function ts(value: string | number | undefined): Timestamp | undefined {
    if (value === undefined || value === '') {return undefined;}
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? timestampFromDate(date) : undefined;
}

function botControlOf(value: BotControlPresentation | undefined) {
    return value ? create(ChatBotControlSchema, {
        state: value.state, source: value.source, controllerLabel: value.controllerLabel, externalThreadUrl: value.externalThreadUrl ?? '',
    }) : undefined;
}

/** Detail for a repo list row (ListChats with repo_id). */
export function historyItemDetail(item: ProcessHistoryItem): ChatListDetail {
    return create(ChatListDetailSchema, {
        type: item.type,
        status: item.status,
        endedAt: ts(item.endTime),
        error: plainChatFailure(item.error) ?? '',
        turnCount: item.turnCount,
        workItemId: item.workItemId ?? '',
        planFilePath: item.planFilePath ?? '',
        pinnedAt: ts(item.pinnedAt),
        seenAt: ts(item.seenAt),
        ralph: item.ralph ? create(ChatRalphInfoSchema, {
            sessionId: item.ralph.sessionId, phase: item.ralph.phase ?? '', currentIteration: item.ralph.currentIteration ?? 0, originalGoal: item.ralph.originalGoal ?? '',
        }) : undefined,
        taskGroup: item.taskGroup ? create(ChatTaskGroupSchema, {
            groupId: item.taskGroup.groupId, groupType: item.taskGroup.groupType, role: item.taskGroup.role, itemKey: item.taskGroup.itemKey ?? '', workspaceId: item.taskGroup.workspaceId,
        }) : undefined,
        botControl: botControlOf(item.botControl),
        promptPreview: item.promptPreview ?? '',
        customTitle: item.customTitle ?? '',
        lastMessagePreview: item.lastMessagePreview ?? '',
        parentProcessId: item.parentProcessId ?? '',
        mode: item.mode ?? '',
    });
}

/** Detail for a pinned entry (ListChats with repo_id and pinned_only). */
export function pinnedEntryDetail(entry: PinnedChatEntry): ChatListDetail {
    return create(ChatListDetailSchema, {
        type: entry.type,
        status: entry.status,
        endedAt: ts(entry.endTime),
        error: plainChatFailure(entry.error) ?? '',
        workItemId: entry.workItemId ?? '',
        pinnedAt: ts(entry.pinnedAt),
        botControl: botControlOf(entry.botControl),
        promptPreview: entry.promptPreview ?? '',
        customTitle: entry.customTitle ?? '',
        lastMessagePreview: entry.lastMessagePreview ?? '',
        executionMode: entry.executionMode ?? '',
        sessionCategory: entry.sessionCategory ?? '',
        parentProcessId: entry.parentProcessId ?? '',
        mode: entry.mode ?? '',
    });
}
