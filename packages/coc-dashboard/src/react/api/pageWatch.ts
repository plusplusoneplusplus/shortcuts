import { create, toJsonString, type MessageInitShape } from '@bufbuild/protobuf';
import { EventService, SubscriptionSchema, type Subscription, type WatchResponse } from '@plusplusoneplusplus/coc-api';
import { createRpcClient } from './rpc';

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
interface Attempt { abort: AbortController; slots: Slot[]; seamless: Set<Slot>; ready: Set<Slot> }
const servers = new Set<PageWatch>();
export const HIDDEN_WATCH_GRACE_MS = 30_000;
/**
 * How long a replaced stream stays open for its `changes` subscription. The
 * server holds back a topic's signal for up to a second after sending one
 * (CHANGES_MIN_INTERVAL_MS), so a change made just before the handoff may
 * still be on its way through the old stream; the new stream never sends it.
 */
export const CHANGES_HANDOFF_DRAIN_MS = 1_500;
let hiddenTimer: ReturnType<typeof setTimeout> | undefined;
let suspended = false;
let listening = false;
let nextId = 0;

function visibilityChanged(): void {
    clearTimeout(hiddenTimer);
    if (document.visibilityState === 'hidden') {
        hiddenTimer = setTimeout(() => {
            suspended = true;
            for (const server of servers) server.suspend();
        }, HIDDEN_WATCH_GRACE_MS);
    } else if (suspended) {
        suspended = false;
        for (const server of servers) server.schedule();
    }
}

class PageWatch {
    readonly slots = new Map<string, Slot>();
    private current?: Attempt;
    private pending?: Attempt;
    private retry?: ReturnType<typeof setTimeout>;
    private scheduled = false;
    private retryMs = 3_000;
    /** Replaced streams kept open briefly so their `changes` signals still arrive. */
    private readonly draining = new Set<Attempt>();
    constructor(readonly target: NonNullable<Target>, readonly lane: 'lists' | 'chat') {}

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
            void this.connect(slots);
        });
    }

    private async connect(slots: Slot[]): Promise<void> {
        const attempt: Attempt = { abort: new AbortController(), slots,
            seamless: new Set(slots.filter(slot => slot.source && !slot.source.abort.signal.aborted)),
            ready: new Set() };
        this.pending = attempt;
        const { abort } = attempt;
        const ids = new Map(slots.map(slot => [slot.id, slot]));
        try {
            const rpc = createRpcClient(EventService, this.target);
            for await (const response of rpc.watch({
                subscriptions: slots.map(slot => ({ id: slot.id, target: slot.target })),
            }, { signal: abort.signal })) {
                if (abort.signal.aborted) return;
                this.retryMs = 3_000;
                const slot = ids.get(response.subscriptionId);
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
                            // signals, so nothing needs re-reading.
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
                this.retry = setTimeout(() => this.schedule(), this.retryMs);
                this.retryMs = Math.min(this.retryMs * 2, 30_000);
            }
        } finally {
            abort.abort();
        }
    }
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
    }
    if (!listening && typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', visibilityChanged);
        listening = true;
        visibilityChanged();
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
            document.removeEventListener('visibilitychange', visibilityChanged);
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
