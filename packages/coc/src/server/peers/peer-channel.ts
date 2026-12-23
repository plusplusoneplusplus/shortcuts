/**
 * This server's end of the server-to-server event channel. The Rust side
 * (`coc-native`, `peer_channel`) keeps the outbox, the order and the retries,
 * and holds the links to peers this server can dial. This class adds the
 * handler registry that features use and the logic behind `PeerService`
 * (`rpc/peer-service.ts`) for peers that dial in.
 *
 * Features call `send(peer, type, payload)` to queue an event for another
 * server (named by its server identity), `request(peer, type, payload)` to
 * ask one and wait for the answer, and `on(type, handler)` to handle the
 * types they understand. They never pick a path: the channel delivers to a
 * peer it can dial and otherwise uses the stream that peer holds open here,
 * in both directions, so two servers paired both ways work the same.
 *
 * Queued events arrive at least once within 24 hours, in send order per
 * peer, and run once: every received event goes through the Rust
 * `receive`, which runs one event per sender at a time and answers a repeat
 * from its record (rules proved in `coc_api_core::peer_delivery`). A crash
 * after a handler finished and before its record was saved runs it again,
 * so a handler must be safe to run twice for one event id.
 */

import { randomUUID } from 'crypto';
import * as path from 'path';
import {
    openNativePeerChannel,
    type NativeDeadPeerEvent,
    type NativePeer,
    type NativePeerEvent,
    type NativePeerInbound,
    type NativePeerLink,
} from '@plusplusoneplusplus/coc-native';
import { getServerLogger } from '../logging/server-logger';

/** A received event as a handler sees it. */
export interface PeerEventIn<T = unknown> {
    id: string;
    type: string;
    payload: T;
    /** The sending server's identity. */
    from: string;
    createdAt: string;
    /**
     * The sender dialed this server (`PeerService.Deliver`), so it can reach
     * its API. False for a request sent back up a connection this server
     * opened.
     */
    dialedIn: boolean;
}

/**
 * What the handler of shared data gets as its payload: the sender's `meta`
 * and the received file, removed once the handler returns.
 */
export interface SharedData<M = unknown> {
    meta: M;
    path: string;
    size: number;
    sha256: string;
}

/** Handles one event type. A thrown error leaves the event to be sent again. */
export type PeerHandler<T = unknown> = (event: PeerEventIn<T>) => Promise<unknown> | unknown;

/** One delivered event's outcome, as `PeerService.Deliver` answers it. */
export interface PeerDeliverResult {
    id: string;
    accepted: boolean;
    resultJson: string;
    error: string;
}

/** The Rust end this class drives (the napi `NativePeerChannel`). */
export interface PeerChannelNative {
    complete(token: number, result?: string | null, error?: string | null): void;
    send(peer: string, type: string, payloadJson: string, coalesceKey?: string | null, id?: string | null): string;
    request(peer: string, type: string, payloadJson: string, timeoutMs: number): Promise<string | null>;
    setPeers(peers: NativePeer[]): void;
    readonly epoch: string;
    dials(peer: string): boolean;
    streamCarriesEvents(peer: string): boolean;
    receive(sender: string, event: NativePeerEvent): Promise<string | null>;
    pending(peer: string, afterSeq: number, epoch: string, limit: number): NativePeerEvent[];
    share(peer: string, path: string, dataType: string, metaJson: string): Promise<string>;
    fetchChunk(peer: string, id: string, offset: number): Promise<Buffer | null>;
    putChunk(from: string, id: string, offset: number, chunk: Buffer): Promise<{ next: number; done: boolean; known: boolean }>;
    addressed(to: string): void;
    ack(peer: string, upToSeq: number): void;
    dead(limit: number): NativeDeadPeerEvent[];
    status(): NativePeerLink[];
    close(): void;
}

/** How often a stream with nothing to send beats. */
export const PEER_STREAM_HEARTBEAT_MS = 15_000;

/** What a stream this server serves sends: a beat, a queued event, or a request. */
export type PeerStreamItem = { heartbeat: true } | { event: NativePeerEvent } | { request: NativePeerEvent };

/** A request's outcome, as `PeerService.Answer` brings it back. */
export interface PeerAnswer {
    id: string;
    accepted: boolean;
    resultJson: string;
    error: string;
}

interface WaitingRequest {
    peer: string;
    resolve: (answer: PeerAnswer) => void;
}
const STREAM_BATCH = 100;

function parse(json: string): unknown {
    if (!json) {return undefined;}
    try {
        return JSON.parse(json);
    } catch {
        return json;
    }
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export class PeerChannel {
    private readonly handlers = new Map<string, PeerHandler>();
    /** Open streams waiting for events, by peer. */
    private readonly wakers = new Map<string, Set<() => void>>();
    private readonly givenUpListeners = new Map<string, (event: NativeDeadPeerEvent) => Promise<void> | void>();
    private readonly unknownTypes = new Set<string>();
    /** Open streams by peer: how many, how many take requests, and requests waiting to go out on them. */
    private readonly streams = new Map<string, { open: number; answering: number; requests: NativePeerEvent[] }>();
    /** Requests sent on a stream, by id, until their answer comes. */
    private readonly answers = new Map<string, WaitingRequest>();
    private native!: PeerChannelNative;

    /** `native` is for tests; the server opens the Rust end at `<dataDir>/peer-channel.db`. */
    /** Events being handled for `PeerService.Deliver` (`sender\0id`). */
    private readonly dialedIn = new Set<string>();

    public constructor(public readonly identity: string, dataDir: string | null, native?: (onEvent: (inbound: NativePeerInbound) => void, onGivenUp: (events: NativeDeadPeerEvent[]) => void) => PeerChannelNative) {
        const onEvent = (inbound: NativePeerInbound) => { void this.onNativeEvent(inbound); };
        const onGivenUp = (events: NativeDeadPeerEvent[]) => {
            for (const e of events) {
                getServerLogger().child({ component: 'peer-channel' }).warn({ peer: e.peer, id: e.id, type: e.type, reason: e.reason }, 'Gave up delivering an event');
                void this.tellGivenUp(e);
            }
        };
        this.native = native
            ? native(onEvent, onGivenUp)
            : openNativePeerChannel(dataDir === null ? null : path.join(dataDir, 'peer-channel.db'), identity, onEvent, onGivenUp) as unknown as PeerChannelNative;
    }

    /** Handle `type`; one handler per type. */
    public on<T>(type: string, handler: PeerHandler<T>): void {
        if (this.handlers.has(type)) {throw new Error(`A handler for peer event "${type}" is already registered`);}
        this.handlers.set(type, handler as PeerHandler);
    }

    /** Called for each event of `type` this server gave up delivering, after 24 hours; one listener per type. */
    public onGivenUp(type: string, listener: (event: NativeDeadPeerEvent) => Promise<void> | void): void {
        if (this.givenUpListeners.has(type)) {throw new Error(`A listener for given-up "${type}" events is already registered`);}
        this.givenUpListeners.set(type, listener);
    }

    /** A failing listener must not hide the other events of its batch. */
    private async tellGivenUp(event: NativeDeadPeerEvent): Promise<void> {
        try {
            await this.givenUpListeners.get(event.type)?.(event);
        } catch (error) {
            getServerLogger().child({ component: 'peer-channel' }).error({ err: error, id: event.id, type: event.type }, 'Could not handle an undelivered event');
        }
    }

    /**
     * Queue `payload` as a `type` event for server `peer`; returns its id.
     * With `coalesceKey`, an undelivered event with the same key stands for
     * this one (use it for "something changed" signals). With `id`, sending
     * again with that id is the same event, run once by the peer: a handler
     * that sends on derives the id from its own event, so running it twice
     * sends once.
     */
    public send(peer: string, type: string, payload: unknown, options: { coalesceKey?: string; id?: string } = {}): string {
        const id = this.native.send(peer, type, JSON.stringify(payload ?? null), options.coalesceKey ?? null, options.id ?? null);
        this.wake(peer);
        return id;
    }

    /**
     * Ask `peer` and resolve with its handler's answer. Not queued. Goes
     * straight to a peer this server can dial; otherwise on the stream that
     * peer holds open here. Rejects at once when neither exists. A rejection
     * after a timeout or a transport failure means the request may or may
     * not have been handled; sending it again with the same `id` is answered
     * from the peer's record instead of running twice.
     */
    public async request<T = unknown>(peer: string, type: string, payload: unknown, timeoutMs = 30_000): Promise<T | undefined> {
        const payloadJson = JSON.stringify(payload ?? null);
        let result: string | null | undefined;
        if (this.native.dials(peer)) {
            result = await this.native.request(peer, type, payloadJson, timeoutMs);
        } else {
            result = await this.requestOnStream(peer, type, payloadJson, timeoutMs);
        }
        return (result === null || result === undefined ? undefined : parse(result)) as T | undefined;
    }

    private requestOnStream(peer: string, type: string, payloadJson: string, timeoutMs: number): Promise<string | undefined> {
        const stream = this.streams.get(peer);
        if (!stream || stream.open === 0) {
            return Promise.reject(new Error(`server ${peer} cannot be reached from here and has no connection open to this server`));
        }
        if (stream.answering === 0) {
            return Promise.reject(new Error(`server ${peer} runs an older CoC that cannot take requests from this server. Update CoC on ${peer}.`));
        }
        const id = randomUUID();
        const event: NativePeerEvent = { id, type, payloadJson, from: this.identity, createdAt: new Date().toISOString(), seq: 0, epoch: '' };
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.answers.delete(id);
                stream.requests = stream.requests.filter(r => r.id !== id);
                reject(new Error('no answer in time; the request may or may not have been handled'));
            }, timeoutMs);
            this.answers.set(id, {
                peer,
                resolve: answer => {
                    clearTimeout(timer);
                    this.answers.delete(id);
                    if (answer.accepted) {resolve(answer.resultJson || undefined);}
                    else {reject(new Error(answer.error || 'the peer did not handle the request'));}
                },
            });
            stream.requests.push(event);
            this.wake(peer);
        });
    }

    /** `PeerService.Answer`: `from`'s answer to a request sent on its stream. */
    public answer(from: string, answer: PeerAnswer): void {
        const waiting = this.answers.get(answer.id);
        // Only the peer the request went to may answer it.
        if (waiting && waiting.peer === from) {waiting.resolve(answer);}
    }

    /**
     * Share the file at `filePath` with `peer` as data of `type` (events carry
     * at most 256 KB). The file is copied first. On the peer, the handler for
     * `type` runs once with a {@link SharedData} payload when all of it is
     * there and its hash checks out. Returns the data's id.
     */
    public async share(peer: string, filePath: string, type: string, meta: unknown = null): Promise<string> {
        const id = await this.native.share(peer, filePath, type, JSON.stringify(meta ?? null));
        this.wake(peer);
        return id;
    }

    /** `PeerService.Fetch`: a piece of data shared with `peer`; `null` when it is gone. */
    public fetchChunk(peer: string, id: string, offset: number): Promise<Buffer | null> {
        return this.native.fetchChunk(peer, id, offset);
    }

    /** `PeerService.Put`: a piece of data `from` shares with this server. */
    public putChunk(from: string, id: string, offset: number, chunk: Uint8Array): Promise<{ next: number; done: boolean; known: boolean }> {
        return this.native.putChunk(from, id, offset, Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    }

    /** The peers this server can dial (identity and base URL). */
    public setPeers(peers: NativePeer[]): void {
        this.native.setPeers(peers);
    }

    public status(): NativePeerLink[] {
        return this.native.status();
    }

    public dead(limit = 50): NativeDeadPeerEvent[] {
        return this.native.dead(limit);
    }

    public close(): void {
        for (const wakers of this.wakers.values()) {for (const wake of wakers) {wake();}}
        this.native.close();
    }

    /** Run the handler for one event; resolves with its result as JSON. */
    private async dispatch(sender: string, event: NativePeerEvent): Promise<string | undefined> {
        const handler = this.handlers.get(event.type);
        if (!handler) {
            // Acked as handled, so a newer sender never blocks this server.
            if (!this.unknownTypes.has(event.type)) {
                this.unknownTypes.add(event.type);
                getServerLogger().child({ component: 'peer-channel' }).info({ type: event.type, from: sender }, 'No handler for peer event type; dropping');
            }
            return undefined;
        }
        const dialedIn = this.dialedIn.has(`${sender}\0${event.id}`);
        const result = await handler({ id: event.id, type: event.type, payload: parse(event.payloadJson), from: sender, createdAt: event.createdAt, dialedIn });
        return result === undefined ? undefined : JSON.stringify(result);
    }

    private async onNativeEvent(inbound: NativePeerInbound): Promise<void> {
        try {
            const result = await this.dispatch(inbound.sender, inbound.event);
            this.native.complete(inbound.token, result ?? null, null);
        } catch (error) {
            this.native.complete(inbound.token, null, errorText(error));
        }
    }

    /**
     * `PeerService.Deliver`: handle `from`'s events in order. A repeat is
     * answered from the record of its first run. After a failure the rest
     * are not accepted, so the sender keeps them in order.
     */
    public async deliver(from: string, events: NativePeerEvent[]): Promise<PeerDeliverResult[]> {
        const results: PeerDeliverResult[] = [];
        let blocked = false;
        for (const event of events) {
            if (blocked) {
                results.push({ id: event.id, accepted: false, resultJson: '', error: 'waiting for an earlier event' });
                continue;
            }
            const key = `${from}\0${event.id}`;
            this.dialedIn.add(key);
            try {
                const result = await this.native.receive(from, event);
                results.push({ id: event.id, accepted: true, resultJson: result ?? '', error: '' });
            } catch (error) {
                blocked = true;
                results.push({ id: event.id, accepted: false, resultJson: '', error: errorText(error) || 'the handler failed' });
            } finally {
                this.dialedIn.delete(key);
            }
        }
        return results;
    }

    /**
     * `PeerService.Stream`: requests for `peer` as they come, and the events
     * queued for it after `afterSeq` of `epoch` (none while this server
     * delivers them itself), with a heartbeat first and whenever nothing was
     * sent for `heartbeatMs`. Ends when `signal` aborts.
     */
    public async *stream(peer: string, afterSeq: number, epoch: string, signal: AbortSignal, options: { acceptsRequests?: boolean; heartbeatMs?: number } = {}): AsyncGenerator<PeerStreamItem> {
        const heartbeatMs = options.heartbeatMs ?? PEER_STREAM_HEARTBEAT_MS;
        const answering = options.acceptsRequests ? 1 : 0;
        let entry = this.streams.get(peer);
        if (!entry) {this.streams.set(peer, entry = { open: 0, answering: 0, requests: [] });}
        entry.open += 1;
        entry.answering += answering;
        let cursor = afterSeq;
        let cursorEpoch = epoch;
        try {
            yield { heartbeat: true };
            while (!signal.aborted) {
                let sent = false;
                while (answering && entry.requests.length > 0) {
                    yield { request: entry.requests.shift()! };
                    sent = true;
                }
                const batch = this.native.pending(peer, cursor, cursorEpoch, STREAM_BATCH);
                for (const event of batch) {
                    cursor = Math.max(cursor, event.seq);
                    cursorEpoch = event.epoch;
                    yield { event };
                    sent = true;
                }
                if (batch.length === STREAM_BATCH || (answering && entry.requests.length > 0)) {continue;}
                const woken = await this.waitForEvents(peer, signal, heartbeatMs);
                if (!woken && !sent && !signal.aborted) {yield { heartbeat: true };}
            }
        } finally {
            entry.open -= 1;
            entry.answering -= answering;
            if (entry.open === 0) {
                this.streams.delete(peer);
                // Requests that never went out fail now rather than at their timeout.
                for (const request of entry.requests) {
                    this.answers.get(request.id)?.resolve({ id: request.id, accepted: false, resultJson: '', error: `server ${peer} disconnected before the request was sent` });
                }
            }
        }
    }

    /**
     * Throws when a call names another server's identity in `to` (a different
     * server now answers at the caller's address for it); nothing in such a
     * call may be applied. An empty `to`, from a server before it, is accepted.
     */
    public addressed(to: string): void {
        this.native.addressed(to);
    }

    /** `PeerService.Ack`. */
    public ack(peer: string, upToSeq: number): void {
        this.native.ack(peer, upToSeq);
    }

    private wake(peer: string): void {
        const wakers = this.wakers.get(peer);
        if (!wakers) {return;}
        for (const wake of [...wakers]) {wake();}
    }

    /** True when an event for `peer` was queued; false after `ms` or an abort. */
    private waitForEvents(peer: string, signal: AbortSignal, ms: number): Promise<boolean> {
        return new Promise(resolve => {
            let wakers = this.wakers.get(peer);
            if (!wakers) {this.wakers.set(peer, wakers = new Set());}
            const done = (woken: boolean) => {
                clearTimeout(timer);
                signal.removeEventListener('abort', onAbort);
                wakers!.delete(onWake);
                if (wakers!.size === 0) {this.wakers.delete(peer);}
                resolve(woken);
            };
            const onWake = () => done(true);
            const onAbort = () => done(false);
            const timer = setTimeout(() => done(false), ms);
            wakers.add(onWake);
            signal.addEventListener('abort', onAbort, { once: true });
        });
    }
}
