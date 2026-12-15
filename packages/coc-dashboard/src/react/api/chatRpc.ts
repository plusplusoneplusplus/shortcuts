/**
 * The generated ChatService client for the server behind a CoC client (the
 * one `useCocClient` picked, so remote chats reach their own server). Callers
 * use proto requests and answers directly; failures are ConnectErrors, with
 * the server's error code in `errorCodeOf(err)`.
 */

import type { Client } from '@connectrpc/connect';
import { ChatService } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from './coc-client';
import { createRpcClient } from './rpc';
import { chatTargetForClient } from './chatUpdates';

export type ChatRpc = Client<typeof ChatService>;

const cache = new WeakMap<object, ChatRpc>();

/** ChatService on `client`'s server. Built on first call: some callers (and test doubles) have no options until then. */
export function chatRpc(client: Pick<CocClient, 'options'>): ChatRpc {
    const cached = cache.get(client);
    if (cached) {return cached;}
    let inner: ChatRpc | undefined;
    const rpc = new Proxy({} as ChatRpc, {
        get: (_target, name: string) => (...args: unknown[]) =>
            ((inner ??= createRpcClient(ChatService, chatTargetForClient(client)))[name as keyof ChatRpc] as (...a: unknown[]) => unknown)(...args),
    });
    cache.set(client, rpc);
    return rpc;
}
