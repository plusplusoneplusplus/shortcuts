/**
 * Change signals for the RPC watch streams (EventService.Watch chats and
 * projects subscriptions). The streams used to re-list every 1-2 s per open
 * stream whether or not anything changed; with a feed they re-list only after
 * a change on their topic (no more often than their old interval), plus a slow
 * safety resync.
 *
 * The server feeds it from the same events it broadcasts on /ws (process
 * added/updated/removed, project and server topology), see {@link observeServerMessage}.
 */

export type ChangeTopic = 'chats' | 'projects';

export interface ChangeFeed {
    /** Signal a change of the topics. */
    notify(...topics: ChangeTopic[]): void;
    /** Bumped on every change of the topic. */
    version(topic: ChangeTopic): number;
    /**
     * Resolves true once the topic's version passes `since` (at once if it
     * already has), false after `timeoutMs` or on abort.
     */
    wait(topic: ChangeTopic, since: number, signal: AbortSignal, timeoutMs: number): Promise<boolean>;
}

export class ServerChangeFeed implements ChangeFeed {
    private readonly versions = new Map<ChangeTopic, number>();
    private readonly waiters = new Map<ChangeTopic, Set<() => void>>();

    version(topic: ChangeTopic): number {
        return this.versions.get(topic) ?? 0;
    }

    notify(...topics: ChangeTopic[]): void {
        for (const topic of topics) {
            this.versions.set(topic, this.version(topic) + 1);
            const waiting = this.waiters.get(topic);
            if (!waiting) continue;
            this.waiters.delete(topic);
            for (const wake of waiting) wake();
        }
    }

    wait(topic: ChangeTopic, since: number, signal: AbortSignal, timeoutMs: number): Promise<boolean> {
        if (this.version(topic) > since) return Promise.resolve(true);
        if (signal.aborted) return Promise.resolve(false);
        return new Promise(resolve => {
            let set = this.waiters.get(topic);
            if (!set) {
                set = new Set();
                this.waiters.set(topic, set);
            }
            const waiting = set;
            const finish = (changed: boolean) => {
                clearTimeout(timer);
                signal.removeEventListener('abort', onAbort);
                waiting.delete(wake);
                resolve(changed);
            };
            const wake = () => finish(true);
            const onAbort = () => finish(false);
            const timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
            timer.unref?.();
            waiting.add(wake);
            signal.addEventListener('abort', onAbort, { once: true });
        });
    }
}

/** The topics a /ws server message changes, if any. */
export function topicsOfServerMessage(message: { type: string }): ChangeTopic[] {
    switch (message.type) {
        case 'process-added':
        case 'process-updated':
        case 'process-removed':
        case 'processes-cleared':
        case 'data-wiped':
        case 'data-imported':
        // A project's updated_at and needs_you_count come from its chats.
            return ['chats', 'projects'];
        case 'workspace-topology-changed':
        case 'server-topology-changed':
            return ['chats', 'projects'];
        case 'project-order-changed':
            return ['projects'];
        default:
            return [];
    }
}

/** RPC names that only read; every other unary method counts as a write. */
// reportActiveRepo only records which repo a dashboard has open.
const READ_METHOD = /^(get|list|search|watch|preview|resolve|read|count|check|report)/;

/**
 * `impl` with every unary write RPC (by name, see {@link READ_METHOD}) signalling
 * `topics` once it succeeds. Chat pins, folders, read state and PR bindings live
 * outside the process store, so their writes reach no process broadcast.
 * Streaming methods are left as they are.
 */
export function notifyOnWrites<T extends object>(impl: T, feed: ChangeFeed | undefined, topics: ChangeTopic[]): T {
    if (!feed) return impl;
    const wrapped: Record<string, unknown> = { ...(impl as Record<string, unknown>) };
    for (const [name, method] of Object.entries(impl)) {
        if (typeof method !== 'function' || READ_METHOD.test(name)) continue;
        if (Object.prototype.toString.call(method) === '[object AsyncGeneratorFunction]') continue;
        wrapped[name] = async (...args: unknown[]) => {
            const result = await (method as (...a: unknown[]) => unknown).apply(impl, args);
            feed.notify(...topics);
            return result;
        };
    }
    return wrapped as T;
}

export interface WatchPacing {
    /** Least time between two reads (the stream's old poll interval). */
    minIntervalMs: number;
    /** Most time between two reads even when nothing was signalled. */
    resyncMs: number;
    /** Most time to wait before returning, so the stream can send heartbeats. */
    idleMs: number;
}

/** Default safety resync for feed-driven watches. */
export const WATCH_RESYNC_MS = 60_000;

/**
 * State of one watch stream between reads: the topic version it last read
 * at and when. Call {@link WatchReads.read} right before each read.
 */
export class WatchReads {
    private seen = 0;
    private readAt = Date.now();

    constructor(
        private readonly feed: ChangeFeed | undefined,
        private readonly topic: ChangeTopic,
        private readonly pacing: WatchPacing,
    ) {
        this.seen = feed?.version(topic) ?? 0;
    }

    /** Note a read starting now; changes from here on trigger the next one. */
    read(): void {
        this.seen = this.feed?.version(this.topic) ?? 0;
        this.readAt = Date.now();
    }

    /**
     * Wait for the next read. Without a feed: the old fixed interval, always
     * true. With one: true once the topic changed (no sooner than
     * minIntervalMs after the last read) or the resync is due; false when it
     * returns for a heartbeat check or on abort.
     */
    async next(signal: AbortSignal): Promise<boolean> {
        const { minIntervalMs, resyncMs, idleMs } = this.pacing;
        const gap = this.readAt + minIntervalMs - Date.now();
        if (gap > 0) await delay(gap, signal);
        if (signal.aborted) return false;
        if (!this.feed) return true;
        const resyncIn = this.readAt + resyncMs - Date.now();
        if (resyncIn <= 0) return true;
        const changed = await this.feed.wait(this.topic, this.seen, signal, Math.min(resyncIn, idleMs));
        if (signal.aborted) return false;
        return changed || Date.now() >= this.readAt + resyncMs;
    }
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise(resolve => {
        if (signal.aborted) return resolve();
        const timer = setTimeout(done, ms);
        function done() {
            clearTimeout(timer);
            signal.removeEventListener('abort', done);
            resolve();
        }
        signal.addEventListener('abort', done, { once: true });
    });
}
