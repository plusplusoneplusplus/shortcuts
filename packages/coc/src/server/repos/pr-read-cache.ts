/**
 * Read-through helpers for the per-PR provider caches in `pr-routes.ts`
 * (detail, reviewers, checks).
 *
 * - Coalescing: concurrent misses for the same entry share one provider call.
 *   A chat composer, the PR panel and a second chat on the same PR open at
 *   once; without this each one paid its own provider round trips.
 * - Stale-while-revalidate: an expired entry younger than
 *   {@link PR_STALE_SERVE_MS} past its expiry is answered at once and refreshed
 *   in the background, so reopening a chat never waits on the provider.
 *   Callers that need fresh data (the composer's smart poll, manual refresh)
 *   pass `force` and always wait for the provider.
 */

export interface PrReadCacheEntry {
    data: unknown;
    expiresAt: number;
    /** Lifetime this entry was stored with, when it is not the default. */
    ttlMs?: number;
    /** False: never answer from this entry once expired (it is about a moving target). */
    serveStale?: false;
    /** What the entry was read for (e.g. the head commit); a reader with another tag ignores it. */
    tag?: string;
}

/** How long past expiry an entry may still be served while it refreshes. */
export const PR_STALE_SERVE_MS = 60 * 60 * 1000;

const inflight = new Map<string, Promise<unknown>>();

/** One provider call per `key` at a time; every concurrent caller gets its result. */
export function coalescePrRead<T>(key: string, load: () => Promise<T>): Promise<T> {
    const running = inflight.get(key);
    if (running) return running as Promise<T>;
    const pending = (async () => {
        try {
            return await load();
        } finally {
            inflight.delete(key);
        }
    })();
    inflight.set(key, pending);
    return pending;
}

export interface ReadThroughOptions<T> {
    cache: Map<string, PrReadCacheEntry>;
    /** Cache key; also names the coalesced read (prefixed with `label`). */
    key: string;
    /** Log label, e.g. `pr-checks-cache`. */
    label: string;
    ttlMs: number;
    /** Lifetime chosen from the loaded result; `ttlMs` is the default. `serveStale: false` makes readers wait for the provider once it expires. */
    lifetime?: (data: T) => { ttlMs: number; serveStale?: boolean };
    /** Only an entry stored with this tag is used; any other is dropped. */
    tag?: string;
    /** Skip the cache and wait for the provider. */
    force?: boolean;
    load: () => Promise<T>;
    now?: () => number;
}

/**
 * Answer from the cache when fresh, or stale within {@link PR_STALE_SERVE_MS}
 * (refreshing in the background); otherwise wait for one shared provider read.
 * A failed read keeps the last known entry for another lifetime instead of
 * retrying on every call; a forced read still throws.
 */
export async function readThroughPrCache<T>(options: ReadThroughOptions<T>): Promise<T> {
    const { cache, key, label, ttlMs, force, load, tag } = options;
    const now = options.now ?? Date.now;
    const refresh = () => coalescePrRead(`${label}|${key}`, async () => {
        const data = await load();
        const life = options.lifetime?.(data) ?? { ttlMs };
        cache.set(key, { data, expiresAt: now() + life.ttlMs, ...(life.ttlMs !== ttlMs ? { ttlMs: life.ttlMs } : {}),
            ...(life.serveStale === false ? { serveStale: false as const } : {}), ...(tag !== undefined ? { tag } : {}) });
        console.debug(`[${label}] set key=${key}`);
        return data;
    });

    let cached = force ? undefined : cache.get(key);
    if (cached && tag !== undefined && cached.tag !== tag) cached = undefined;
    const keepOnFailure = (entry: PrReadCacheEntry, err: unknown) => {
        console.debug(`[${label}] refresh failed key=${key}, keeping last result: ${err instanceof Error ? err.message : String(err)}`);
        cache.set(key, { ...entry, expiresAt: now() + (entry.ttlMs ?? ttlMs) });
    };
    if (cached) {
        const at = now();
        if (cached.expiresAt > at) {
            console.debug(`[${label}] hit key=${key}`);
            return cached.data as T;
        }
        if (at - cached.expiresAt < PR_STALE_SERVE_MS && cached.serveStale !== false) {
            console.debug(`[${label}] stale key=${key}, refreshing in background`);
            const entry = cached;
            refresh().catch(err => keepOnFailure(entry, err));
            return cached.data as T;
        }
    }
    console.debug(`[${label}] ${force ? 'bypass' : 'miss'} key=${key}`);
    try {
        return await refresh();
    } catch (err) {
        if (!cached) throw err;
        keepOnFailure(cached, err);
        return cached.data as T;
    }
}

/** Drop in-flight bookkeeping. Exported for tests. */
export function clearPrReadInflightForTests(): void {
    inflight.clear();
}
