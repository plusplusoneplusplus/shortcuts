/**
 * Chat live updates: on a server's `chats` change signal (EventService
 * `changes`, see serverChanges), each changed chat is re-read once (GetChat,
 * record view) and handed to every listener on that server as its summary,
 * the shape the chat index holds, or as removed when it is gone. One read per
 * chat and signal, however many views listen.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { ChatView } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from './coc-client';
import { chatRpc } from './chatRpc';
import { rpcTargetOf } from './rpc';
import { subscribeServerChanges } from './serverChanges';
import { summaryFromChat } from './chatRecords';

/** A chat that changed: its summary now, or `removed`. */
/** A chat's summary, as the chat index (AppContext `processes`) holds it. */
export type ChatSummary = { id: string; status: string; workspaceId?: string } & Record<string, any>;

export type ChatChange =
    | { id: string; process: ChatSummary; removed?: undefined }
    | { id: string; removed: true; process?: undefined };

type Listener = (change: ChatChange) => void;

interface Hub {
    listeners: Set<Listener>;
    stop: () => void;
}

const hubs = new Map<string, Hub>();

/** The chat's summary on `client`'s server, or null when it no longer exists. */
export async function readChatSummary(client: CocClient, id: string): Promise<ChatChange['process'] | null> {
    try {
        const { chat } = await chatRpc(client).getChat({ id, view: ChatView.RECORD });
        if (!chat) return null;
        // The index also falls back to the working directory to place a chat;
        // the composer shows the auto-compact setting.
        const workingDirectory = chat.detail?.workingDirectory || undefined;
        const autoCompact = (chat.metadata as { autoCompact?: unknown } | undefined)?.autoCompact;
        return {
            ...summaryFromChat(chat),
            ...(workingDirectory ? { workingDirectory } : {}),
            ...(autoCompact ? { autoCompact } : {}),
        } as ChatChange['process'];
    } catch (error) {
        if (ConnectError.from(error).code === Code.NotFound) return null;
        throw error;
    }
}

function open(client: CocClient, hub: Hub): () => void {
    return subscribeServerChanges(client, 'chats', (_workspaceIds, ids) => {
        for (const id of new Set(ids)) {
            readChatSummary(client, id).then(process => {
                const change: ChatChange = process ? { id, process } : { id, removed: true };
                for (const listener of [...hub.listeners]) listener(change);
            }).catch(error => console.warn('Could not refresh a changed chat', error));
        }
    });
}

/**
 * Follow the chats of `client`'s server. Signals that name no chat (all chats
 * cleared, data imported) reach `subscribeServerChanges(client, 'chats', ...)`
 * listeners only; they re-read their whole list.
 */
export function subscribeChatChanges(client: CocClient, listener: Listener): () => void {
    const key = rpcTargetOf(client).apiBase;
    let hub = hubs.get(key);
    if (!hub) {
        const created: Hub = { listeners: new Set(), stop: () => {} };
        created.stop = open(client, created);
        hubs.set(key, created);
        hub = created;
    }
    const own = hub;
    own.listeners.add(listener);
    return () => {
        own.listeners.delete(listener);
        if (own.listeners.size === 0 && hubs.get(key) === own) {
            own.stop();
            hubs.delete(key);
        }
    };
}
