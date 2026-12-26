/**
 * What coc-server needs of a turn that runs here, for a chat's activity and for
 * its messages (`watch_chat.rs` and `watch_messages.rs` in `rust/server/src/services`).
 */
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { FrontRegistration } from '../front-events';
import { getServerLogger } from '../logging/server-logger';
import { backgroundTasksRegistry, type BackgroundTasksRegistry } from './background-tasks-registry';
import { warmStatusBridge, type WarmStatusBridge } from './warm-status-bridge';

const REPLY_INTERVAL_MS = 100;

export function chatActivityFrontRegistration({ store, warmBridge = warmStatusBridge, backgroundTasks = backgroundTasksRegistry }: {
    store: ProcessStore;
    warmBridge?: Pick<WarmStatusBridge, 'register' | 'getCurrentStatus'>;
    backgroundTasks?: Pick<BackgroundTasksRegistry, 'get'>;
}): FrontRegistration {
    return {
        streams: {
            /**
             * First how the chat stands: the reply so far (`live`), its running
             * background tasks and whether `provider` is kept warm. Then every
             * output event after that moment; with `warmOnly` only warm-status ones.
             */
            'chat-activity': ({ chatId, provider, warmOnly }, send) => {
                if (typeof chatId !== 'string' || !chatId || typeof provider !== 'string') {return undefined;}
                let closed = false;
                let stop: (() => void) | undefined;
                void (async () => {
                    // Puts the reply's turn in the database, where coc-server takes the rest of it from.
                    if (!warmOnly) {await store.requestFlush?.(chatId);}
                    if (closed) {return;}
                    // No await from here on: an event is either in the first line or after it.
                    const unsubscribe = store.onProcessOutput(chatId, event => {
                        if (!warmOnly || (event.type as string) === 'warm-status') {send(event);}
                    });
                    const unregister = warmBridge.register({ store, processId: chatId, provider });
                    stop = () => { unsubscribe(); unregister(); };
                    send({
                        live: store.getLiveStreamingTurn?.(chatId),
                        backgroundTasks: backgroundTasks.get(chatId),
                        warm: warmBridge.getCurrentStatus(provider, chatId),
                    });
                })().catch(error => getServerLogger().error({ err: error, chatId }, 'Chat activity for coc-server failed'));
                return () => {
                    closed = true;
                    stop?.();
                };
            },
            /** The streaming reply, whole, each time it has grown; at most every {@link REPLY_INTERVAL_MS}. */
            'chat-reply': ({ chatId }, send) => {
                if (typeof chatId !== 'string' || !chatId) {return undefined;}
                const closing = new AbortController();
                const output = liveOutputWaker(store, chatId, closing.signal);
                void (async () => {
                    let sent: string | undefined;
                    while (!closing.signal.aborted) {
                        // The bound is for a new turn: its output comes on a new emitter.
                        await output.wait(1_000);
                        const live = closing.signal.aborted ? undefined : store.getLiveStreamingTurn?.(chatId);
                        if (live && live.content !== sent) {send(live);}
                        sent = live?.content;
                        await new Promise(resolve => setTimeout(resolve, REPLY_INTERVAL_MS));
                    }
                })().catch(error => getServerLogger().error({ err: error, chatId }, 'Chat reply for coc-server failed'));
                return () => {
                    closing.abort();
                    output.close();
                };
            },
        },
    };
}

/**
 * Wakes a watch loop when the process streams output. `wait(ms)` resolves after
 * `ms`, on abort, or at once if output arrived since the last wait.
 */
function liveOutputWaker(store: Pick<ProcessStore, 'onProcessOutput'>, processId: string, signal: AbortSignal) {
    let pending = false;
    let wake: (() => void) | undefined;
    // A completed run drops the process's emitter, so the next turn's output goes
    // to a new one: subscribe again before the next wait.
    let stale = false;
    // Stores without an output bus (test doubles) just fall back to the timer.
    const subscribe = () => typeof store.onProcessOutput !== 'function' ? () => {} : store.onProcessOutput(processId, event => {
        if (event.type === 'complete') {stale = true;}
        if (event.type !== 'chunk') {return;}
        pending = true;
        wake?.();
    });
    let unsubscribe = subscribe();
    return {
        async wait(ms: number): Promise<void> {
            if (stale) {
                stale = false;
                unsubscribe();
                unsubscribe = subscribe();
            }
            if (!pending && ms > 0) {
                await new Promise<void>(resolve => {
                    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); wake = undefined; resolve(); };
                    const timer = setTimeout(done, ms);
                    wake = done;
                    signal.addEventListener('abort', done, { once: true });
                });
            }
            pending = false;
        },
        close: () => unsubscribe(),
    };
}
