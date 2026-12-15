/**
 * A chat's live activity over ChatService.WatchChat (`activity: true`), the
 * RPC that replaced the `GET /api/processes/:id/stream` SSE route, read as
 * the same `{ event, data }` pairs the SSE frames carried.
 */

import type { JsonValue } from '@bufbuild/protobuf';
import { ChatService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';

export interface ActivityEvent { event: string; data: any }

/**
 * Collects the chat's activity until the stream ends (a finished chat ends
 * after `status` + `done`) or `until` returns true. `onEvent` sees each event
 * as it arrives (for example, to emit output once the heartbeat shows the
 * subscription is live). Throws the ConnectError (NotFound) for an unknown chat.
 */
export async function collectChatActivity(origin: string, chatId: string, options: {
    workspaceId?: string;
    onEvent?: (event: ActivityEvent) => void;
    until?: (event: ActivityEvent) => boolean;
    timeoutMs?: number;
} = {}): Promise<ActivityEvent[]> {
    const chats = createCocClient(ChatService, createCocTransport({ baseUrl: origin }));
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), options.timeoutMs ?? 10_000);
    const events: ActivityEvent[] = [];
    try {
        for await (const res of chats.watchChat({ chatId, activity: true, workspaceId: options.workspaceId ?? '' }, { signal: abort.signal })) {
            if (res.event.case !== 'activity') {continue;}
            const event = { event: res.event.value.kind, data: (res.event.value.data ?? {}) as JsonValue as any };
            events.push(event);
            options.onEvent?.(event);
            if (options.until?.(event)) {break;}
        }
    } catch (error) {
        if (!abort.signal.aborted) {throw error;}
    } finally {
        clearTimeout(timer);
        abort.abort();
    }
    return events;
}
