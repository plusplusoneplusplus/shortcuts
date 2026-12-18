/**
 * A chat's live activity (conversation snapshot, chunks, tool calls, token
 * usage, questions, warm status...) over EventService.Watch, for the chat view
 * hooks that used to read the `/processes/:id/stream` SSE route.
 *
 * `openChatStream` returns an EventSource-like object so those hooks keep their
 * `addEventListener(kind, e => JSON.parse(e.data))` handlers: each ChatActivity
 * event is dispatched under its kind with its data as a JSON string. Like an
 * EventSource it reconnects by itself after an error (or an unexpected end)
 * until `close()`, calling `onerror` each time and `onopen` once a stream is up.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import type { CocClient } from './coc-client';
import { rpcTargetOf as targetOf } from './rpc';
import { watchPageEvents } from './pageWatch';

export interface ChatStreamOptions {
    /** The chat's workspace, when known. */
    workspace?: string;
    /** Only `warm_status` events, also for finished chats. */
    warm?: boolean;
    /** With `warm`: the provider whose warm state to report. */
    provider?: string;
}

/** Listeners get a `MessageEvent` whose `data` is the event's JSON, as from an EventSource. */
type Listener = (event: Event) => void;

export interface ChatStream {
    addEventListener(kind: string, listener: Listener): void;
    removeEventListener(kind: string, listener: Listener): void;
    onerror: ((event: unknown) => void) | null;
    onopen: ((event: unknown) => void) | null;
    /** True once the stream stopped reconnecting because the chat kept answering "not found". */
    gaveUp?: boolean;
    close(): void;
}

/** Delay before reconnecting, like an EventSource's default retry. */
export const CHAT_STREAM_RETRY_MS = 3000;

/** Straight "chat not found" answers after which the stream stops reconnecting. */
export const CHAT_STREAM_NOT_FOUND_LIMIT = 3;

export function openChatStream(client: CocClient, processId: string, options: ChatStreamOptions = {}): ChatStream {
    const listeners = new Map<string, Set<Listener>>();
    let closed = false;
    let abort: AbortController | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let notFound = 0;

    const dispatch = (kind: string, data: unknown) => {
        const set = listeners.get(kind);
        if (!set) {return;}
        const event = new MessageEvent(kind, { data: JSON.stringify(data ?? {}) });
        for (const listener of [...set]) {
            if (closed) {return;}
            listener(event);
        }
    };

    const fail = (error: unknown) => {
        abort?.abort();
        if (closed) {return;}
        notFound = error instanceof ConnectError && error.code === Code.NotFound ? notFound + 1 : 0;
        // A chat the server says does not exist will not appear by asking again every few seconds.
        const giveUp = notFound >= CHAT_STREAM_NOT_FOUND_LIMIT;
        if (giveUp) {stream.gaveUp = true;}
        stream.onerror?.(error);
        dispatch('error', {});
        if (giveUp) {closed = true;}
        if (!closed) {retry = setTimeout(connect, CHAT_STREAM_RETRY_MS);}
    };

    const connect = () => {
        if (closed) {return;}
        clearTimeout(retry);
        abort?.abort();
        abort = new AbortController();
        const attempt = abort;
        const signal = attempt.signal;
        void (async () => {
            let opened = false;
            try {
                const responses = watchPageEvents(targetOf(client), {
                    case: 'chat',
                    value: {
                        chatId: processId,
                        activity: true,
                        workspaceId: options.workspace ?? '',
                        warmOnly: options.warm === true,
                        warmProvider: options.provider ?? '',
                    },
                }, signal, error => {
                    opened = false;
                    if (!closed) {
                        stream.onerror?.(error);
                        dispatch('error', {});
                    }
                });
                for await (const response of responses) {
                    if (closed || signal.aborted) {return;}
                    const event = response.event;
                    // An end answer is a refusal, not a stream coming up.
                    if (!opened && event.case !== 'ended') {
                        opened = true;
                        notFound = 0;
                        stream.onopen?.({});
                    }
                    if (event.case === 'activity') {
                        dispatch(event.value.kind, event.value.data);
                    } else if (event.case === 'ended') {
                        // A chat stream ends on its own only after `done`, which the caller acts on.
                        if (event.value.code) {
                            fail(new ConnectError(event.value.message, event.value.code === 'not_found' ? Code.NotFound : Code.Unknown));
                        } else if (!closed) {
                            fail(new Error('chat stream ended'));
                        }
                        return;
                    }
                }
                if (!closed && !signal.aborted) {fail(new Error('chat stream ended'));}
            } catch (error) {
                if (!closed && !signal.aborted) {fail(error);}
            } finally {
                attempt.abort();
            }
        })();
    };

    const stream: ChatStream = {
        addEventListener(kind, listener) {
            let set = listeners.get(kind);
            if (!set) {listeners.set(kind, set = new Set());}
            set.add(listener);
        },
        removeEventListener(kind, listener) {
            listeners.get(kind)?.delete(listener);
        },
        onerror: null,
        onopen: null,
        close() {
            closed = true;
            if (retry) {clearTimeout(retry);}
            abort?.abort();
        },
    };
    connect();
    return stream;
}
