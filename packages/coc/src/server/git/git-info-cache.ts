/**
 * In-memory cache for per-workspace git-info results.
 *
 * Stale-while-revalidate policy:
 *   - Entry present and not invalidated: return cached data immediately, fresh or stale.
 *     A stale entry (age > STALE_THRESHOLD_MS) starts one background refresh; a running
 *     refresh never blocks such a caller.
 *   - Missing entry, invalidated entry, or explicit refresh: wait for git. A `staleOk`
 *     read of an invalidated entry that has data gets that data at once instead, and the
 *     running read calls the `onChanged` listeners if it finds something different.
 *   - A background refresh that finds different data calls the `onChanged` listeners
 *     (without invalidating), so open pages can update by themselves.
 *
 * A background interval (REFRESH_PERIOD_MS) proactively re-fetches only the workspaces a
 * dashboard client currently has open (the "active" set), so that those views hit the
 * fresh branch.  Workspaces nobody is viewing are not refreshed in the background; they
 * are still served lazily on demand. When no client is
 * connected (empty active set), the background tick does zero git work.
 *
 * Invalidation:  `invalidate(workspaceId)` marks an entry stale and immediately triggers
 * a fresh fetch.  Call it after any git mutation (push, pull, commit, branch switch, …).
 */

// ============================================================================
// Types
// ============================================================================

export interface GitInfoResult {
    branch: string | null;
    dirty: boolean;
    isGitRepo: boolean;
    remoteUrl: string | null;
    ahead?: number;
    behind?: number;
    /** Upstream that `ahead`/`behind` compare against; null when none is configured. */
    upstream?: string | null;
    detached?: boolean;
}

export type GitInfoCacheOutcome = 'hit' | 'miss' | 'stale' | 'invalidated' | 'inflight' | 'error-retry';

export interface GitInfoFetchValue {
    data: GitInfoResult;
    gitProcessCount: number;
    gitDurationMs: number;
    /** A completed live read that should be served with retry backoff. */
    error?: boolean;
}

export interface GitInfoCacheRead {
    data: GitInfoResult;
    outcome: GitInfoCacheOutcome;
    gitProcessCount: number;
    gitDurationMs: number;
}

interface GitInfoEntry {
    data: GitInfoResult;
    /** Epoch ms of the last successful fetch */
    lastFetchedAt: number;
    /** In-flight fetch promise, or null if idle */
    inflight: Promise<GitInfoResult> | null;
    /** True once a read has produced data for this workspace (the stub of a first fetch does not count). */
    loaded: boolean;
    /** True between explicit invalidation and the next successful fetch. */
    invalidated: boolean;
    /** Consecutive fetch failures used to calculate bounded retry backoff. */
    failureCount: number;
    /** Epoch ms before which a failed fetch returns its cached fallback. */
    retryAfter: number;
    /** Metrics for the most recently completed live fetch. */
    lastGitProcessCount: number;
    lastGitDurationMs: number;
    /**
     * A `staleOk` caller got this entry's old data while it was invalidated, so
     * the read that ends the invalidation tells the `onChanged` listeners when
     * it finds something different.
     */
    servedStale?: boolean;
}

// ============================================================================
// Constants
// ============================================================================

export const REFRESH_PERIOD_MS = 300_000;
export const STALE_THRESHOLD_MS = 600_000;
export const ERROR_BACKOFF_BASE_MS = 30_000;
export const ERROR_BACKOFF_MAX_MS = 300_000;

const BACKGROUND_CONCURRENCY = 4;
/** Most git reads running at once over the whole server, whoever asked. */
export const GIT_READ_CONCURRENCY = 4;

function sameGitInfo(a: GitInfoResult, b: GitInfoResult): boolean {
    return a.branch === b.branch
        && a.dirty === b.dirty
        && a.isGitRepo === b.isGitRepo
        && a.remoteUrl === b.remoteUrl
        && (a.ahead ?? 0) === (b.ahead ?? 0)
        && (a.behind ?? 0) === (b.behind ?? 0)
        && (a.upstream ?? null) === (b.upstream ?? null)
        && (a.detached ?? false) === (b.detached ?? false);
}

// ============================================================================
// GitInfoCacheService
// ============================================================================

/**
 * Per-workspace git-info cache with background refresh and invalidation.
 *
 * Lifecycle:
 *   1. `start(fetchFn, getActiveWorkspaceIds)` — begin background refresh; call once after server start.
 *   2. `getOrFetch(workspaceId)` — serve requests (stale-then-wait).
 *   3. `invalidate(workspaceId)` — called on any git mutation (hooks into broadcastGitChanged).
 *   4. `dispose()` — stop background timer; call during server shutdown.
 */
export class GitInfoCacheService {
    private entries = new Map<string, GitInfoEntry>();
    private refreshReads = new Map<string, Promise<GitInfoCacheRead>>();
    private timer: ReturnType<typeof setInterval> | null = null;
    private fetchFn: ((workspaceId: string) => Promise<GitInfoResult | GitInfoFetchValue>) | null = null;
    private getActiveWorkspaceIds: (() => string[]) | null = null;
    private changeListeners: Array<(workspaceId: string) => void> = [];
    private activeReads = 0;
    private readQueue: Array<{ high: boolean; resolve: () => void }> = [];
    private promotions = new Map<string, () => void>();
    /** Workspaces whose read is running right now. */
    private running = new Set<string>();
    /** Workspaces invalidated while their read was running. */
    private rerun = new Set<string>();

    constructor(private readonly readConcurrency = GIT_READ_CONCURRENCY) {}

    // ──────────────────────────────────────────────────────────────────────────
    // Lifecycle
    // ──────────────────────────────────────────────────────────────────────────

    /**
     * Start the background refresh interval.
     *
     * @param fetchFn               Async function that fetches git-info for one workspace by ID.
     * @param getActiveWorkspaceIds Source of the workspace ids a dashboard client currently has
     *                              open. The background job refreshes only these; an empty result
     *                              means the tick performs no git work.
     */
    start(
        fetchFn: (workspaceId: string) => Promise<GitInfoResult | GitInfoFetchValue>,
        getActiveWorkspaceIds: () => string[],
    ): void {
        this.fetchFn = fetchFn;
        this.getActiveWorkspaceIds = getActiveWorkspaceIds;
        this.timer = setInterval(() => { this.refreshAll().catch(() => { /* best-effort */ }); }, REFRESH_PERIOD_MS);
        // Don't prevent Node.js from exiting cleanly
        if ((this.timer as any).unref) (this.timer as any).unref();
    }

    /** Stop background refresh and clear all cached entries. */
    dispose(): void {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
        this.entries.clear();
        this.changeListeners = [];
        this.fetchFn = null;
        this.getActiveWorkspaceIds = null;
    }

    /**
     * Register a listener called when a background refresh finds data that differs from
     * what was cached. It must not invalidate this cache.
     */
    onChanged(listener: (workspaceId: string) => void): void {
        this.changeListeners.push(listener);
    }

    /** Drop all cached entries without stopping the background refresh. Used by tests. */
    clear(): void {
        this.entries.clear();
    }

    // ──────────────────────────────────────────────────────────────────────────
    // Public API
    // ──────────────────────────────────────────────────────────────────────────

    /**
     * Mark a workspace's entry as stale and immediately kick off a fresh fetch.
     * Called after any git mutation event for the given workspace.
     */
    invalidate(workspaceId: string): void {
        const entry = this.entries.get(workspaceId);
        if (entry) {
            this.entries.set(workspaceId, {
                ...entry,
                lastFetchedAt: 0,
                invalidated: true,
                retryAfter: 0,
                failureCount: 0,
            });
        }
        if (this.running.has(workspaceId)) { this.rerun.add(workspaceId); }
        // Fire-and-forget — best effort re-warm; errors are swallowed
        this.triggerFetch(workspaceId).catch(() => { /* best-effort */ });
    }

    /**
     * Return git-info for a workspace, applying the stale-while-revalidate policy.
     *
     * - Entry present and not invalidated: return it at once; when stale, refresh in the background.
     * - Missing or invalidated: wait for git.
     */
    async getOrFetch(workspaceId: string, refresh = false): Promise<GitInfoResult> {
        return (await this.getOrFetchWithOutcome(workspaceId, refresh)).data;
    }

    /** Return git-info together with cache and subprocess observability metadata. */
    async getOrFetchWithOutcome(workspaceId: string, refresh = false, options: { staleOk?: boolean } = {}): Promise<GitInfoCacheRead> {
        if (refresh) {
            const pending = this.refreshReads.get(workspaceId);
            if (pending) { return pending; }
            const read = (async () => {
                // A manual read starts after any earlier status read, bypassing
                // both the freshness window and failure backoff.
                this.promote(workspaceId);
                await this.entries.get(workspaceId)?.inflight;
                const data = await this.triggerFetch(workspaceId, false, true);
                const completed = this.entries.get(workspaceId);
                if (completed?.failureCount) { throw new Error('Could not read Git status.'); }
                return this.buildRead(data, 'invalidated', completed, true);
            })().finally(() => { this.refreshReads.delete(workspaceId); });
            this.refreshReads.set(workspaceId, read);
            return read;
        }
        const entry = this.entries.get(workspaceId);

        if (!entry) {
            const data = await this.triggerFetch(workspaceId, false, true);
            const completed = this.entries.get(workspaceId);
            return this.buildRead(data, completed?.failureCount ? 'error-retry' : 'miss', completed, true);
        }

        if (options.staleOk && entry.loaded && entry.invalidated && entry.failureCount === 0) {
            // List views: show the last status now; the read below says when it changed.
            if (!entry.inflight) {this.triggerFetch(workspaceId).catch(() => { /* best-effort */ });}
            const current = this.entries.get(workspaceId);
            if (current) {current.servedStale = true;}
            return this.buildRead(entry.data, 'stale', entry, false);
        }

        if (!entry.loaded || entry.invalidated) {
            if (entry.inflight) {
                this.promote(workspaceId);
                const data = await entry.inflight;
                return this.buildRead(data, entry.invalidated ? 'invalidated' : 'inflight', this.entries.get(workspaceId), false);
            }
            if (!entry.invalidated && entry.retryAfter > Date.now()) {
                return this.buildRead(entry.data, 'error-retry', entry, false);
            }
            const data = await this.triggerFetch(workspaceId, false, true);
            const completed = this.entries.get(workspaceId);
            const outcome: GitInfoCacheOutcome = entry.invalidated ? 'invalidated' : completed?.failureCount ? 'error-retry' : 'miss';
            return this.buildRead(data, outcome, completed, true);
        }

        if (entry.retryAfter > Date.now()) {
            return this.buildRead(entry.data, 'error-retry', entry, false);
        }

        if (Date.now() - entry.lastFetchedAt <= STALE_THRESHOLD_MS) {
            return this.buildRead(entry.data, 'hit', entry, false);
        }

        if (!entry.inflight) {
            this.triggerFetch(workspaceId, true).catch(() => { /* best-effort */ });
        }
        return this.buildRead(entry.data, entry.failureCount > 0 ? 'error-retry' : 'stale', entry, false);
    }

    // ──────────────────────────────────────────────────────────────────────────
    // Internals
    // ──────────────────────────────────────────────────────────────────────────

    /**
     * Background job: re-fetch only the currently-active workspaces, at most CONCURRENCY
     * at a time. When the active set is empty (no connected client), this is a no-op.
     */
    private async refreshAll(): Promise<void> {
        if (!this.getActiveWorkspaceIds) return;
        const ids = this.getActiveWorkspaceIds();
        for (let i = 0; i < ids.length; i += BACKGROUND_CONCURRENCY) {
            const batch = ids.slice(i, i + BACKGROUND_CONCURRENCY);
            await Promise.all(batch.map((id: string) => this.triggerFetch(id, true).catch(() => { /* per-workspace errors are non-fatal */ })));
        }
    }

    /**
     * Start (or return the existing) in-flight fetch for a workspace.
     * Resolves when the fetch completes; updates the entry. `high` marks a read somebody
     * waits for: it goes ahead of queued background reads.
     *
     * An invalidate() that arrives while the read is running means the read may have
     * looked at the repo before the change, so it is run once more and only that second
     * result is stored. Everybody waiting on this promise gets the second result.
     */
    private triggerFetch(workspaceId: string, notifyOnChange = false, high = false): Promise<GitInfoResult> {
        const fetchFn = this.fetchFn;
        if (!fetchFn) {
            return Promise.reject(new Error('GitInfoCacheService not started'));
        }

        const existing = this.entries.get(workspaceId);

        // Reuse existing in-flight promise to avoid duplicate fetches
        if (existing?.inflight) {
            if (high) { this.promote(workspaceId); }
            return existing.inflight;
        }

        const stub: GitInfoResult = { branch: null, dirty: false, isGitRepo: false, remoteUrl: null };
        const inflight = (async (): Promise<GitInfoResult> => {
            let priority = high;
            for (;;) {
                this.rerun.delete(workspaceId);
                const startedAt = Date.now();
                let value: GitInfoResult | GitInfoFetchValue | undefined;
                try {
                    value = await this.limited(workspaceId, () => {
                        this.running.add(workspaceId);
                        return fetchFn(workspaceId);
                    }, priority);
                } catch {
                    value = undefined;
                } finally {
                    this.running.delete(workspaceId);
                }
                if (this.rerun.has(workspaceId)) {
                    priority = true;
                    continue;
                }
                return this.storeResult(workspaceId, value, startedAt, notifyOnChange, stub);
            }
        })();

        this.entries.set(workspaceId, {
            data: existing?.data ?? stub,
            lastFetchedAt: existing?.lastFetchedAt ?? 0,
            inflight,
            loaded: existing?.loaded ?? false,
            invalidated: existing?.invalidated ?? false,
            failureCount: existing?.failureCount ?? 0,
            retryAfter: existing?.retryAfter ?? 0,
            lastGitProcessCount: 0,
            lastGitDurationMs: 0,
        });

        return inflight;
    }

    /** Store the outcome of a read; `value` is undefined when the read threw. */
    private storeResult(
        workspaceId: string,
        value: GitInfoResult | GitInfoFetchValue | undefined,
        startedAt: number,
        notifyOnChange: boolean,
        stub: GitInfoResult,
    ): GitInfoResult {
        const previous = this.entries.get(workspaceId);
        const wrapped = value !== undefined && 'data' in value && 'gitProcessCount' in value;
        const fetched = value === undefined ? undefined : wrapped ? (value as GitInfoFetchValue).data : value as GitInfoResult;
        const failed = value === undefined || (wrapped && (value as GitInfoFetchValue).error === true);

        if (failed) {
            // A failed read keeps the last good data; only a first read stores what it got.
            const data = previous?.loaded ? previous.data : fetched ?? stub;
            const failureCount = (previous?.failureCount ?? 0) + 1;
            const backoffMs = Math.min(ERROR_BACKOFF_MAX_MS, ERROR_BACKOFF_BASE_MS * (2 ** (failureCount - 1)));
            const metrics = wrapped ? value as GitInfoFetchValue : undefined;
            this.entries.set(workspaceId, {
                data,
                lastFetchedAt: 0,
                inflight: null,
                loaded: previous?.loaded === true || fetched !== undefined,
                invalidated: false,
                failureCount,
                retryAfter: Date.now() + backoffMs,
                lastGitProcessCount: metrics?.gitProcessCount ?? 0,
                lastGitDurationMs: metrics?.gitDurationMs ?? Math.max(0, Date.now() - startedAt),
            });
            return data;
        }

        const data = fetched as GitInfoResult;
        const metrics = wrapped ? value as GitInfoFetchValue : undefined;
        this.entries.set(workspaceId, {
            data,
            lastFetchedAt: Date.now(),
            inflight: null,
            loaded: true,
            invalidated: false,
            failureCount: 0,
            retryAfter: 0,
            lastGitProcessCount: metrics?.gitProcessCount ?? 0,
            lastGitDurationMs: metrics?.gitDurationMs ?? Math.max(0, Date.now() - startedAt),
        });
        const announce = (notifyOnChange && !previous?.invalidated) || previous?.servedStale === true;
        if (announce && previous?.loaded && !sameGitInfo(previous.data, data)) {
            this.notifyChanged(workspaceId);
        }
        return data;
    }

    private notifyChanged(workspaceId: string): void {
        for (const listener of this.changeListeners) {
            try { listener(workspaceId); } catch { /* listener errors are non-fatal */ }
        }
    }

    /** Move a queued read of this workspace ahead of the background reads. */
    private promote(workspaceId: string): void {
        this.promotions.get(workspaceId)?.();
    }

    private queueIndexFor(high: boolean): number {
        if (!high) { return this.readQueue.length; }
        let i = 0;
        while (i < this.readQueue.length && this.readQueue[i].high) { i++; }
        return i;
    }

    /** Run a git read once one of the server-wide slots is free; waited-for reads go first. */
    private async limited<T>(workspaceId: string, run: () => Promise<T>, high: boolean): Promise<T> {
        if (this.activeReads >= this.readConcurrency) {
            await new Promise<void>(resolve => {
                const item = { high, resolve: () => { this.promotions.delete(workspaceId); resolve(); } };
                this.readQueue.splice(this.queueIndexFor(high), 0, item);
                this.promotions.set(workspaceId, () => {
                    const at = this.readQueue.indexOf(item);
                    if (at < 0 || item.high) { return; }
                    this.readQueue.splice(at, 1);
                    item.high = true;
                    this.readQueue.splice(this.queueIndexFor(true), 0, item);
                });
            });
        } else {
            this.activeReads++;
        }
        try {
            return await run();
        } finally {
            const next = this.readQueue.shift();
            if (next) { next.resolve(); } else { this.activeReads--; }
        }
    }

    private buildRead(
        data: GitInfoResult,
        outcome: GitInfoCacheOutcome,
        entry: GitInfoEntry | undefined,
        includeLiveMetrics: boolean,
    ): GitInfoCacheRead {
        return {
            data,
            outcome,
            gitProcessCount: includeLiveMetrics ? entry?.lastGitProcessCount ?? 0 : 0,
            gitDurationMs: includeLiveMetrics ? entry?.lastGitDurationMs ?? 0 : 0,
        };
    }
}

// ============================================================================
// Singleton
// ============================================================================

export const gitInfoCache = new GitInfoCacheService();
