import { create, toJsonString, type MessageInitShape } from '@bufbuild/protobuf';
import { SubscriptionSchema, type Subscription, type WatchResponse } from '@plusplusoneplusplus/coc-api';
import { createRpcClient } from './rpc';
import { watchEvents } from './watchSocket';
import { remoteServerStateForApiBase, subscribeRemoteStatus, subscribeRemoteWatchRetry } from '../features/remote-shell/remoteConnectionStatus';

type Target = Parameters<typeof createRpcClient>[1];
type Event = WatchResponse['event'];
interface Reader {
    queue: Event[];
    wake?: () => void;
    disconnect?: (error: unknown) => void;
    resync?: () => void;
}
interface Slot {
    id: string;
    target: Subscription['target'];
    readers: Set<Reader>;
    source?: Attempt;
    synced?: boolean;
}
interface Attempt {
    abort: AbortController;
    slots: Slot[];
    seamless: Set<Slot>;
    ready: Set<Slot>;
    synced: Set<Slot>;
    syncedAt?: number;
    startedAt: number;
    lastResponseAt?: number;
}
const servers = new Set<PageWatch>();
export const HIDDEN_WATCH_GRACE_MS = 30_000;
export const WATCH_FIRST_RESPONSE_TIMEOUT_MS = 90_000;
/** EventService.Watch heartbeats arrive every 15 s, with 10 s allowed for a missed one. */
export const WATCH_RESPONSE_TIMEOUT_MS = 25_000;
const WATCH_FRESH_MS = 20_000;
const WATCH_HEALTHY_MS = 60_000;
const MAX_TIMEOUT_EXPONENT = 3;
/**
 * How long a replaced stream stays open for its `changes` subscription. The server holds back a topic's signal for up
 * to a second after sending one (CHANGES_MIN_INTERVAL_MS), so a change made just before the handoff may still be on
 * its way through the old stream; the new stream never sends it.
 */
export const CHANGES_HANDOFF_DRAIN_MS = 1_500;
/** Reconnect delay cap; after {@link SLOW_RETRY_AFTER} straight failures it rises to {@link SLOW_RETRY_MS}. */
export const WATCH_RETRY_CAP_MS = 30_000;
export const SLOW_RETRY_MS = 300_000;
export const SLOW_RETRY_AFTER = 6;

/** Next delay in the backoff: doubles, capped at 30 s, or 5 min after several straight failures. */
export function nextWatchRetryMs(retryMs: number, failures: number): number {
    return Math.min(retryMs * 2, failures >= SLOW_RETRY_AFTER ? SLOW_RETRY_MS : WATCH_RETRY_CAP_MS);
}

let storeListening = false;
function listenToRegistry(): void {
    if (storeListening) return;
    storeListening = true;
    subscribeRemoteStatus(() => { for (const server of servers) server.registryChanged(false); });
    subscribeRemoteWatchRetry(() => { for (const server of servers) server.registryChanged(true); });
}
let hiddenTimer: ReturnType<typeof setTimeout> | undefined;
let suspended = false;
let listening = false;
let nextId = 0;

function onlineChanged(): void {
    for (const server of servers) server.checkConnection();
}

function visibilityChanged(initial = false): void {
    clearTimeout(hiddenTimer);
    if (document.visibilityState === 'hidden') {
        hiddenTimer = setTimeout(() => {
            suspended = true;
            for (const server of servers) server.suspend();
        }, HIDDEN_WATCH_GRACE_MS);
    } else {
        const wasSuspended = suspended;
        suspended = false;
        if (!initial) for (const server of servers) {
            server.checkConnection();
            if (wasSuspended) server.schedule();
        }
    }
}
const handleVisibilityChange = () => visibilityChanged();

class PageWatch {
    readonly slots = new Map<string, Slot>();
    private current?: Attempt;
    private pending?: Attempt;
    private retry?: ReturnType<typeof setTimeout>;
    private scheduled = false;
    private retryMs = 3_000;
    private failures = 0;
    private timeouts = 0;
    /** The registry says the server is down: no attempts until it is back or the user retries. */
    private held = false;
    private forced = false;
    /** Replaced streams kept open briefly so their `changes` signals still arrive. */
    private readonly draining = new Set<Attempt>();
    constructor(readonly target: NonNullable<Target>, readonly lane: 'lists' | 'chat') {}

    registryChanged(forced: boolean): void {
        if (!this.held) return;
        if (forced) this.retryMs = 3_000;
        if (forced || remoteServerStateForApiBase(this.target.apiBase) !== 'down') {
            this.held = false;
            this.forced = forced;
            this.schedule();
        }
    }

    checkConnection(): void {
        if (this.held) return;
        const attempt = this.current ?? this.pending;
        if (this.retry === undefined && attempt) {
            const last = attempt.lastResponseAt;
            const limit = last === undefined ? this.timeoutMs(WATCH_FIRST_RESPONSE_TIMEOUT_MS) : WATCH_FRESH_MS;
            if (Date.now() - (last ?? attempt.startedAt) <= limit) return;
        }
        this.retryMs = 3_000;
        this.failures = 0;
        this.stop(new Error('Checking Watch connection'));
        this.schedule();
    }

    suspend(): void {
        if (![...this.slots.values()].some(slot => slot.target.case === 'notifications')) {
            this.stop(new Error('Page is hidden'));
            return;
        }
        for (const slot of this.slots.values()) {
            if (slot.target.case !== 'notifications') {
                slot.source = undefined;
                slot.synced = false;
                for (const reader of slot.readers) {
                    reader.queue.length = 0;
                    reader.disconnect?.(new Error('Page is hidden'));
                }
            }
        }
        this.schedule();
    }

    stop(error: unknown): void {
        clearTimeout(this.retry);
        this.retry = undefined;
        const connected = !!this.current;
        if (this.pending) {
            for (const slot of this.pending.slots) if (slot.source === this.pending) {
                slot.source = this.current?.slots.includes(slot) ? this.current : undefined;
            }
            this.pending.abort.abort();
        }
        this.current?.abort.abort();
        for (const attempt of this.draining) attempt.abort.abort();
        this.draining.clear();
        this.current = this.pending = undefined;
        for (const slot of this.slots.values()) for (const reader of slot.readers) {
            reader.queue.length = 0;
            if (connected) reader.disconnect?.(error);
        }
        for (const slot of this.slots.values()) { slot.source = undefined; slot.synced = false; }
    }

    schedule(): void {
        if (this.scheduled) return;
        this.scheduled = true;
        queueMicrotask(() => {
            this.scheduled = false;
            const slots = [...this.slots.values()].filter(slot => !suspended || slot.target.case === 'notifications');
            if (!slots.length) { this.stop(new Error('No visible subscriptions')); return; }
            if (this.current && !this.pending && this.current.slots.length === slots.length
                && slots.every(slot => this.current!.slots.includes(slot))) return;
            if (this.pending) {
                for (const slot of this.pending.slots) if (slot.source === this.pending) {
                    slot.source = this.current?.slots.includes(slot) ? this.current : undefined;
                }
                this.pending.abort.abort();
            }
            clearTimeout(this.retry);
            this.retry = undefined;
            const forced = this.forced;
            this.forced = false;
            if (!forced && !this.current && !this.held && remoteServerStateForApiBase(this.target.apiBase) === 'down') this.held = true;
            if (this.held) return;
            void this.connect(slots);
        });
    }

    private async connect(slots: Slot[]): Promise<void> {
        const attempt: Attempt = { abort: new AbortController(), slots,
            seamless: new Set(slots.filter(slot => slot.source && !slot.source.abort.signal.aborted)),
            ready: new Set(), synced: new Set(), startedAt: Date.now() };
        this.pending = attempt;
        const { abort } = attempt;
        const ids = new Map(slots.map(slot => [slot.id, slot]));
        try {
            const responses = watchEvents(this.target, {
                subscriptions: slots.map(slot => ({ id: slot.id, target: slot.target })),
            }, abort.signal)[Symbol.asyncIterator]();
            while (true) {
                const limit = attempt.lastResponseAt === undefined ? WATCH_FIRST_RESPONSE_TIMEOUT_MS : WATCH_RESPONSE_TIMEOUT_MS;
                const next = await nextWatchResponse(responses, this.timeoutMs(limit));
                if (next.done) break;
                const response = next.value;
                if (abort.signal.aborted) return;
                attempt.lastResponseAt = Date.now();
                this.retryMs = 3_000;
                this.failures = 0;
                const slot = ids.get(response.subscriptionId);
                if (slot && subscriptionSynced(slot, response.event)) attempt.synced.add(slot);
                if (response.event.case === 'heartbeat') {
                    for (const current of slots) {
                        if (current.target.case === 'notifications' || current.target.case === 'messages') {
                            attempt.synced.add(current);
                        }
                    }
                }
                if ((this.current === attempt || this.pending === attempt)
                    && slots.every(current => ![...this.slots.values()].includes(current) || attempt.synced.has(current))) {
                    attempt.syncedAt ??= attempt.lastResponseAt;
                    if (attempt.lastResponseAt - attempt.syncedAt >= WATCH_HEALTHY_MS) this.timeouts = 0;
                }
                for (const current of slot ? [slot] : response.event.case === 'heartbeat' ? slots : []) {
                    if (![...this.slots.values()].includes(current) || (suspended && current.target.case !== 'notifications')) continue;
                    if (!attempt.ready.has(current)) {
                        if (this.pending !== attempt && this.current !== attempt) continue;
                        if (current.target.case === 'chat' && attempt.seamless.has(current)) {
                            // A stream heartbeat precedes async chat snapshots. Keep
                            // the old source until this reader's authoritative state.
                            const event = response.event;
                            const initial = current.target.value.warmOnly ? 'warm_status' : 'conversation-snapshot';
                            if (event.case !== 'ended' && !(event.case === 'activity' && event.value.kind === initial)) continue;
                        }
                        attempt.ready.add(current);
                        current.source = attempt;
                    }
                    if (current.source !== attempt
                        && !(current.target.case === 'notifications' && response.event.case === 'notification')
                        // A replaced stream's held-back change signals (see CHANGES_HANDOFF_DRAIN_MS).
                        && !(current.target.case === 'changes' && response.event.case === 'changed')) continue;
                    const event = response.event;
                    // A handoff is not a disconnect/reconnect for retained readers.
                    if (event.case === 'synced') {
                        if (attempt.seamless.has(current) && current.synced && current.target.case === 'changes') {
                            // The old stream stays open long enough to deliver its held-back
                            // signals (see CHANGES_HANDOFF_DRAIN_MS).
                            continue;
                        }
                        if (attempt.seamless.has(current) && current.synced) {
                            // The old server subscription may have buffered deltas
                            // that its replacement's initial version already includes.
                            for (const reader of current.readers) reader.resync?.();
                            continue;
                        }
                        current.synced = true;
                    }
                    if (attempt.seamless.has(current) && event.case === 'heartbeat') continue;
                    for (const reader of current.readers) {
                        reader.queue.push(event);
                        reader.wake?.();
                    }
                }
                if (this.pending === attempt && slots.every(slot => ![...this.slots.values()].includes(slot) || attempt.ready.has(slot))) {
                    const previous = this.current;
                    this.current = attempt;
                    this.pending = undefined;
                    if (previous && previous.slots.some(slot => slot.target.case === 'changes' && attempt.seamless.has(slot))) {
                        this.draining.add(previous);
                        setTimeout(() => {
                            this.draining.delete(previous);
                            previous.abort.abort();
                        }, CHANGES_HANDOFF_DRAIN_MS);
                    } else {
                        previous?.abort.abort();
                    }
                }
            }
            if (!abort.signal.aborted) throw new Error('Watch response ended');
        } catch (error) {
            if (abort.signal.aborted) return;
            if (error instanceof WatchTimeoutError) this.timeouts = Math.min(this.timeouts + 1, MAX_TIMEOUT_EXPONENT);
            if (this.pending === attempt) this.pending = undefined;
            if (this.current === attempt) this.current = undefined;
            for (const slot of slots) if (slot.source === attempt || !slot.source) {
                slot.source = this.current?.slots.includes(slot) ? this.current : undefined;
                if (!slot.source) {
                    slot.synced = false;
                    for (const reader of slot.readers) reader.disconnect?.(error);
                }
            }
            if (this.slots.size) {
                if (remoteServerStateForApiBase(this.target.apiBase) === 'down') {
                    this.held = true;
                } else {
                    this.failures++;
                    this.retry = setTimeout(() => {
                        this.retry = undefined;
                        this.schedule();
                    }, this.retryMs);
                    this.retryMs = nextWatchRetryMs(this.retryMs, this.failures);
                }
            }
        } finally {
            abort.abort();
        }
    }

    private timeoutMs(base: number): number {
        // A heartbeat can precede a large snapshot, so it must not reset the longer limit after a timeout.
        return base * 2 ** this.timeouts;
    }
}

function subscriptionSynced(slot: Slot, event: Event): boolean {
    if (event.case === 'ended' || event.case === 'synced') return true;
    if (slot.target.case !== 'chat') return false;
    if (!slot.target.value.activity) return event.case === 'chat';
    const initial = slot.target.value.warmOnly ? 'warm_status' : 'conversation-snapshot';
    return event.case === 'activity' && event.value.kind === initial;
}

/** Page-local list and chat lanes per exact server/fetch scope. Handoffs briefly overlap. */
export async function* watchPageEvents(
    target: NonNullable<Target>,
    subscription: MessageInitShape<typeof SubscriptionSchema>['target'],
    signal: AbortSignal,
    disconnect?: (error: unknown) => void,
    resync?: () => void,
): AsyncGenerator<{ event: Event }> {
    if (signal.aborted) return;
    const lane = subscription?.case === 'chat' ? 'chat' : 'lists';
    let server = [...servers].find(item => item.target.apiBase === target.apiBase && item.target.fetch === target.fetch && item.lane === lane);
    if (!server) {
        server = new PageWatch(target, lane);
        servers.add(server);
        listenToRegistry();
    }
    if (!listening && typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', handleVisibilityChange);
        if (typeof window !== 'undefined') window.addEventListener('online', onlineChanged);
        listening = true;
        visibilityChanged(true);
    }
    const message = create(SubscriptionSchema, { target: subscription });
    // Chat snapshots are emitted only at subscription start, so a late reader
    // needs its own subscription even when another view watches the same chat.
    const key = lane === 'chat' ? `chat-reader-${++nextId}` : toJsonString(SubscriptionSchema, message);
    let slot = server.slots.get(key);
    if (!slot) {
        if (server.slots.size === 32) {
            console.warn('Watch subscription limit reached; using existing refresh', subscription?.case);
            disconnect?.(new Error('Watch subscription limit reached'));
            await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
            return;
        }
        const kind = message.target.case ?? 'subscription';
        const id = [...server.slots.values()].some(item => item.id === kind) ? `${kind}-${++nextId}` : kind;
        slot = { id, target: message.target, readers: new Set() };
        server.slots.set(key, slot);
    }
    const reader: Reader = { queue: [], disconnect, resync };
    slot.readers.add(reader);
    let disposed = false;
    const dispose = () => {
        if (disposed) return;
        disposed = true;
        reader.wake?.();
        signal.removeEventListener('abort', dispose);
        slot.readers.delete(reader);
        if (!slot.readers.size) {
            server.slots.delete(key);
            server.schedule();
        }
        if (!server.slots.size) {
            server.stop(new Error('No live subscribers'));
            servers.delete(server);
        }
        if (!servers.size && listening) {
            document.removeEventListener('visibilitychange', handleVisibilityChange);
            if (typeof window !== 'undefined') window.removeEventListener('online', onlineChanged);
            clearTimeout(hiddenTimer);
            suspended = false;
            listening = false;
        }
    };
    signal.addEventListener('abort', dispose, { once: true });
    server.schedule();
    try {
        while (!signal.aborted) {
            if (!reader.queue.length) await new Promise<void>(resolve => { reader.wake = resolve; });
            reader.wake = undefined;
            while (!signal.aborted && reader.queue.length) yield { event: reader.queue.shift()! };
        }
    } finally { dispose(); }
}

class WatchTimeoutError extends Error {
    constructor() { super('Watch response timed out'); }
}

async function nextWatchResponse(iterator: AsyncIterator<WatchResponse>, timeoutMs: number): Promise<IteratorResult<WatchResponse>> {
    const next = iterator.next();
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return next;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
            reject(new WatchTimeoutError());
        }, timeoutMs);
    });
    try {
        return await Promise.race([next, timeout]);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}
