/**
 * Chat list layout over ProjectService: chat folders, filed and pinned chat
 * groups, pin order and read (seen) state (plus ChatService.UpdateChat for
 * marking one chat unread), aimed at the same server (and through the same
 * fetch) as the clone-aware `CocClient` the caller holds.
 *
 * Answers keep the shapes the hooks and their caches hold: ISO times,
 * `"<type>:<groupId>"` keys.
 */

import { timestampDate, timestampFromDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import type { Client } from '@connectrpc/connect';
import { ChatService, ProjectService, type ChatFolder, type ChatGroupPlacement, type ChatList, type GetChatListResponse, type PinnedItem } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from './coc-client';
import { createRpcClient, rpcTargetOf } from './rpc';

export interface ChatFolderRecord {
    id: string;
    name: string;
    color: string;
    sortIndex: number;
    createdAt: string;
    updatedAt: string;
}

export interface GroupPinRecord { type: string; groupId: string; pinnedAt: string }
export interface GroupFolderRecord { type: string; groupId: string; folderId: string; updatedAt: string }

export type PinOrderEntryRecord =
    | { kind: 'chat'; id: string }
    | { kind: 'group'; type: string; groupId: string };

export interface SeenEntryRecord { processId: string; seenAt: string }

const iso = (t: Timestamp | undefined) => (t ? timestampDate(t).toISOString() : '');
const ts = (value: string) => timestampFromDate(new Date(value));
export const chatGroupKey = (type: string, groupId: string) => `${type}:${groupId}`;

function folderRecord(f: ChatFolder): ChatFolderRecord {
    return { id: f.id, name: f.name, color: f.color, sortIndex: f.sortIndex, createdAt: iso(f.createdAt), updatedAt: iso(f.updatedAt) };
}

const pinRecord = (g: ChatGroupPlacement): GroupPinRecord => ({ type: g.type, groupId: g.id, pinnedAt: iso(g.pinnedAt) });

function seenMap(list: ChatList | undefined): Record<string, string> {
    return Object.fromEntries(Object.entries(list?.readAt ?? {}).map(([id, at]) => [id, iso(at)]));
}

// One GetChatList carries folders, group placements and read state, so reads
// that start together on one scope share a single call.
const inFlight = new WeakMap<object, Map<string, Promise<GetChatListResponse>>>();

function readChatList(projects: Client<typeof ProjectService>, scopeId: string): Promise<GetChatListResponse> {
    const pending = inFlight.get(projects) ?? new Map<string, Promise<GetChatListResponse>>();
    inFlight.set(projects, pending);
    let call = pending.get(scopeId);
    if (!call) {
        call = projects.getChatList({ scopeId }).finally(() => pending.delete(scopeId));
        pending.set(scopeId, call);
    }
    return call;
}

function chatListCalls(projects: Client<typeof ProjectService>, chats?: Pick<Client<typeof ChatService>, 'updateChat'>) {
    return {
        async listChatFolders(scopeId: string): Promise<{ folders: ChatFolderRecord[] }> {
            return { folders: (await readChatList(projects, scopeId)).folders.map(folderRecord) };
        },
        async createChatFolder(scopeId: string, body: { name: string; color?: string }): Promise<{ folder: ChatFolderRecord }> {
            const res = await projects.createChatFolder({ scopeId, folder: { name: body.name, color: body.color ?? '' } });
            return { folder: folderRecord(res.folder!) };
        },
        async updateChatFolder(scopeId: string, folderId: string, body: { name?: string; color?: string; sortIndex?: number }): Promise<{ folder: ChatFolderRecord }> {
            const paths = [
                ...(body.name !== undefined ? ['name'] : []),
                ...(body.color !== undefined ? ['color'] : []),
                ...(body.sortIndex !== undefined ? ['sort_index'] : []),
            ];
            const res = await projects.updateChatFolder({
                scopeId,
                folder: { id: folderId, name: body.name ?? '', color: body.color ?? '', sortIndex: body.sortIndex ?? 0 },
                updateMask: { paths },
            });
            return { folder: folderRecord(res.folder!) };
        },
        async deleteChatFolder(scopeId: string, folderId: string): Promise<{ deleted: boolean; unfiled: string[]; unfiledGroups: string[] }> {
            const res = await projects.deleteChatFolder({ scopeId, id: folderId });
            return { deleted: true, unfiled: res.unfiledChatIds, unfiledGroups: res.unfiledGroups.map(g => chatGroupKey(g.type, g.id)) };
        },
        async listGroupFolders(scopeId: string): Promise<{ groups: Record<string, string>; assignments: GroupFolderRecord[] }> {
            const filed = (await readChatList(projects, scopeId)).groups.filter(g => g.folderId);
            return {
                groups: Object.fromEntries(filed.map(g => [chatGroupKey(g.type, g.id), g.folderId])),
                assignments: filed.map(g => ({ type: g.type, groupId: g.id, folderId: g.folderId, updatedAt: '' })),
            };
        },
        async setGroupFolder(scopeId: string, type: string, groupId: string, folderId: string | null): Promise<{ type: string; groupId: string; folderId: string | null }> {
            const res = await projects.updateChatGroupPlacement({ scopeId, group: { type, id: groupId, folderId: folderId ?? '' }, updateMask: { paths: ['folder_id'] } });
            return { type, groupId, folderId: res.group?.folderId || null };
        },
        async listGroupPins(scopeId: string): Promise<{ pins: GroupPinRecord[] }> {
            return { pins: (await readChatList(projects, scopeId)).groups.filter(g => g.pinnedAt).map(pinRecord) };
        },
        async pinGroup(scopeId: string, type: string, groupId: string, pinned: boolean): Promise<{ pin: GroupPinRecord | null }> {
            const res = await projects.updateChatGroupPlacement({
                scopeId,
                group: { type, id: groupId, ...(pinned ? { pinnedAt: timestampFromDate(new Date()) } : {}) },
                updateMask: { paths: ['pinned'] },
            });
            return { pin: res.group?.pinnedAt ? pinRecord(res.group) : null };
        },
        async setPinOrder(scopeId: string, entries: readonly PinOrderEntryRecord[]): Promise<{ chats: Array<{ id: string; pinnedAt: string }>; groups: GroupPinRecord[] }> {
            const pinOrder = entries.map(e => (e.kind === 'chat'
                ? { item: { case: 'chatId' as const, value: e.id } }
                : { item: { case: 'group' as const, value: { type: e.type, id: e.groupId } } }));
            const res = await projects.updateChatList({ scopeId, updateMask: { paths: ['pin_order'] }, pinOrder });
            const chats: Array<{ id: string; pinnedAt: string }> = [];
            const groups: GroupPinRecord[] = [];
            for (const p of res.pinned as PinnedItem[]) {
                if (p.item.case === 'chatId') {chats.push({ id: p.item.value, pinnedAt: iso(p.pinnedAt) });}
                else if (p.item.case === 'group') {groups.push({ type: p.item.value.type, groupId: p.item.value.id, pinnedAt: iso(p.pinnedAt) });}
            }
            return { chats, groups };
        },

        // Seen state: chat id -> ISO time the user last read it.
        async getMap(scopeId: string): Promise<Record<string, string>> {
            return seenMap((await readChatList(projects, scopeId)).chatList);
        },
        async updateMany(scopeId: string, entries: readonly SeenEntryRecord[], options?: { signal?: AbortSignal }): Promise<Record<string, string>> {
            const readAt = Object.fromEntries(entries.map(e => [e.processId, ts(e.seenAt)]));
            const res = await projects.updateChatList({ scopeId, updateMask: { paths: ['read_at'] }, readAt }, options?.signal ? { signal: options.signal } : undefined);
            return seenMap(res.chatList);
        },
        async markUnseen(_scopeId: string, processId: string): Promise<{ ok: boolean }> {
            if (!chats) {throw new Error('markUnseen needs a ChatService client');}
            await chats.updateChat({ chat: { id: processId, unread: true }, updateMask: { paths: ['unread'] } });
            return { ok: true };
        },
        async getUnseenCount(scopeId: string): Promise<{ unseenCount: number }> {
            const { repos } = await projects.listRepos({ ids: [scopeId], badges: true });
            return { unseenCount: repos[0]?.unreadCount ?? 0 };
        },
    };
}

export type ChatListApi = ReturnType<typeof chatListCalls>;

export function chatListApi(client: Pick<CocClient, 'options'>): ChatListApi {
    const target = rpcTargetOf(client);
    return chatListCalls(createRpcClient(ProjectService, target), createRpcClient(ChatService, target));
}
