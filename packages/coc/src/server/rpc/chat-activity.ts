/**
 * ChatService.WatchChat with `activity`: the chat's live activity stream
 * (conversation snapshot, chunks, tool calls, token usage, questions...) as
 * ChatActivity events. It runs the same {@link streamChatActivity} as the SSE
 * route, so both transports send the same events.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import type { JsonObject } from '@bufbuild/protobuf';
import type { WatchChatRequest, WatchChatResponse } from '@plusplusoneplusplus/coc-api';
import { streamChatActivity, type ChatActivityDeps } from '../streaming/sse-handler';

export type ChatActivityWatch = (req: WatchChatRequest, signal: AbortSignal) => AsyncGenerator<WatchChatResponse>;

/** Plain JSON of an event payload: drops undefined fields, turns Dates into ISO strings. */
function toJsonObject(data: unknown): JsonObject {
    if (data === undefined || data === null || typeof data !== 'object') {return {};}
    return JSON.parse(JSON.stringify(data)) as JsonObject;
}

export function createChatActivityWatch(deps: ChatActivityDeps): ChatActivityWatch {
    return async function* watchActivity(req, signal) {
        const queue: WatchChatResponse[] = [];
        let ended = false;
        let closeHandler: (() => void) | undefined;
        let wake: (() => void) | undefined;
        const notify = () => { const w = wake; wake = undefined; w?.(); };
        const onAbort = () => { ended = true; notify(); };
        signal.addEventListener('abort', onAbort);
        try {
            const found = await streamChatActivity(req.chatId, {
                workspaceId: req.workspaceId || undefined,
                warmOnly: req.warmOnly,
                warmProvider: req.warmProvider || undefined,
            }, deps, {
                send: (kind, data) => {
                    if (ended) {return;}
                    queue.push({ event: { case: 'activity', value: { kind, data: toJsonObject(data) } } } as WatchChatResponse);
                    notify();
                },
                end: () => { ended = true; notify(); },
                onClose: cleanup => { closeHandler = cleanup; },
            });
            if (!found) {throw new ConnectError(`chat ${req.chatId} not found`, Code.NotFound);}
            while (true) {
                const next = queue.shift();
                if (next) {
                    yield next;
                    continue;
                }
                if (ended || signal.aborted) {return;}
                await new Promise<void>(resolve => { wake = resolve; });
            }
        } finally {
            signal.removeEventListener('abort', onAbort);
            closeHandler?.();
        }
    };
}
