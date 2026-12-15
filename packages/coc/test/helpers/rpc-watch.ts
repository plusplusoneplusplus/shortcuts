/**
 * One EventService.Watch subscription read as its own stream, the way the
 * removed ChatService.WatchChats / WatchChat and ProjectService.WatchProjects
 * RPCs were read. Stream heartbeats come through as `heartbeat` events; the
 * stream opens with one. An `ended` event ends the stream, and throws the
 * ConnectError it names (for example NotFound for an unknown chat).
 */

import type { MessageInitShape } from '@bufbuild/protobuf';
import { ConnectError } from '@connectrpc/connect';
import { codeFromString } from '@connectrpc/connect/protocol-connect';
import {
    EventService, createCocClient, createCocTransport,
    type SubscriptionSchema, type WatchResponse,
} from '@plusplusoneplusplus/coc-api';

export type WatchTarget = MessageInitShape<typeof SubscriptionSchema>['target'];

export async function* watchOne(baseUrl: string, target: WatchTarget, signal?: AbortSignal): AsyncGenerator<{ event: WatchResponse['event'] }> {
    const events = createCocClient(EventService, createCocTransport({ baseUrl }));
    for await (const res of events.watch({ subscriptions: [{ id: 's', target }] }, { signal })) {
        if (res.event.case === 'ended') {
            const { code, message } = res.event.value;
            if (code) {throw new ConnectError(message, codeFromString(code));}
            return;
        }
        yield { event: res.event };
    }
}
