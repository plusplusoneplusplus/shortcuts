/**
 * A fake `fetch` for Notes chats: answers ChatService.CreateChat with the
 * queue task id `start(task)` gives (or throws), where `task` is the queue
 * task body the Notes chat sent (`payload.workspaceId`, `payload.prompt`,
 * `payload.context.noteChat`, ...). Other calls go to `fallback`, else the
 * global fetch at call time.
 */
import { rpcFetch } from './rpc-fetch';

type Json = any;

export function noteChatFetch(start: (task: Json) => string | Promise<string>, fallback?: (url: string, init?: RequestInit) => Promise<Response>) {
    return rpcFetch({
        'ChatService/CreateChat': async (body: Json) => ({ chat: { queue: { id: await start(body.task) } } }),
    }, fallback ?? ((url, init) => globalThis.fetch(url, init)));
}
