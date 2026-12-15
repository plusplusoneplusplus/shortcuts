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
    BadgeCountSchema, ChatFolderSchema, ChatGroupPlacementSchema, ChatListSchema, PinnedItemSchema,
    type ChatFolder, type ChatGroupPlacement, type PinnedItem, type ProjectService,
} from '@plusplusoneplusplus/coc-api';
import type { ChatFolder as FolderRecord } from '../processes/chat-folders';
import { ChatListError, type ChatGroupState, type ChatListOps, type PinOrderEntry } from '../processes/chat-list-ops';
import { parseGroupFolderKey } from '../processes/group-folder-store';

type ChatListMethods = Pick<ServiceImpl<typeof ProjectService>,
    'listChatFolders' | 'createChatFolder' | 'updateChatFolder' | 'deleteChatFolder' | 'listChatGroupPlacements' | 'updateChatGroupPlacement' | 'getChatList' | 'updateChatList' | 'getBadgeCounts'>;

/** Most scopes one GetBadgeCounts call may ask for. */
export const MAX_BADGE_SCOPES = 500;

const ts = (iso: string | undefined) => (iso ? timestampFromDate(new Date(iso)) : undefined);

function toFolder(f: FolderRecord): ChatFolder {
    return create(ChatFolderSchema, { id: f.id, name: f.name, color: f.color, sortIndex: f.sortIndex, createdAt: ts(f.createdAt), updatedAt: ts(f.updatedAt) });
}

function toGroup(g: ChatGroupState): ChatGroupPlacement {
    return create(ChatGroupPlacementSchema, { type: g.type, id: g.groupId, pinnedAt: ts(g.pinnedAt), folderId: g.folderId ?? '' });
}

function checkMask(paths: readonly string[] | undefined, allowed: readonly string[]): string[] {
    const list = paths ?? [];
    const unknown = list.filter(p => !allowed.includes(p));
    if (list.length === 0 || unknown.length > 0) {throw new ConnectError(`can't update ${unknown.join(', ') || 'nothing'}`, Code.InvalidArgument);}
    return [...list];
}

const CODES = { 400: Code.InvalidArgument, 404: Code.NotFound } as const;

async function guard<T>(run: () => Promise<T> | T): Promise<T> {
    try {
        return await run();
    } catch (error) {
        if (error instanceof ChatListError) {throw new ConnectError(error.message, CODES[error.status]);}
        throw error;
    }
}

/**
 * `ralphAwaitingInput` counts a scope's Ralph sessions waiting for input
 * (GetBadgeCounts); without it they count 0.
 */
export function createChatListMethods(
    ops: ChatListOps | undefined,
    ralphAwaitingInput?: (scopeId: string) => Promise<number>,
): ChatListMethods {
    const need = (): ChatListOps => {
        if (!ops) {throw new ConnectError('this server has no chat list', Code.Unimplemented);}
        return ops;
    };
    const chatList = (scopeId: string, countOnly = false) => {
        const o = need();
        const readAt = countOnly ? {} : Object.fromEntries(Object.entries(o.seenMap(scopeId)).map(([id, at]) => [id, timestampFromDate(new Date(at))]));
        return create(ChatListSchema, { scopeId, readAt, unreadCount: o.unseenCount(scopeId) });
    };

    return {
        listChatFolders: req => guard(async () => ({ folders: (await need().listFolders(req.scopeId)).map(toFolder) })),

        createChatFolder: req => guard(async () => ({
            folder: toFolder(await need().createFolder(req.scopeId, { name: req.folder?.name ?? '', color: req.folder?.color || undefined })),
        })),

        updateChatFolder: req => guard(async () => {
            const paths = checkMask(req.updateMask?.paths, ['name', 'color', 'sort_index']);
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
            const { unfiled, unfiledGroups } = await need().deleteFolder(req.scopeId, req.id);
            return {
                unfiledChatIds: unfiled,
                unfiledGroups: unfiledGroups.flatMap(key => {
                    const parsed = parseGroupFolderKey(key);
                    return parsed ? [create(ChatGroupPlacementSchema, { type: parsed.type, id: parsed.groupId })] : [];
                }),
            };
        }),

        listChatGroupPlacements: req => guard(async () => ({ groups: (await need().listGroups(req.scopeId)).map(toGroup) })),

        updateChatGroupPlacement: req => guard(async () => {
            const paths = checkMask(req.updateMask?.paths, ['pinned', 'folder_id']);
            const input = req.group;
            if (!input?.type || !input.id) {throw new ConnectError('group.type and group.id are required', Code.InvalidArgument);}
            let state: ChatGroupState | undefined;
            if (paths.includes('pinned')) {state = await need().setGroupPinned(req.scopeId, input.type, input.id, !!input.pinnedAt);}
            if (paths.includes('folder_id')) {state = await need().setGroupFolder(req.scopeId, input.type, input.id, input.folderId || null);}
            return { group: toGroup(state!) };
        }),

        getChatList: req => guard(async () => ({ chatList: chatList(req.scopeId, req.unreadCountOnly) })),

        // One call for every repo's list badges: the dashboard asked for an
        // unread count and a Ralph count per repo, two requests each.
        getBadgeCounts: req => guard(async () => {
            if (req.scopeIds.length > MAX_BADGE_SCOPES) {throw new ConnectError(`at most ${MAX_BADGE_SCOPES} scope_ids`, Code.InvalidArgument);}
            const o = need();
            const ids = [...new Set(req.scopeIds.filter(Boolean))];
            const ralph = await Promise.all(ids.map(id => ralphAwaitingInput ? ralphAwaitingInput(id).catch(() => 0) : 0));
            return {
                counts: Object.fromEntries(ids.map((id, i) => [id, create(BadgeCountSchema, {
                    unreadCount: o.unseenCount(id),
                    ralphAwaitingInput: ralph[i],
                })])),
            };
        }),

        updateChatList: req => guard(async () => {
            const paths = checkMask(req.updateMask?.paths, ['pin_order', 'read_at']);
            if (!req.scopeId) {throw new ConnectError('scope_id is required', Code.InvalidArgument);}
            const pinned: PinnedItem[] = [];
            if (paths.includes('pin_order')) {
                const entries: PinOrderEntry[] = req.pinOrder.map(p => {
                    if (p.item.case === 'chatId') {return { kind: 'chat', id: p.item.value };}
                    if (p.item.case === 'group') {return { kind: 'group', type: p.item.value.type, groupId: p.item.value.id };}
                    throw new ConnectError('each pin_order item needs chat_id or group', Code.InvalidArgument);
                });
                const result = await need().setPinOrder(req.scopeId, entries);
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
