/**
 * ProjectService chat-list RPCs: folders, pinned and filed chat groups, pin
 * order and read state of one repo's or project's chat list, over
 * processes/chat-list-ops.ts. Spread into the ProjectService impl by
 * project-service.ts.
 */

import { create } from '@bufbuild/protobuf';
import { timestampDate, timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import {
    ChatFolderSchema, ChatGroupPlacementSchema, ChatListSchema, PinnedItemSchema,
    type ChatFolder, type ChatGroupPlacement, type PinnedItem, type ProjectService,
} from '@plusplusoneplusplus/coc-api';
import { ChatLayoutError, type ChatFolder as FolderRecord, type ChatGroupState, type PinOrderItem } from '@plusplusoneplusplus/coc-native';
import type { ChatListOps } from '../processes/chat-list-ops';
import { checkUpdateMask } from './paging';

type ChatListMethods = Pick<ServiceImpl<typeof ProjectService>,
    'createChatFolder' | 'updateChatFolder' | 'deleteChatFolder' | 'updateChatGroupPlacement' | 'getChatList' | 'updateChatList'>;

/** Most ids one ListRepos `badges` call may ask for. */
export const MAX_BADGE_SCOPES = 500;

/**
 * List badges (ListRepos `badges`) for repos or projects: unread chats and
 * Ralph sessions awaiting input. Without chat list ops both count 0.
 */
export async function readBadgeCounts(
    ops: ChatListOps | undefined,
    ralphAwaitingInput: ((scopeId: string) => Promise<number>) | undefined,
    ids: readonly string[],
): Promise<Map<string, { unreadCount: number; ralphAwaitingInput: number }>> {
    const ralph = await Promise.all(ids.map(id => ralphAwaitingInput ? ralphAwaitingInput(id).catch(() => 0) : 0));
    return new Map(ids.map((id, i) => [id, { unreadCount: ops?.unseenCount(id) ?? 0, ralphAwaitingInput: ralph[i] }]));
}

const ts = (iso: string | undefined) => (iso ? timestampFromDate(new Date(iso)) : undefined);

function toFolder(f: FolderRecord): ChatFolder {
    return create(ChatFolderSchema, { id: f.id, name: f.name, color: f.color, sortIndex: f.sortIndex, createdAt: ts(f.createdAt), updatedAt: ts(f.updatedAt) });
}

function toGroup(g: ChatGroupState): ChatGroupPlacement {
    return create(ChatGroupPlacementSchema, { type: g.type, id: g.groupId, pinnedAt: ts(g.pinnedAt), folderId: g.folderId ?? '' });
}

const CODES = { 400: Code.InvalidArgument, 404: Code.NotFound } as const;

async function guard<T>(run: () => Promise<T> | T): Promise<T> {
    try {
        return await run();
    } catch (error) {
        if (error instanceof ChatLayoutError) {throw new ConnectError(error.message, CODES[error.status]);}
        throw error;
    }
}

export function createChatListMethods(ops: ChatListOps | undefined): ChatListMethods {
    const need = (): ChatListOps => {
        if (!ops) {throw new ConnectError('this server has no chat list', Code.Unimplemented);}
        return ops;
    };
    const chatList = (scopeId: string) => {
        const o = need();
        const readAt = Object.fromEntries(Object.entries(o.seenMap(scopeId)).map(([id, at]) => [id, timestampFromDate(new Date(at))]));
        return create(ChatListSchema, { scopeId, readAt, unreadCount: o.unseenCount(scopeId) });
    };

    return {
        createChatFolder: req => guard(async () => ({
            folder: toFolder(await need().createFolder(req.scopeId, { name: req.folder?.name ?? '', color: req.folder?.color || undefined })),
        })),

        updateChatFolder: req => guard(async () => {
            const paths = checkUpdateMask(req.updateMask?.paths, ['name', 'color', 'sort_index']);
            const input = req.folder;
            if (!input?.id) {throw new ConnectError('folder.id is required', Code.InvalidArgument);}
            return {
                folder: toFolder(await need().updateFolder(req.scopeId, input.id, {
                    ...(paths.includes('name') ? { name: input.name } : {}),
                    ...(paths.includes('color') ? { color: input.color } : {}),
                    ...(paths.includes('sort_index') ? { sortIndex: input.sortIndex } : {}),
                })),
            };
        }),

        deleteChatFolder: req => guard(async () => {
            const { chats, groups } = await need().deleteFolder(req.scopeId, req.id);
            return {
                unfiledChatIds: chats,
                unfiledGroups: groups.map(g => create(ChatGroupPlacementSchema, { type: g.type, id: g.groupId })),
            };
        }),

        updateChatGroupPlacement: req => guard(async () => {
            const paths = checkUpdateMask(req.updateMask?.paths, ['pinned', 'folder_id']);
            const input = req.group;
            if (!input?.type || !input.id) {throw new ConnectError('group.type and group.id are required', Code.InvalidArgument);}
            let state: ChatGroupState | undefined;
            if (paths.includes('pinned')) {state = await need().setGroupPinned(req.scopeId, input.type, input.id, !!input.pinnedAt);}
            if (paths.includes('folder_id')) {state = await need().setGroupFolder(req.scopeId, input.type, input.id, input.folderId || null);}
            return { group: toGroup(state!) };
        }),

        getChatList: req => guard(async () => {
            const [folders, groups] = await Promise.all([need().listFolders(req.scopeId), need().listGroups(req.scopeId)]);
            return { chatList: chatList(req.scopeId), folders: folders.map(toFolder), groups: groups.map(toGroup) };
        }),

        updateChatList: req => guard(async () => {
            const paths = checkUpdateMask(req.updateMask?.paths, ['pin_order', 'read_at']);
            if (!req.scopeId) {throw new ConnectError('scope_id is required', Code.InvalidArgument);}
            const pinned: PinnedItem[] = [];
            if (paths.includes('pin_order')) {
                const items: PinOrderItem[] = req.pinOrder.map(p => {
                    if (p.item.case === 'chatId') {return { id: p.item.value };}
                    if (p.item.case === 'group') {return { type: p.item.value.type, id: p.item.value.id };}
                    throw new ConnectError('each pin_order item needs chat_id or group', Code.InvalidArgument);
                });
                const result = await need().setPinOrder(req.scopeId, items);
                for (const c of result.chats) {pinned.push(create(PinnedItemSchema, { item: { case: 'chatId', value: c.id }, pinnedAt: ts(c.pinnedAt) }));}
                for (const g of result.groups) {
                    pinned.push(create(PinnedItemSchema, { item: { case: 'group', value: create(ChatGroupPlacementSchema, { type: g.type, id: g.groupId }) }, pinnedAt: ts(g.pinnedAt) }));
                }
            }
            if (paths.includes('read_at')) {
                need().markSeen(Object.entries(req.readAt).map(([processId, at]) => ({ processId, seenAt: timestampDate(at).toISOString() })));
            }
            return { chatList: chatList(req.scopeId), pinned };
        }),
    };
}
