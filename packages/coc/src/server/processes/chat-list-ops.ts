/**
 * Chat list layout of one workspace (a repo, or a project's `group-…`
 * workspace): chat folders, pinned and filed chat groups, pin order and
 * read (seen) state. ProjectService's chat-list RPCs call these; they used to
 * be the `/api/workspaces/:id/{chat-folders,group-folders,group-pins,
 * pin-order,seen-state}` REST routes.
 */

import { randomUUID } from 'crypto';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { CHAT_FOLDER_GROUP_TYPE, type TaskGroupRecord } from '@plusplusoneplusplus/coc-native';
import {
    DEFAULT_CHAT_FOLDER_COLOR,
    listChatFolders,
    normalizeChatFolderColor,
    normalizeChatFolderName,
    toChatFolder,
    type ChatFolder,
    type ChatFolderColor,
    type ChatFolderGroupStore,
} from './chat-folders';
import { GroupFolderStore, normalizeGroupFolderId, normalizeGroupFolderType } from './group-folder-store';
import { GroupPinStore, normalizeGroupId, normalizeGroupPinType, type GroupPin, type GroupPinType } from './group-pin-store';

export const MAX_PIN_ORDER_ENTRIES = 500;

/** A refused change: 400 bad input, 404 unknown workspace/folder. */
export class ChatListError extends Error {
    constructor(readonly status: 400 | 404, message: string) {
        super(message);
        this.name = 'ChatListError';
    }
}

/** The seen-state and pin-order slice of the process store. */
export interface ChatListStore extends Pick<ProcessStore, 'getWorkspaces' | 'getDatabase'> {
    getSeenMap(workspaceId: string): Record<string, string>;
    markManySeen(entries: Array<{ processId: string; seenAt: string }>): void;
    markUnseen(processId: string): void;
    getUnseenCount(workspaceId: string): number;
    setPinOrder(workspaceId: string, entries: Array<{ id: string; pinnedAt: string }>): string[];
}

/** A chat group as the chat list shows it: pinned, filed, or both. */
export interface ChatGroupState {
    type: string;
    groupId: string;
    pinnedAt?: string;
    folderId?: string;
}

export type PinOrderEntry =
    | { kind: 'chat'; id: string }
    | { kind: 'group'; type: string; groupId: string };

export interface ChatListOps {
    listFolders(workspaceId: string): Promise<ChatFolder[]>;
    createFolder(workspaceId: string, input: { name: unknown; color?: unknown }): Promise<ChatFolder>;
    updateFolder(workspaceId: string, folderId: string, input: { name?: unknown; color?: unknown; sortIndex?: unknown }): Promise<ChatFolder>;
    /** Deletes the folder; returns the chats and `"<type>:<groupId>"` group keys it held. */
    deleteFolder(workspaceId: string, folderId: string): Promise<{ unfiled: string[]; unfiledGroups: string[] }>;
    listGroups(workspaceId: string): Promise<ChatGroupState[]>;
    setGroupPinned(workspaceId: string, type: string, groupId: string, pinned: boolean): Promise<ChatGroupState>;
    setGroupFolder(workspaceId: string, type: string, groupId: string, folderId: string | null): Promise<ChatGroupState>;
    /** Restamps pins so the Pinned section follows `entries`; returns restamped chats and every pinned group. */
    setPinOrder(workspaceId: string, entries: PinOrderEntry[]): Promise<{ chats: Array<{ id: string; pinnedAt: string }>; groups: GroupPin[] }>;
    seenMap(workspaceId: string): Record<string, string>;
    markSeen(entries: Array<{ processId: string; seenAt: string }>): void;
    markUnseen(processId: string): void;
    unseenCount(workspaceId: string): number;
}

export interface ChatListDeps {
    store: ChatListStore;
    folders: ChatFolderGroupStore;
    groupFolders?: GroupFolderStore;
    groupPins?: GroupPinStore;
}

export function createChatListOps({ store, folders, groupFolders, groupPins }: ChatListDeps): ChatListOps {
    const filed = groupFolders ?? new GroupFolderStore(store.getDatabase());
    const pins = groupPins ?? new GroupPinStore(store.getDatabase());

    async function workspace(id: string): Promise<string> {
        if (!id) {throw new ChatListError(400, 'a workspace id is required');}
        if (!(await store.getWorkspaces()).some(w => w.id === id)) {throw new ChatListError(404, `workspace ${id} not found`);}
        return id;
    }

    function folderOf(ws: string, folderId: string): TaskGroupRecord {
        const scoped = folders.getGroup(ws, folderId);
        if (scoped && scoped.type === CHAT_FOLDER_GROUP_TYPE) {return scoped;}
        if (folders.findGroupAnywhere(folderId, { type: CHAT_FOLDER_GROUP_TYPE })) {
            throw new ChatListError(400, 'the folder belongs to a different workspace');
        }
        throw new ChatListError(404, `folder ${folderId} not found`);
    }

    function color(raw: unknown): ChatFolderColor {
        const parsed = normalizeChatFolderColor(raw);
        if (!parsed.ok) {throw new ChatListError(400, parsed.error);}
        return parsed.value;
    }

    function name(raw: unknown): string {
        const parsed = normalizeChatFolderName(raw);
        if (!parsed.ok) {throw new ChatListError(400, parsed.error);}
        return parsed.value;
    }

    function groupsOf(ws: string): ChatGroupState[] {
        const byKey = new Map<string, ChatGroupState>();
        const entry = (type: string, groupId: string) => {
            const key = `${type}:${groupId}`;
            return byKey.get(key) ?? (byKey.set(key, { type, groupId }), byKey.get(key)!);
        };
        for (const pin of pins.listPins(ws)) {entry(pin.type, pin.groupId).pinnedAt = pin.pinnedAt;}
        for (const a of filed.listAssignments(ws)) {entry(a.type, a.groupId).folderId = a.folderId;}
        return [...byKey.values()];
    }

    function groupState(ws: string, type: string, groupId: string): ChatGroupState {
        return groupsOf(ws).find(g => g.type === type && g.groupId === groupId) ?? { type, groupId };
    }

    function pinType(raw: unknown): GroupPinType {
        const type = normalizeGroupPinType(raw);
        if (!type) {throw new ChatListError(400, 'invalid group pin type');}
        return type;
    }

    function groupIdOf(raw: unknown): string {
        const id = normalizeGroupId(raw);
        if (!id) {throw new ChatListError(400, 'invalid group id');}
        return id;
    }

    return {
        async listFolders(workspaceId) {
            return listChatFolders(folders, await workspace(workspaceId));
        },

        async createFolder(workspaceId, input) {
            const ws = await workspace(workspaceId);
            const folderName = name(input.name);
            const folderColor = input.color === undefined || input.color === '' ? DEFAULT_CHAT_FOLDER_COLOR : color(input.color);
            // New folders land at the top; everything else shifts down one slot.
            const now = new Date().toISOString();
            for (const existing of listChatFolders(folders, ws)) {
                folders.updateGroup(ws, existing.id, { extra: { sortIndex: existing.sortIndex + 1 }, updatedAt: now });
            }
            const groupId = `folder-${randomUUID()}`;
            folders.upsertGroup({
                groupId,
                workspaceId: ws,
                type: CHAT_FOLDER_GROUP_TYPE,
                title: folderName,
                // Folders have no run lifecycle; `status` is inert for this
                // group type and never leaves the server.
                status: 'draft',
                hidden: false,
                parentGroupId: undefined,
                createdAt: now,
                updatedAt: now,
                extra: { color: folderColor, sortIndex: 0 },
            });
            const created = folders.getGroup(ws, groupId);
            if (!created) {throw new Error('failed to create folder');}
            return toChatFolder(created);
        },

        async updateFolder(workspaceId, folderId, input) {
            const ws = await workspace(workspaceId);
            const existing = folders.getGroup(ws, folderId);
            if (!existing || existing.type !== CHAT_FOLDER_GROUP_TYPE) {throw new ChatListError(404, `folder ${folderId} not found`);}
            const updates: Partial<Pick<TaskGroupRecord, 'title' | 'extra'>> = {};
            const extra: Record<string, unknown> = {};
            if (input.name !== undefined) {updates.title = name(input.name);}
            if (input.color !== undefined) {extra.color = color(input.color);}
            if (input.sortIndex !== undefined) {
                if (typeof input.sortIndex !== 'number' || !Number.isFinite(input.sortIndex)) {
                    throw new ChatListError(400, 'sortIndex must be a finite number');
                }
                extra.sortIndex = input.sortIndex;
            }
            if (Object.keys(extra).length > 0) {updates.extra = extra;}
            const updated = folders.updateGroup(ws, folderId, { ...updates, updatedAt: new Date().toISOString() });
            if (!updated) {throw new ChatListError(404, `folder ${folderId} not found`);}
            return toChatFolder(updated);
        },

        async deleteFolder(workspaceId, folderId) {
            const ws = await workspace(workspaceId);
            const existing = folders.getGroup(ws, folderId);
            if (!existing || existing.type !== CHAT_FOLDER_GROUP_TYPE) {throw new ChatListError(404, `folder ${folderId} not found`);}
            // Read members before the delete; removeGroup cascades them away.
            const unfiled = existing.children
                .map(child => child.processId)
                .filter((id): id is string => typeof id === 'string');
            // Filed groups live in a sidecar the cascade cannot reach.
            const unfiledGroups = filed.clearFolderEverywhere(ws, folderId);
            folders.removeGroup(ws, folderId);
            return { unfiled, unfiledGroups };
        },

        async listGroups(workspaceId) {
            return groupsOf(await workspace(workspaceId));
        },

        async setGroupPinned(workspaceId, rawType, rawGroupId, pinned) {
            const ws = await workspace(workspaceId);
            const type = pinType(rawType);
            const groupId = groupIdOf(rawGroupId);
            if (pinned) {pins.setPin(ws, type, groupId, new Date().toISOString());} else {pins.clearPin(ws, type, groupId);}
            return groupState(ws, type, groupId);
        },

        async setGroupFolder(workspaceId, rawType, rawGroupId, folderId) {
            const ws = await workspace(workspaceId);
            const type = normalizeGroupFolderType(rawType);
            if (!type) {throw new ChatListError(400, 'invalid group type');}
            const groupId = normalizeGroupFolderId(rawGroupId);
            if (!groupId) {throw new ChatListError(400, 'invalid group id');}
            if (folderId === null) {
                filed.clearFolder(ws, type, groupId);
            } else {
                // Checked at write time: a concurrent folder delete refuses instead of stranding the group.
                folderOf(ws, folderId);
                filed.setFolder(ws, type, groupId, folderId, new Date().toISOString());
            }
            return groupState(ws, type, groupId);
        },

        async setPinOrder(workspaceId, entries) {
            const ws = await workspace(workspaceId);
            if (entries.length === 0) {throw new ChatListError(400, 'pin order must not be empty');}
            if (entries.length > MAX_PIN_ORDER_ENTRIES) {throw new ChatListError(400, `pin order must hold at most ${MAX_PIN_ORDER_ENTRIES} items`);}
            const seen = new Set<string>();
            const now = Date.now();
            const stamp = (i: number) => new Date(now - i).toISOString();
            const chatStamps: Array<{ id: string; pinnedAt: string }> = [];
            const groupStamps: Array<{ type: GroupPinType; groupId: string; pinnedAt: string }> = [];
            entries.forEach((entry, i) => {
                if (entry.kind === 'chat') {
                    if (typeof entry.id !== 'string' || !entry.id.trim()) {throw new ChatListError(400, 'invalid chat id');}
                    if (seen.has(`chat:${entry.id}`)) {throw new ChatListError(400, 'duplicate pin order item');}
                    seen.add(`chat:${entry.id}`);
                    chatStamps.push({ id: entry.id, pinnedAt: stamp(i) });
                } else {
                    const type = pinType(entry.type);
                    const groupId = groupIdOf(entry.groupId);
                    if (seen.has(`group:${type}:${groupId}`)) {throw new ChatListError(400, 'duplicate pin order item');}
                    seen.add(`group:${type}:${groupId}`);
                    groupStamps.push({ type, groupId, pinnedAt: stamp(i) });
                }
            });
            const updated = new Set(chatStamps.length > 0 ? store.setPinOrder(ws, chatStamps) : []);
            const groups = groupStamps.length > 0 ? pins.setPinOrder(ws, groupStamps) : pins.listPins(ws);
            return { chats: chatStamps.filter(c => updated.has(c.id)), groups };
        },

        seenMap: workspaceId => store.getSeenMap(workspaceId),
        markSeen: entries => store.markManySeen(entries),
        markUnseen: processId => store.markUnseen(processId),
        unseenCount: workspaceId => store.getUnseenCount(workspaceId),
    };
}

