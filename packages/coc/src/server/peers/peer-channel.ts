/**
 * This server's end of the server-to-server event channel. The Rust side
 * (`coc-native`, `peer_channel`) keeps the outbox, the order and the retries,
 * and holds the links to peers this server can dial. This class adds the
 * handler registry that features use and the logic behind `PeerService`
 * (`rpc/peer-service.ts`) for peers that dial in.
 *
 * Features call `send(peer, type, payload)` to queue an event for another
 * server (named by its server identity) and `on(type, handler)` to handle the
 * types they understand. Delivery is at least once and in send order per
 * peer; repeats are dropped by sender and id before a handler runs.
 */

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
    send(peer: string, type: string, payloadJson: string, coalesceKey?: string | null): string;
    request(peer: string, type: string, payloadJson: string, timeoutMs: number): Promise<string | null>;
    setPeers(peers: NativePeer[]): void;
    pending(peer: string, afterSeq: number, limit: number): NativePeerEvent[];
    ack(peer: string, upToSeq: number): void;
    seen(sender: string, id: string): { result?: string | null } | null;
    markSeen(sender: string, id: string, result?: string | null): void;
    dead(limit: number): NativeDeadPeerEvent[];
    status(): NativePeerLink[];
    close(): void;
}

/** How often a stream with nothing to send beats. */
export const PEER_STREAM_HEARTBEAT_MS = 15_000;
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
    private readonly unknownTypes = new Set<string>();
    /** Delivered events still running, so a repeat that arrives meanwhile waits for the same run. */
    private readonly running = new Map<string, Promise<string | undefined>>();
    private native!: PeerChannelNative;

    /** `native` is for tests; the server opens the Rust end at `<dataDir>/peer-channel.db`. */
    public constructor(public readonly identity: string, dataDir: string | null, native?: (onEvent: (inbound: NativePeerInbound) => void, onGivenUp: (events: NativeDeadPeerEvent[]) => void) => PeerChannelNative) {
        const onEvent = (inbound: NativePeerInbound) => { void this.onNativeEvent(inbound); };
        const onGivenUp = (events: NativeDeadPeerEvent[]) => {
            for (const e of events) {
                getServerLogger().child({ component: 'peer-channel' }).warn({ peer: e.peer, id: e.id, type: e.type, reason: e.reason }, 'Gave up delivering an event');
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

    /**
     * Queue `payload` as a `type` event for server `peer`; returns its id.
     * With `coalesceKey`, an undelivered event with the same key stands for
     * this one (use it for "something changed" signals).
     */
    public send(peer: string, type: string, payload: unknown, options: { coalesceKey?: string } = {}): string {
        const id = this.native.send(peer, type, JSON.stringify(payload ?? null), options.coalesceKey ?? null);
        this.wake(peer);
        return id;
    }

    /**
     * Send one event straight to a peer this server can dial and resolve with
     * its handler's answer. Not queued. A rejection after a timeout or a
     * transport failure means the event may or may not have been handled.
     */
    public async request<T = unknown>(peer: string, type: string, payload: unknown, timeoutMs = 30_000): Promise<T | undefined> {
        const result = await this.native.request(peer, type, JSON.stringify(payload ?? null), timeoutMs);
        return (result === null || result === undefined ? undefined : parse(result)) as T | undefined;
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
        const result = await handler({ id: event.id, type: event.type, payload: parse(event.payloadJson), from: sender, createdAt: event.createdAt });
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
            const seen = this.native.seen(from, event.id);
            if (seen) {
                results.push({ id: event.id, accepted: true, resultJson: seen.result ?? '', error: '' });
                continue;
            }
            try {
                const key = `${from}\u0000${event.id}`;
                let run = this.running.get(key);
                if (!run) {
                    run = this.dispatch(from, event).then(result => {
                        this.native.markSeen(from, event.id, result ?? null);
                        return result;
                    }).finally(() => this.running.delete(key));
                    this.running.set(key, run);
                }
                const result = await run;
                results.push({ id: event.id, accepted: true, resultJson: result ?? '', error: '' });
            } catch (error) {
                blocked = true;
                results.push({ id: event.id, accepted: false, resultJson: '', error: errorText(error) || 'the handler failed' });
            }
        }
        return results;
    }

    /**
     * `PeerService.Stream`: the events queued for `peer` after `afterSeq`,
     * then each new one, with a heartbeat first and whenever nothing was sent
     * for `heartbeatMs`. Ends when `signal` aborts.
     */
    public async *stream(peer: string, afterSeq: number, signal: AbortSignal, heartbeatMs = PEER_STREAM_HEARTBEAT_MS): AsyncGenerator<{ heartbeat: true } | { event: NativePeerEvent }> {
        let cursor = afterSeq;
        yield { heartbeat: true };
        while (!signal.aborted) {
            const batch = this.native.pending(peer, cursor, STREAM_BATCH);
            for (const event of batch) {
                cursor = Math.max(cursor, event.seq);
                yield { event };
            }
            if (batch.length === STREAM_BATCH) {continue;}
            const woken = await this.waitForEvents(peer, signal, heartbeatMs);
            if (!woken && !signal.aborted) {yield { heartbeat: true };}
        }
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
