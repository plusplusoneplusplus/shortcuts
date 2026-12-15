/**
 * The old `GET /api/processes/:id/stream` SSE transport of a chat's live
 * activity, kept for suites that read the stream as SSE frames. Production
 * serves the same `streamChatActivity` only as ChatActivity events on
 * ChatService.WatchChat / EventService.Watch.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { writeNamedEvent, writeSseHeaders } from '../../src/server/shared/sse-writer';
import { streamChatActivity, type ChatActivitySink } from '../../src/server/streaming/sse-handler';
import type { WarmStatusBridge } from '../../src/server/streaming/warm-status-bridge';
import type { BackgroundTasksRegistry } from '../../src/server/streaming/background-tasks-registry';

export async function handleProcessStream(
    req: IncomingMessage,
    res: ServerResponse,
    processId: string,
    store: ProcessStore,
    warmBridge?: WarmStatusBridge,
    backgroundTasks?: BackgroundTasksRegistry,
    botManagedConversationsEnabled: () => boolean = () => false,
): Promise<void> {
    const parsed = new URL(req.url ?? '/', 'http://x');
    const sink: ChatActivitySink = {
        send: (kind, data) => writeNamedEvent(res, kind, data),
        end: () => res.end(),
        onClose: cleanup => req.on('close', cleanup),
    };
    const started = await streamChatActivity(processId, {
        workspaceId: parsed.searchParams.get('workspace') ?? parsed.searchParams.get('workspaceId') ?? undefined,
        warmOnly: parsed.searchParams.get('warm') === '1',
        warmProvider: parsed.searchParams.get('provider') ?? undefined,
    }, { store, warmBridge, backgroundTasks, botManagedConversationsEnabled }, sink, () => {
        writeSseHeaders(res);
        res.flushHeaders();
    });
    if (!started) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Process not found' }));
    }
}
