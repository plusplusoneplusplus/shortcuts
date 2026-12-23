/**
 * Chat list layout of one workspace (a repo, or a project's `group-…`
 * workspace): chat folders, pinned and filed chat groups, pin order and
 * read (seen) state, for ProjectService's chat-list RPCs. The rules and the
 * tables are coc-native's {@link ChatLayout}; this checks the workspace.
 */

import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { ChatLayoutError, type ChatFolder, type ChatGroupState, type ChatLayout, type PinOrderItem } from '@plusplusoneplusplus/coc-native';

/** The seen-state slice of the process store. */
export interface ChatListStore extends Pick<ProcessStore, 'getWorkspaces'> {
    getSeenMap(workspaceId: string): Record<string, string>;
    markManySeen(entries: Array<{ processId: string; seenAt: string }>): void;
    markUnseen(processId: string): void;
    getUnseenCount(workspaceId: string): number;
}

/** Each refuses with a {@link ChatLayoutError}. */
export interface ChatListOps {
    listFolders(workspaceId: string): Promise<ChatFolder[]>;
    createFolder(workspaceId: string, input: { name: string; color?: string }): Promise<ChatFolder>;
    updateFolder(workspaceId: string, folderId: string, input: { name?: string; color?: string; sortIndex?: number }): Promise<ChatFolder>;
    /** Deletes the folder; returns the chats and groups it held. */
    deleteFolder(workspaceId: string, folderId: string): Promise<ReturnType<ChatLayout['deleteFolder']>>;
    listGroups(workspaceId: string): Promise<ChatGroupState[]>;
    setGroupPinned(workspaceId: string, type: string, groupId: string, pinned: boolean): Promise<ChatGroupState>;
    setGroupFolder(workspaceId: string, type: string, groupId: string, folderId: string | null): Promise<ChatGroupState>;
    /** Restamps pins so the Pinned section follows `items`; returns restamped chats and every pinned group. */
    setPinOrder(workspaceId: string, items: PinOrderItem[]): Promise<ReturnType<ChatLayout['setPinOrder']>>;
    seenMap(workspaceId: string): Record<string, string>;
    markSeen(entries: Array<{ processId: string; seenAt: string }>): void;
    markUnseen(processId: string): void;
    unseenCount(workspaceId: string): number;
}

export function createChatListOps({ store, layout }: { store: ChatListStore; layout: ChatLayout }): ChatListOps {
    async function workspace(id: string): Promise<string> {
        if (!id) {throw new ChatLayoutError(400, 'a workspace id is required');}
        if (!(await store.getWorkspaces()).some(w => w.id === id)) {throw new ChatLayoutError(404, `workspace ${id} not found`);}
        return id;
    }

    return {
        listFolders: async ws => layout.folders(await workspace(ws)),
        createFolder: async (ws, input) => layout.createFolder(await workspace(ws), input),
        updateFolder: async (ws, folderId, input) => layout.updateFolder(await workspace(ws), folderId, input),
        deleteFolder: async (ws, folderId) => layout.deleteFolder(await workspace(ws), folderId),
        listGroups: async ws => layout.groups(await workspace(ws)),
        setGroupPinned: async (ws, type, groupId, pinned) => layout.pinGroup(await workspace(ws), type, groupId, pinned),
        setGroupFolder: async (ws, type, groupId, folderId) => layout.fileGroup(await workspace(ws), type, groupId, folderId),
        setPinOrder: async (ws, items) => layout.setPinOrder(await workspace(ws), items),

        seenMap: workspaceId => store.getSeenMap(workspaceId),
        markSeen: entries => store.markManySeen(entries),
        markUnseen: processId => store.markUnseen(processId),
        unseenCount: workspaceId => store.getUnseenCount(workspaceId),
    };
}
