/**
 * Per-message chat actions over ChatService (pin, archive, rewind, answer an
 * ask-user batch), with the method names and shapes the old
 * `client.processes.*` REST calls had. Calls go to the server behind `client`.
 */

import { ChatService, TurnActionError, createTurnActionsFacade, type TurnActionsFacade } from '@plusplusoneplusplus/coc-api';
import { CocApiError, type CocClient } from '@plusplusoneplusplus/coc-client';
import { createRpcClient } from './rpc';
import { chatTargetForClient } from './chatUpdates';

/** Failures as the CocApiError (status + code) callers already read. */
function rethrow(error: unknown): never {
    if (error instanceof TurnActionError) {
        throw new CocApiError({ message: error.message, status: error.status, statusText: '', url: '', code: error.code });
    }
    throw error;
}

const cache = new WeakMap<object, TurnActionsFacade>();

/** The per-message calls for chats on `client`'s server. */
export function turnActions(client: Pick<CocClient, 'options'>): TurnActionsFacade {
    const cached = cache.get(client);
    if (cached) {return cached;}
    let facade: TurnActionsFacade | undefined;
    // Built on first use: some callers (and test doubles) have no options until then.
    const inner = (): TurnActionsFacade => (facade ??= createTurnActionsFacade(createRpcClient(ChatService, chatTargetForClient(client))));
    const wrapped = new Proxy({} as TurnActionsFacade, {
        get: (_target, name: string) => async (...args: unknown[]) => {
            try {
                return await (inner()[name as keyof TurnActionsFacade] as (...a: unknown[]) => Promise<unknown>)(...args);
            } catch (error) {
                return rethrow(error);
            }
        },
    });
    cache.set(client, wrapped);
    return wrapped;
}
