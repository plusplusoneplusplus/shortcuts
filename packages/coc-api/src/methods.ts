import type { ConnectRouter } from '@connectrpc/connect';

/**
 * Every RPC a router serves, as "coc.v1.ChatService/ListChats", sorted.
 * `Server.methods` reports this list so clients detect features by name.
 */
export function servedMethods(router: ConnectRouter): string[] {
    return router.handlers.map(handler => handler.requestPath.replace(/^\/+/, '')).sort();
}
