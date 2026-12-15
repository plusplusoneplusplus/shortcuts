/**
 * Sending a chat message and retargeting a Notes chat over ChatService, with
 * the shapes the old `client.processes.sendMessage` and
 * `client.notes.setChatNote` REST calls had. Calls go to the server behind
 * `client`.
 */

import { ChatMessageError, ChatService, createChatMessagesFacade, type ChatMessagesFacade } from '@plusplusoneplusplus/coc-api';
import { CocApiError, type CocClient } from '@plusplusoneplusplus/coc-client';
import { createRpcClient } from './rpc';
import { chatTargetForClient } from './chatUpdates';

/** Failures as the CocApiError (status + code) callers already read. */
function rethrow(error: unknown): never {
    if (error instanceof ChatMessageError) {
        throw new CocApiError({ message: error.message, status: error.status, statusText: '', url: '', code: error.code });
    }
    throw error;
}

const cache = new WeakMap<object, ChatMessagesFacade>();

/** Send and note-retarget calls for chats on `client`'s server. */
export function chatMessages(client: Pick<CocClient, 'options'>): ChatMessagesFacade {
    const cached = cache.get(client);
    if (cached) {return cached;}
    let facade: ChatMessagesFacade | undefined;
    // Built on first use: some callers (and test doubles) have no options until then.
    const inner = (): ChatMessagesFacade => (facade ??= createChatMessagesFacade(createRpcClient(ChatService, chatTargetForClient(client))));
    const wrapped = new Proxy({} as ChatMessagesFacade, {
        get: (_target, name: string) => async (...args: unknown[]) => {
            try {
                return await (inner()[name as keyof ChatMessagesFacade] as (...a: unknown[]) => Promise<unknown>)(...args);
            } catch (error) {
                return rethrow(error);
            }
        },
    });
    cache.set(client, wrapped);
    return wrapped;
}
