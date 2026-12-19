/**
 * EventService.Watch: one stream that carries several subscriptions (chat list,
 * one chat, project list, Teams messages, change signals, a repo's files).
 * It runs the matching per-resource watch handlers side by side and tags each
 * event with its subscription id, so the mock server and the real server share
 * one implementation.
 */

import type { MessageInitShape } from '@bufbuild/protobuf';
import { Code, ConnectError, type HandlerContext, type ServiceImpl } from '@connectrpc/connect';
import type { WatchChatRequest, WatchChatResponseSchema, WatchChatsRequest, WatchChatsResponseSchema } from './gen/coc/v1/chat_pb';
import type { ChangesRequest, EventService, Subscription, WatchFilesRequest, WatchResponseSchema } from './gen/coc/v1/event_pb';
import type { WatchMessagesRequest, WatchMessagesResponse } from './gen/coc/v1/messaging_pb';
import type { ProjectNotificationsRequest, WatchProjectsRequest, WatchProjectsResponseSchema } from './gen/coc/v1/project_pb';

/** A per-resource watch: a server stream that only EventService.Watch serves. */
export type WatchHandler<Req, Res> = (req: Req, context: HandlerContext) => AsyncIterable<Res>;

/** The chat watches a ChatService implementation provides for EventService.Watch. */
export interface ChatWatches {
    watchChats: WatchHandler<WatchChatsRequest, MessageInitShape<typeof WatchChatsResponseSchema>>;
    watchChat: WatchHandler<WatchChatRequest, MessageInitShape<typeof WatchChatResponseSchema>>;
}

/** The project-list watch a ProjectService implementation provides for EventService.Watch. */
export interface ProjectWatches {
    watchProjects: WatchHandler<WatchProjectsRequest, MessageInitShape<typeof WatchProjectsResponseSchema>>;
}

type Out = MessageInitShape<typeof WatchResponseSchema>;
type OutEvent = NonNullable<Out['event']>;

/** One event of a per-resource watch, before it is tagged with its subscription. */
export interface AnyEvent { event?: { case?: string; value?: unknown } }

/** The per-resource watch handlers Watch draws from; a missing one ends its subscriptions as unimplemented. */
export interface EventSources {
    watchChats?: ChatWatches['watchChats'];
    watchChat?: ChatWatches['watchChat'];
    watchProjects?: ProjectWatches['watchProjects'];
    watchMessages?: (req: WatchMessagesRequest, context: HandlerContext) => AsyncIterable<WatchMessagesResponse>;
    /** The `changes` target, usually `watchChanges` over the server's change feed. */
    watchChanges?: (req: ChangesRequest, context: HandlerContext) => AsyncIterable<AnyEvent>;
    /** The `notifications` target: project notifications as `{ event: { case: 'notification', value } }`. */
    watchNotifications?: (req: ProjectNotificationsRequest, context: HandlerContext) => AsyncIterable<AnyEvent>;
    /** The `files` target: `synced` once the repo is watched, then `filesChanged` events. */
    watchFiles?: (req: WatchFilesRequest, context: HandlerContext) => AsyncIterable<AnyEvent>;
    /** Stream heartbeat interval while nothing else is sent; default 15 s. */
    heartbeatMs?: number;
}

/** Most subscriptions one stream may carry. */
export const MAX_SUBSCRIPTIONS = 32;

/** Connect wire name of a code ("not_found"), as `SubscriptionEnded.code` carries it. */
function codeName(code: Code): string {
    return (Code[code] ?? 'unknown').replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();
}

/** Runs one subscription's handler and maps its events; heartbeats are the stream's job. */
function eventsOf(sub: Subscription, sources: EventSources, context: HandlerContext): AsyncIterable<AnyEvent> | OutEvent {
    const target = sub.target;
    switch (target.case) {
        case 'chats':
            return sources.watchChats ? sources.watchChats(target.value, context) as AsyncIterable<AnyEvent> : unimplemented('chats');
        case 'chat':
            return sources.watchChat ? sources.watchChat(target.value, context) as AsyncIterable<AnyEvent> : unimplemented('chat');
        case 'projects':
            return sources.watchProjects ? sources.watchProjects(target.value, context) as AsyncIterable<AnyEvent> : unimplemented('projects');
        case 'messages':
            if (!sources.watchMessages) {return unimplemented('messages');}
            return wrapMessaging(sources.watchMessages(target.value, context));
        case 'changes':
            return sources.watchChanges ? sources.watchChanges(target.value, context) : unimplemented('changes');
        case 'notifications':
            return sources.watchNotifications ? sources.watchNotifications(target.value, context) : unimplemented('notifications');
        case 'files':
            return sources.watchFiles ? sources.watchFiles(target.value, context) : unimplemented('files');
        default:
            return { case: 'ended', value: { code: codeName(Code.InvalidArgument), message: 'subscription has no target' } };
    }
}

function unimplemented(kind: string): OutEvent {
    return { case: 'ended', value: { code: codeName(Code.Unimplemented), message: `${kind} events are not available on this server` } };
}

async function* wrapMessaging(source: AsyncIterable<unknown>): AsyncIterable<AnyEvent> {
    for await (const response of source) {
        yield { event: { case: 'messaging', value: response } };
    }
}

const PASSED = new Set(['chat', 'removedChatId', 'message', 'part', 'removedMessageId', 'activity', 'project', 'removedProjectId', 'messaging', 'synced', 'changed', 'notification', 'filesChanged']);

export function createEventService(sources: EventSources): ServiceImpl<typeof EventService> {
    const heartbeatMs = sources.heartbeatMs ?? 15_000;
    return {
        async *watch(req, context) {
            const subs = req.subscriptions;
            if (subs.length === 0) {throw new ConnectError('at least one subscription is required', Code.InvalidArgument);}
            if (subs.length > MAX_SUBSCRIPTIONS) {throw new ConnectError(`at most ${MAX_SUBSCRIPTIONS} subscriptions per stream`, Code.InvalidArgument);}
            const ids = new Set<string>();
            for (const sub of subs) {
                if (!sub.id) {throw new ConnectError('every subscription needs an id', Code.InvalidArgument);}
                if (ids.has(sub.id)) {throw new ConnectError(`duplicate subscription id ${sub.id}`, Code.InvalidArgument);}
                ids.add(sub.id);
            }

            const stop = new AbortController();
            const childContext: HandlerContext = { ...context, signal: stop.signal };
            const queue: Out[] = [];
            let wake: (() => void) | undefined;
            const notify = () => { const w = wake; wake = undefined; w?.(); };
            const push = (event: Out) => { queue.push(event); notify(); };
            const onAbort = () => { stop.abort(); notify(); };
            context.signal.addEventListener('abort', onAbort);
            let active = subs.length;

            for (const sub of subs) {
                void (async () => {
                    const subscriptionId = sub.id;
                    try {
                        const source = eventsOf(sub, sources, childContext);
                        if ('case' in source) {
                            push({ subscriptionId, event: source });
                            return;
                        }
                        for await (const response of source) {
                            const event = response.event;
                            if (stop.signal.aborted) {return;}
                            if (event?.case && PASSED.has(event.case)) {
                                push({ subscriptionId, event: event as OutEvent });
                            }
                        }
                        if (!stop.signal.aborted) {push({ subscriptionId, event: { case: 'ended', value: { code: '', message: '' } } });}
                    } catch (err) {
                        if (stop.signal.aborted) {return;}
                        const error = ConnectError.from(err);
                        push({ subscriptionId, event: { case: 'ended', value: { code: codeName(error.code), message: error.rawMessage } } });
                    } finally {
                        active--;
                        notify();
                    }
                })();
            }

            try {
                // Send the response headers now; a first list can take a while.
                yield { event: { case: 'heartbeat', value: true } };
                let lastSent = Date.now();
                while (!context.signal.aborted) {
                    const next = queue.shift();
                    if (next) {
                        lastSent = Date.now();
                        yield next;
                        continue;
                    }
                    if (active === 0) {return;}
                    await new Promise<void>(resolve => {
                        const timer = setTimeout(resolve, Math.max(0, heartbeatMs - (Date.now() - lastSent)));
                        wake = () => { clearTimeout(timer); resolve(); };
                    });
                    wake = undefined;
                    if (queue.length === 0 && !context.signal.aborted && Date.now() - lastSent >= heartbeatMs) {
                        lastSent = Date.now();
                        yield { event: { case: 'heartbeat', value: true } };
                    }
                }
            } finally {
                context.signal.removeEventListener('abort', onAbort);
                stop.abort();
            }
        },
    };
}
