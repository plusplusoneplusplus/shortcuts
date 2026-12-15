import { create } from '@bufbuild/protobuf';
import { timestampFromDate, timestampNow, type Timestamp } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import type { Chat } from '../gen/coc/v1/chat_pb';
import {
    BadgeCountSchema, ChatFolderSchema, ChatGroupPlacementSchema, ChatListSchema, PinnedItemSchema,
    type ChatFolder, type ChatGroupPlacement, type PinnedItem, type ProjectService,
} from '../gen/coc/v1/project_pb';

type ChatListMethods = Pick<ServiceImpl<typeof ProjectService>,
    'listChatFolders' | 'createChatFolder' | 'updateChatFolder' | 'deleteChatFolder' | 'listChatGroupPlacements' | 'updateChatGroupPlacement' | 'getChatList' | 'updateChatList' | 'getBadgeCounts'>;

const COLORS = ['purple', 'green', 'amber', 'blue', 'red', 'pink'];
const FOLDER_TYPES = ['ralph-session', 'spawned-tree'];
const MAX_PIN_ORDER = 500;
const MAX_BADGE_SCOPES = 500;

/**
 * Chat list layout over in-memory state, with the server's rules: folder
 * names 1-80 chars, preset colors, new folders on top, deleting a folder
 * unfiles its chats and groups. `chats()` is every chat the mock knows; a
 * scope is a repo id or a project id.
 */
export function createMockChatList(chats: () => Chat[]): ChatListMethods {
    const folders = new Map<string, ChatFolder[]>();
    const groups = new Map<string, ChatGroupPlacement[]>();
    const readAt = new Map<string, Timestamp>();
    let next = 1;

    const scope = (id: string) => {
        if (!id) {throw new ConnectError('scope_id is required', Code.InvalidArgument);}
        return id;
    };
    const inScope = (s: string) => chats().filter(c => c.repoId === s || c.projectId === s);
    const list = (s: string) => folders.get(s) ?? (folders.set(s, []), folders.get(s)!);
    const groupList = (s: string) => groups.get(s) ?? (groups.set(s, []), groups.get(s)!);
    const sorted = (s: string) => [...list(s)].sort((a, b) => a.sortIndex - b.sortIndex);
    const folder = (s: string, id: string) => {
        const f = list(s).find(x => x.id === id);
        if (!f) {throw new ConnectError(`folder ${id} not found`, Code.NotFound);}
        return f;
    };
    const name = (raw: string) => {
        const n = raw.trim();
        if (!n || n.length > 80) {throw new ConnectError('folder name must be 1 to 80 characters', Code.InvalidArgument);}
        return n;
    };
    const color = (raw: string) => {
        if (!COLORS.includes(raw)) {throw new ConnectError(`folder color must be one of: ${COLORS.join(', ')}`, Code.InvalidArgument);}
        return raw;
    };
    const chatList = (s: string, countOnly = false) => {
        const own = inScope(s);
        return create(ChatListSchema, {
            scopeId: s,
            readAt: countOnly ? {} : Object.fromEntries(own.filter(c => readAt.has(c.id)).map(c => [c.id, readAt.get(c.id)!])),
            unreadCount: own.filter(c => c.unread).length,
        });
    };

    return {
        listChatFolders: (req) => ({ folders: sorted(scope(req.scopeId)) }),
        createChatFolder: (req) => {
            const s = scope(req.scopeId);
            const now = timestampNow();
            for (const f of list(s)) {f.sortIndex += 1;}
            const created = create(ChatFolderSchema, {
                id: `folder-${next++}`, name: name(req.folder?.name ?? ''), color: req.folder?.color ? color(req.folder.color) : 'blue',
                sortIndex: 0, createdAt: now, updatedAt: now,
            });
            list(s).push(created);
            return { folder: created };
        },
        updateChatFolder: (req) => {
            const s = scope(req.scopeId);
            const f = folder(s, req.folder?.id ?? '');
            const paths = req.updateMask?.paths ?? [];
            const unknown = paths.filter(p => !['name', 'color', 'sort_index'].includes(p));
            if (paths.length === 0 || unknown.length > 0) {throw new ConnectError(`can't update ${unknown.join(', ') || 'nothing'}`, Code.InvalidArgument);}
            if (paths.includes('name')) {f.name = name(req.folder!.name);}
            if (paths.includes('color')) {f.color = color(req.folder!.color);}
            if (paths.includes('sort_index')) {f.sortIndex = req.folder!.sortIndex;}
            f.updatedAt = timestampNow();
            return { folder: f };
        },
        deleteChatFolder: (req) => {
            const s = scope(req.scopeId);
            folder(s, req.id);
            folders.set(s, list(s).filter(f => f.id !== req.id));
            const unfiledChatIds: string[] = [];
            for (const c of chats()) {
                if (c.folderId === req.id) {c.folderId = ''; unfiledChatIds.push(c.id);}
            }
            const unfiledGroups = groupList(s).filter(g => g.folderId === req.id);
            for (const g of unfiledGroups) {g.folderId = '';}
            groups.set(s, groupList(s).filter(g => g.folderId || g.pinnedAt));
            return { unfiledChatIds, unfiledGroups: unfiledGroups.map(g => create(ChatGroupPlacementSchema, { type: g.type, id: g.id })) };
        },
        listChatGroupPlacements: (req) => ({ groups: groupList(scope(req.scopeId)) }),
        updateChatGroupPlacement: (req) => {
            const s = scope(req.scopeId);
            const input = req.group;
            if (!input?.type || !input.id) {throw new ConnectError('group.type and group.id are required', Code.InvalidArgument);}
            const paths = req.updateMask?.paths ?? [];
            const unknown = paths.filter(p => !['pinned', 'folder_id'].includes(p));
            if (paths.length === 0 || unknown.length > 0) {throw new ConnectError(`can't update ${unknown.join(', ') || 'nothing'}`, Code.InvalidArgument);}
            let g = groupList(s).find(x => x.type === input.type && x.id === input.id);
            if (!g) {g = create(ChatGroupPlacementSchema, { type: input.type, id: input.id }); groupList(s).push(g);}
            if (paths.includes('pinned')) {g.pinnedAt = input.pinnedAt ? timestampNow() : undefined;}
            if (paths.includes('folder_id')) {
                if (input.folderId) {
                    if (!FOLDER_TYPES.includes(input.type)) {throw new ConnectError('invalid group type', Code.InvalidArgument);}
                    folder(s, input.folderId);
                }
                g.folderId = input.folderId;
            }
            const result = create(ChatGroupPlacementSchema, { ...g });
            groups.set(s, groupList(s).filter(x => x.folderId || x.pinnedAt));
            return { group: result };
        },
        getChatList: (req) => ({ chatList: chatList(scope(req.scopeId), req.unreadCountOnly) }),
        // The mock keeps no Ralph sessions, so ralph_awaiting_input is always 0.
        getBadgeCounts: (req) => {
            if (req.scopeIds.length > MAX_BADGE_SCOPES) {throw new ConnectError(`at most ${MAX_BADGE_SCOPES} scope_ids`, Code.InvalidArgument);}
            return {
                counts: Object.fromEntries(req.scopeIds.map(id => [id, create(BadgeCountSchema, {
                    unreadCount: inScope(id).filter(c => c.unread).length,
                    ralphAwaitingInput: 0,
                })])),
            };
        },
        updateChatList: (req) => {
            const s = scope(req.scopeId);
            const paths = req.updateMask?.paths ?? [];
            const unknown = paths.filter(p => !['pin_order', 'read_at'].includes(p));
            if (paths.length === 0 || unknown.length > 0) {throw new ConnectError(`can't update ${unknown.join(', ') || 'nothing'}`, Code.InvalidArgument);}
            const pinned: PinnedItem[] = [];
            if (paths.includes('pin_order')) {
                if (req.pinOrder.length === 0 || req.pinOrder.length > MAX_PIN_ORDER) {
                    throw new ConnectError(`pin_order must hold 1 to ${MAX_PIN_ORDER} items`, Code.InvalidArgument);
                }
                const now = Date.now();
                req.pinOrder.forEach((item, i) => {
                    const at = timestampFromDate(new Date(now - i));
                    if (item.item.case === 'chatId') {
                        const id = item.item.value;
                        if (inScope(s).some(c => c.id === id && c.pinned)) {pinned.push(create(PinnedItemSchema, { item: { case: 'chatId', value: id }, pinnedAt: at }));}
                    } else if (item.item.case === 'group') {
                        const ref = item.item.value;
                        const g = groupList(s).find(x => x.type === ref.type && x.id === ref.id && x.pinnedAt);
                        if (g) {g.pinnedAt = at;}
                    }
                });
                for (const g of groupList(s).filter(x => x.pinnedAt)) {
                    pinned.push(create(PinnedItemSchema, { item: { case: 'group', value: create(ChatGroupPlacementSchema, { type: g.type, id: g.id }) }, pinnedAt: g.pinnedAt }));
                }
            }
            if (paths.includes('read_at')) {
                for (const [id, at] of Object.entries(req.readAt)) {
                    readAt.set(id, at);
                    const c = chats().find(x => x.id === id);
                    if (c) {c.unread = false;}
                }
            }
            return { chatList: chatList(s), pinned };
        },
    };
}
