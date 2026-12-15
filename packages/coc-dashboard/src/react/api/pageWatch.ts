import { create, toJsonString, type MessageInitShape } from '@bufbuild/protobuf';
import { EventService, SubscriptionSchema, type Subscription, type WatchResponse } from '@plusplusoneplusplus/coc-api';
import { createRpcClient } from './rpc';

type Target = Parameters<typeof createRpcClient>[1];
type Event = WatchResponse['event'];
interface Reader {
    queue: Event[];
    wake?: () => void;
    disconnect?: (error: unknown) => void;
}
interface Slot {
    id: string;
    target: Subscription['target'];
    readers: Set<Reader>;
}
const servers = new Set<PageWatch>();
export const HIDDEN_WATCH_GRACE_MS = 30_000;
let hiddenTimer: ReturnType<typeof setTimeout> | undefined;
let suspended = false;
let listening = false;
let nextId = 0;

function visibilityChanged(): void {
    clearTimeout(hiddenTimer);
    if (document.visibilityState === 'hidden') {
        hiddenTimer = setTimeout(() => {
            suspended = true;
            for (const server of servers) server.stop(new Error('Page is hidden'));
        }, HIDDEN_WATCH_GRACE_MS);
    } else if (suspended) {
        suspended = false;
        for (const server of servers) server.schedule();
    }
}

class PageWatch {
    readonly slots = new Map<string, Slot>();
    private abort?: AbortController;
    private retry?: ReturnType<typeof setTimeout>;
    private scheduled = false;
    private retryMs = 3_000;
    constructor(readonly target: NonNullable<Target>) {}

    stop(error: unknown): void {
        clearTimeout(this.retry);
        const connected = !!this.abort;
        this.abort?.abort();
        this.abort = undefined;
        for (const slot of this.slots.values()) for (const reader of slot.readers) {
            reader.queue.length = 0;
            if (connected) reader.disconnect?.(error);
        }
    }

    schedule(): void {
        if (this.scheduled) return;
        this.scheduled = true;
        queueMicrotask(() => {
            this.scheduled = false;
            this.stop(new Error('Live subscriptions changed'));
            if (!suspended && this.slots.size) void this.connect();
        });
    }

    private async connect(): Promise<void> {
        const abort = this.abort = new AbortController();
        const slots = [...this.slots.values()];
        const ids = new Map(slots.map(slot => [slot.id, slot]));
        try {
            const rpc = createRpcClient(EventService, this.target);
            for await (const response of rpc.watch({
                subscriptions: slots.map(slot => ({ id: slot.id, target: slot.target })),
            }, { signal: abort.signal })) {
                if (abort.signal.aborted || this.abort !== abort) return;
                this.retryMs = 3_000;
                const slot = ids.get(response.subscriptionId);
                // Stream-wide heartbeats also establish the chat's onopen.
                for (const current of slot ? [slot] : response.event.case === 'heartbeat' ? slots : []) {
                    for (const reader of current.readers) {
                        reader.queue.push(response.event);
                        reader.wake?.();
                    }
                }
            }
            if (!abort.signal.aborted) throw new Error('Watch response ended');
        } catch (error) {
            if (abort.signal.aborted || this.abort !== abort) return;
            this.stop(error);
            if (!suspended && this.slots.size) {
                this.retry = setTimeout(() => this.schedule(), this.retryMs);
                this.retryMs = Math.min(this.retryMs * 2, 30_000);
            }
        } finally {
            abort.abort();
        }
    }
}

/** One page-local transport per exact server/fetch scope; callers own only subscriptions. */
export async function* watchPageEvents(
    target: NonNullable<Target>,
    subscription: MessageInitShape<typeof SubscriptionSchema>['target'],
    signal: AbortSignal,
    disconnect?: (error: unknown) => void,
): AsyncGenerator<{ event: Event }> {
    if (signal.aborted) return;
    let server = [...servers].find(item => item.target.apiBase === target.apiBase && item.target.fetch === target.fetch);
    if (!server) {
        server = new PageWatch(target);
        servers.add(server);
    }
    if (!listening && typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', visibilityChanged);
        listening = true;
        visibilityChanged();
    }
    const message = create(SubscriptionSchema, { target: subscription });
    const key = toJsonString(SubscriptionSchema, message);
    let slot = server.slots.get(key);
    if (!slot) {
        if (server.slots.size === 32) throw new Error('A page can watch at most 32 distinct subscriptions per server');
        const kind = message.target.case ?? 'subscription';
        const id = [...server.slots.values()].some(item => item.id === kind) ? `${kind}-${++nextId}` : kind;
        slot = { id, target: message.target, readers: new Set() };
        server.slots.set(key, slot);
    }
    const reader: Reader = { queue: [], disconnect };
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
