/**
 * Per-chat settings and controls over ChatService (rename, metadata, delete,
 * stop, compaction, auto-compact, Chat Pad, pending resumes), with the method
 * names and shapes the old `client.processes.*` REST calls had. Calls go to
 * the server behind `client`; the old `workspace` query arguments are not
 * needed, since a chat id names its chat on that server.
 */

import { ConnectError } from '@connectrpc/connect';
import { ChatPadConflictError, ChatService, createChatSettingsFacade, type ChatSettingsFacade } from '@plusplusoneplusplus/coc-api';
import { CocApiError, type CocClient } from '@plusplusoneplusplus/coc-client';
import { createRpcClient } from './rpc';
import { chatTargetForClient } from './chatUpdates';

/** The facade, where every call may also take the old trailing `{ workspace }` query, now unused. */
type Facade = { [K in keyof ChatSettingsFacade]: ChatSettingsFacade[K] extends (...args: infer A) => infer R ? (...args: [...A, unknown?]) => R : never };

/** RPC errors as plain Errors; a stale Chat Pad save as the 409 CocApiError the pad editor expects. */
function rethrow(error: unknown): never {
    if (error instanceof ChatPadConflictError) {
        throw new CocApiError({ message: error.message, status: 409, statusText: 'Conflict', url: '', code: error.code, body: error.pad });
    }
    if (error instanceof ConnectError) {throw new Error(error.rawMessage || error.message);}
    throw error;
}

const cache = new WeakMap<object, Facade>();

/** The settings calls for chats on `client`'s server. */
export function chatSettings(client: Pick<CocClient, 'options'>): Facade {
    const cached = cache.get(client);
    if (cached) {return cached;}
    let facade: ChatSettingsFacade | undefined;
    // Built on first use: some callers (and test doubles) have no options until then.
    const inner = (): ChatSettingsFacade => (facade ??= createChatSettingsFacade(createRpcClient(ChatService, chatTargetForClient(client))));
    const wrapped = new Proxy({} as Facade, {
        get: (_target, name: string) => async (...args: unknown[]) => {
            try {
                return await (inner()[name as keyof ChatSettingsFacade] as (...a: unknown[]) => Promise<unknown>)(...args);
            } catch (error) {
                return rethrow(error);
            }
        },
    });
    cache.set(client, wrapped);
    return wrapped;
}
