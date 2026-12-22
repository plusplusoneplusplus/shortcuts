/**
 * User-created chat folders — a manual organizing layer over the chat list.
 * Folders are stored as `task_groups` rows of type `chat-folder`; membership
 * is one `task_group_members` row per filed process, which is what
 * structurally enforces one folder per row.
 *
 * Shared by chat-list-ops.ts (ProjectService folder CRUD) and chat-updates.ts
 * (ChatService.UpdateChat folder_id). Generic task-group mutation is
 * deliberately not exposed: a client must not be able to mutate a live Ralph
 * session's group record.
 */

import type { ProcessStore } from '@plusplusoneplusplus/forge';
import {
    CHAT_FOLDER_GROUP_TYPE,
    type TaskGroupChildLink,
    type TaskGroupRecord,
    type TaskGroupSummaryRecord,
} from '@plusplusoneplusplus/coc-native';
import { type ChatFolderColor } from '@plusplusoneplusplus/coc-shared/coc';
import { DEFAULT_CHAT_FOLDER_COLOR, normalizeChatFolderColor, normalizeChatFolderName } from '@plusplusoneplusplus/coc-native';

// The name/color rules live in a dependency-free module because the SPA's
// inline create/rename row enforces exactly the same ones.
export { CHAT_FOLDER_COLORS, DEFAULT_CHAT_FOLDER_COLOR, MAX_CHAT_FOLDER_NAME_LENGTH, clampChatFolderNameInput, normalizeChatFolderColor, normalizeChatFolderName } from '@plusplusoneplusplus/coc-native';
export type { ChatFolderColor, ValidationResult } from '@plusplusoneplusplus/coc-shared/coc';

// ============================================================================
// Types & constants
// ============================================================================

/** Membership role recorded on `task_group_members` for a filed chat. */
export const CHAT_FOLDER_MEMBER_ROLE = 'member';

/** Wire shape of one folder. */
export interface ChatFolder {
    id: string;
    name: string;
    color: ChatFolderColor;
    sortIndex: number;
    createdAt: string;
    updatedAt: string;
}

/**
 * Narrow slice of `SqliteTaskGroupStore` this handler needs. Keeping it narrow
 * lets route tests drive the handler with a fake group store.
 */
export interface ChatFolderGroupStore {
    upsertGroup(record: TaskGroupRecord): TaskGroupRecord;
    updateGroup(
        workspaceId: string,
        groupId: string,
        updates: Partial<Pick<TaskGroupRecord, 'title' | 'extra'>> & { updatedAt: string },
    ): TaskGroupSummaryRecord | undefined;
    getGroup(workspaceId: string, groupId: string): TaskGroupSummaryRecord | undefined;
    listGroups(workspaceId: string, options?: { type?: string }): TaskGroupSummaryRecord[];
    linkChild(
        workspaceId: string,
        groupId: string,
        link: Omit<TaskGroupChildLink, 'linkedAt'> & { linkedAt?: string },
    ): void;
    unlinkChild(workspaceId: string, groupId: string, processId: string): number;
    findMembership(
        workspaceId: string,
        processId: string,
        options?: { type?: string },
    ): { groupId: string; link: TaskGroupChildLink } | undefined;
    findGroupAnywhere(groupId: string, options?: { type?: string }): TaskGroupRecord | undefined;
    removeGroup(workspaceId: string, groupId: string): boolean;
}

// ============================================================================
// Record <-> wire mapping
// ============================================================================

function readColor(extra: Record<string, unknown> | undefined): ChatFolderColor {
    const raw = extra?.color;
    const parsed = normalizeChatFolderColor(raw);
    return parsed.ok ? parsed.value : DEFAULT_CHAT_FOLDER_COLOR;
}

function readSortIndex(extra: Record<string, unknown> | undefined): number {
    const raw = extra?.sortIndex;
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
}

export function toChatFolder(record: TaskGroupRecord): ChatFolder {
    return {
        id: record.groupId,
        name: record.title ?? '',
        color: readColor(record.extra),
        sortIndex: readSortIndex(record.extra),
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
    };
}

/** Manual order: sortIndex ascending, ties broken by createdAt descending. */
export function sortChatFolders(folders: ChatFolder[]): ChatFolder[] {
    return [...folders].sort((a, b) => {
        if (a.sortIndex !== b.sortIndex) return a.sortIndex - b.sortIndex;
        return a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0;
    });
}

export function listChatFolders(groups: ChatFolderGroupStore, workspaceId: string): ChatFolder[] {
    const records = groups.listGroups(workspaceId, { type: CHAT_FOLDER_GROUP_TYPE });
    return sortChatFolders(records.map(toChatFolder));
}

// ============================================================================
// Membership helpers
// ============================================================================

/**
 * File `processId` into `folderId`, or unfile it when `folderId` is null.
 * One folder per row: any prior membership is removed first.
 */
export function applyFolder(
    groups: ChatFolderGroupStore,
    workspaceId: string,
    processId: string,
    folderId: string | null,
): void {
    const existing = groups.findMembership(workspaceId, processId, { type: CHAT_FOLDER_GROUP_TYPE });
    if (existing) {
        if (existing.groupId === folderId) return; // already there — no write
        groups.unlinkChild(workspaceId, existing.groupId, processId);
    }
    if (folderId === null) return;
    groups.linkChild(workspaceId, folderId, { role: CHAT_FOLDER_MEMBER_ROLE, processId });
}

/**
 * The workspace a process belongs to. The canonical home is the metadata
 * envelope; the top-level field is only populated on some in-memory shapes.
 */
export function processWorkspaceId(process: unknown): string {
    const record = process as { workspaceId?: string; metadata?: { workspaceId?: unknown } };
    const fromMetadata = record.metadata?.workspaceId;
    if (typeof fromMetadata === 'string' && fromMetadata.length > 0) return fromMetadata;
    return record.workspaceId ?? '';
}
