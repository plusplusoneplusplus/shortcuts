/**
 * How a workspace's chat list is arranged (`rust/core/src/store/chat_layout.rs`):
 * chat folders, the groups of chats that are pinned or filed, and the pin
 * order. Every call is synchronous on the writer connection, so it joins an
 * enclosing `db.transaction`.
 */

import { randomUUID } from 'node:crypto';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { observed } from './observe';
import { type NativeDatabase, nativeDatabaseHandle, withSqliteError } from './sqlite';

/** The exact addon slice this capability requires. */
export type NativeChatLayoutAddon = Pick<typeof Bindings, 'NativeChatLayout'>;

/** Required capability; a missing or stale addon is a hard error. */
export function loadNativeChatLayout(): NativeChatLayoutAddon {
    const addon = loadNativeAddon() as NativeChatLayoutAddon | null;
    if (typeof addon?.NativeChatLayout === 'function') return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the chat layout capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** A refused change: 400 bad input, 404 unknown folder. */
export class ChatLayoutError extends Error {
    constructor(readonly status: 400 | 404, message: string) {
        super(message);
        this.name = 'ChatLayoutError';
    }
}

const STATUS: Record<string, 400 | 404 | undefined> = { InvalidArg: 400, ObjectExpected: 404 };

function call<T>(operation: () => T): T {
    try {
        return withSqliteError(operation);
    } catch (error) {
        const status = STATUS[(error as { code?: string }).code ?? ''];
        throw status ? new ChatLayoutError(status, (error as Error).message) : error;
    }
}

export type ChatFolder = Bindings.ChatFolder;
export type ChatGroupState = Bindings.ChatGroupState;
export type PinOrderItem = Bindings.PinOrderItem;

export class ChatLayout {
    private readonly native: Bindings.NativeChatLayout;

    constructor(database: NativeDatabase) {
        const handle = nativeDatabaseHandle(database);
        this.native = observed(call(() => new (loadNativeChatLayout().NativeChatLayout)(handle)), 'chatLayout');
    }

    /** The folders in the user's order; the newest first among equals. */
    folders(workspaceId: string): ChatFolder[] {
        return call(() => this.native.folders(workspaceId));
    }

    /** Add a folder above the others. */
    createFolder(workspaceId: string, input: { name: string; color?: string }): ChatFolder {
        return call(() => this.native.createFolder(workspaceId, `folder-${randomUUID()}`, input.name, input.color, new Date().toISOString()));
    }

    /** Change the fields that are given. */
    updateFolder(workspaceId: string, folderId: string, input: { name?: string; color?: string; sortIndex?: number }): ChatFolder {
        return call(() => this.native.updateFolder(workspaceId, folderId, input.name, input.color, input.sortIndex, new Date().toISOString()));
    }

    /** Delete a folder; returns the chats and groups it held, now in no folder. */
    deleteFolder(workspaceId: string, folderId: string): Bindings.UnfiledChats {
        return call(() => this.native.deleteFolder(workspaceId, folderId));
    }

    /** The pinned groups, the last pinned first, then the ones that are only filed. */
    groups(workspaceId: string): ChatGroupState[] {
        return call(() => this.native.groups(workspaceId));
    }

    pinGroup(workspaceId: string, type: string, groupId: string, pinned: boolean): ChatGroupState {
        return call(() => this.native.pinGroup(workspaceId, type, groupId, pinned, Date.now()));
    }

    /** File a group in a folder; null takes it out. */
    fileGroup(workspaceId: string, type: string, groupId: string, folderId: string | null): ChatGroupState {
        return call(() => this.native.fileGroup(workspaceId, type, groupId, folderId, Date.now()));
    }

    /** Restamp what is already pinned so the pinned section follows `items` (at most 500). */
    setPinOrder(workspaceId: string, items: PinOrderItem[]): Bindings.PinOrderResult {
        return call(() => this.native.setPinOrder(workspaceId, items, Date.now()));
    }

    /** File a chat in a folder of its workspace, out of the one it was in; null only takes it out. */
    fileChat(workspaceId: string, processId: string, folderId: string | null): void {
        call(() => this.native.fileChat(workspaceId, processId, folderId, new Date().toISOString()));
    }

    /** The folder a chat is filed in. */
    folderOf(workspaceId: string, processId: string): string | undefined {
        return call(() => this.native.folderOf(workspaceId, processId)) ?? undefined;
    }
}
