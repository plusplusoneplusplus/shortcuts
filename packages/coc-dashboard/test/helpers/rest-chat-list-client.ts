/**
 * The REST-era chat-list calls (chat folders, group folders, group pins, pin
 * order, seen state), kept for tests only. The server serves these over
 * ProjectService now, but hook and component tests still fake them as fetches
 * to the old `/api/workspaces/:ws/{chat-folders,...,seen-state}` routes; the
 * chat-list shim (test/shims/chat-list.ts) routes `chatListApi(client)` here
 * when the client a test hands in has no `processes`/`seenState` fake for the
 * call. The RPC wire itself is tested in test/react/api/chatList.test.ts.
 */

import { encodePathSegment, HttpTransport, type CocClient } from '@plusplusoneplusplus/coc-client';
import type { ChatListApi } from '../../src/react/api/chatList';

export function restChatListFor(client: Pick<CocClient, 'options'>): ChatListApi {
    const t = new HttpTransport(client.options);
    const ws = (id: string, suffix: string) => `/workspaces/${encodePathSegment(id)}/${suffix}`;
    const seg = encodePathSegment;
    const api = {
        listChatFolders: (w: string) => t.request(ws(w, 'chat-folders')),
        createChatFolder: (w: string, body: object) => t.request(ws(w, 'chat-folders'), { method: 'POST', body }),
        updateChatFolder: (w: string, id: string, body: object) => t.request(ws(w, `chat-folders/${seg(id)}`), { method: 'PATCH', body }),
        deleteChatFolder: (w: string, id: string) => t.request(ws(w, `chat-folders/${seg(id)}`), { method: 'DELETE' }),
        listGroupFolders: (w: string) => t.request(ws(w, 'group-folders')),
        setGroupFolder: (w: string, type: string, id: string, folderId: string | null) =>
            t.request(ws(w, `group-folders/${seg(type)}/${seg(id)}`), { method: 'PATCH', body: { folderId } }),
        listGroupPins: (w: string) => t.request(ws(w, 'group-pins')),
        pinGroup: (w: string, type: string, id: string, pinned: boolean) =>
            t.request(ws(w, `group-pins/${seg(type)}/${seg(id)}`), { method: 'PATCH', body: { pinned } }),
        setPinOrder: (w: string, entries: readonly object[]) => t.request(ws(w, 'pin-order'), { method: 'PUT', body: { entries: [...entries] } }),
        getMap: (w: string) => t.request(ws(w, 'seen-state')),
        updateMany: (w: string, entries: readonly object[], options?: { signal?: AbortSignal }) =>
            t.request(ws(w, 'seen-state'), { method: 'PATCH', body: { entries: entries.map(e => ({ ...e })) }, signal: options?.signal }),
        markUnseen: (w: string, processId: string) => t.request(ws(w, `seen-state/${seg(processId)}`), { method: 'DELETE' }),
        getUnseenCount: (w: string) => t.request(ws(w, 'seen-state/count')),
    };
    return api as unknown as ChatListApi;
}
