/**
 * WarmClientRegistry — keeps provider SDK client processes alive between turns.
 *
 * Background
 * ──────────
 * Historically every chat turn spun up a fresh provider SDK client (child
 * process + MCP connections), ran the turn, then tore it down. The next message
 * paid the full cold-start cost again. This registry keeps the *client process*
 * alive after a turn finishes — keyed per `(provider, scopeKey)` — for a short
 * idle TTL, so the next turn in the same warm scope can reuse a warm process.
 *
 * A fresh session is still created (or resumed) per turn on the warm client, so
 * conversation continuity (via `sdkSessionId`/resume) is unaffected; only the
 * client-process lifecycle changes here. Because a single client can create and
 * resume many sessions, model/mode/skill switches between turns do **not** force
 * a teardown — only a provider/scope change, an abort/error, or TTL expiry does.
 *
 * Provider-agnostic by design
 * ───────────────────────────
 * The registry never touches a provider client directly. It stores an opaque
 * {@link WarmClientHandle} (`{ client, stop }`) so the Copilot and Codex services
 * can share one implementation. Providers that cannot stay warm (Claude, whose
 * `query()` spawns per-turn) simply never call into the registry and fall back
 * to cold-start transparently.
 *
 * Lifecycle states per key
 * ────────────────────────
 *   - (absent)  — no warm client; next {@link acquire} cold-starts one.
 *   - warming   — a factory() call is in flight (from {@link prewarm} or a
 *                 concurrent {@link acquire}); later callers attach to it.
 *   - ready     — a handle is parked, idle TTL ticking toward teardown.
 *   - active    — one or more turns are in flight (refcounted); the idle TTL is
 *                 paused and {@link prewarm} no-ops.
 *
 * TTL semantics
 * ─────────────
 * `ttlMs <= 0` disables warming entirely: {@link prewarm} no-ops and
 * {@link release} tears the client down immediately even on clean completion.
 *
 * Pinned keys
 * ───────────
 * An {@link acquire} or {@link prewarm} with `{ pin: true }` pins the key: its
 * parked client gets no idle timer and stays up until it is evicted (abort/
 * error release, {@link evict}, {@link evictAll}). At most `maxPinned` keys are
 * pinned at once; pinning past the cap unpins the least recently pinned-used
 * key, which falls back to the normal idle TTL. CoC pins project orchestrator
 * chats so they never go cold between turns.
 *
 * Native bookkeeping
 * ──────────────────
 * The decisions (refcounts, which path an acquire takes, idle deadlines, pins,
 * status coalescing, stale starts after an eviction) run in coc-native's
 * `NativeWarmScopes` (`rust/core/src/warm_scopes.rs`). This class keeps the
 * handles, the start promises, the listener and one unref'd timer to the
 * earliest idle deadline (`Date.now()`, so fake timers drive it). Each key's
 * start carries its generation; a result for an evicted generation is stale.
 */

import { createWarmScopes, type NativeWarmScopes, type WarmStatusChange } from '@plusplusoneplusplus/coc-native';
import { DEFAULT_PINNED_WARM_MAX } from './warm-client-config';

export interface WarmClientHandle {
    /** The provider client kept alive (opaque to the registry). */
    client: unknown;
    /**
     * Stop the underlying client process. Called on eviction, TTL expiry, and
     * {@link WarmClientRegistry.evictAll}. Implementations must not throw — the
     * registry swallows rejections defensively, but a throwing `stop` still
     * risks leaking a child process.
     */
    stop(): Promise<void>;
}

/** Lazily creates and starts a warm client handle (e.g. createClient + start). */
export type WarmClientFactory = () => Promise<WarmClientHandle>;

/**
 * Externally-visible lifecycle status of a key, pushed to {@link
 * WarmClientRegistryOptions.onStateChange} on every transition. This is the
 * registry's public state vocabulary (the internal `ready` state surfaces as
 * `warm`, and an absent key surfaces as `cold`):
 *   - `warming` — a factory() call is in flight and no turn holds the key;
 *   - `warm`    — a handle is parked and idle, ready for the next acquire;
 *   - `active`  — one or more turns are in flight on the key;
 *   - `cold`    — no warm client exists for the key (absent / torn down).
 */
export type WarmStatus = 'warming' | 'warm' | 'active' | 'cold';

/**
 * Listener invoked on every key state transition. Must not throw — the registry
 * wraps the call defensively, but a misbehaving listener still risks dropping a
 * notification. Fired synchronously from the mutating call, after registry state
 * is already updated, so `isWarm`/`isActive` inside the listener are consistent
 * with `status`.
 */
export type WarmStateChangeListener = (key: string, status: WarmStatus) => void;

/** Result of {@link WarmClientRegistry.acquire}. */
export interface WarmAcquireResult {
    /** The warm (or freshly cold-started) client handle for this turn. */
    handle: WarmClientHandle;
    /**
     * `true` when the handle was reused from a parked client or an in-flight
     * warm (a warm hit); `false` when this call cold-started the client (a cold
     * miss). Callers log this as the per-turn warm-hit/cold-miss signal.
     */
    warmHit: boolean;
}

/** Minimal structured-logger shape (pino-compatible). */
interface WarmRegistryLogger {
    debug(obj: unknown, msg?: string): void;
}

export interface WarmClientRegistryOptions {
    /**
     * Idle TTL in milliseconds. After a turn releases the client cleanly, the
     * client is parked for this long before being stopped. `<= 0` disables
     * warming entirely (immediate teardown on release; {@link prewarm} no-ops).
     */
    ttlMs: number;
    /** Optional structured logger for diagnostics. */
    logger?: WarmRegistryLogger;
    /**
     * Optional listener fired on every key state transition (absent/cold →
     * warming → warm → active → cold). Used to push warm state to interested
     * observers (e.g. the SPA warm indicator via SSE). Only emitted on an actual
     * change of {@link WarmStatus}; redundant same-status mutations are coalesced.
     */
    onStateChange?: WarmStateChangeListener;
    /**
     * Maximum number of pinned keys (see {@link WarmPinOptions}). Defaults to
     * {@link DEFAULT_PINNED_WARM_MAX}. `<= 0` disables pinning: `pin` requests
     * fall back to the normal idle TTL.
     */
    maxPinned?: number;
}

/** Per-call pin request for {@link WarmClientRegistry.acquire}/{@link WarmClientRegistry.prewarm}. */
export interface WarmPinOptions {
    /** Keep this key's parked client alive with no idle TTL (subject to `maxPinned`). */
    pin?: boolean;
}

/** The client side of one key generation: its parked handle and start in flight. */
interface WarmRecord {
    readonly generation: number;
    /** Parked, ready-to-reuse handle (set once its start resolves). */
    handle?: WarmClientHandle;
    /** In-flight start, from prewarm or a cold-miss acquire. */
    warming?: Promise<WarmClientHandle>;
}

/** Longest single `setTimeout` (a longer delay fires at once in Node). */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/**
 * Separator joining `(provider, scopeKey)` into a single map key.
 */
const WARM_KEY_SEPARATOR = '\0';

/**
 * Build the registry key for a `(provider, scopeKey)` pair.
 *
 * The scope key is matched exactly (not normalized). CoC supplies the
 * conversation process id so two conversations in the same cwd do not share a
 * warm client; other hosts may choose an equivalent provider-neutral scope.
 */
export function makeWarmKey(provider: string, scopeKey?: string): string {
    return `${provider}${WARM_KEY_SEPARATOR}${scopeKey ?? ''}`;
}

/**
 * Registry of warm provider clients keyed by `(provider, scopeKey)`.
 *
 * One warm client per key (no hard cap beyond TTL). Instantiate one registry per
 * provider service (or share a singleton); the key already namespaces by
 * provider, so a single shared instance is also safe.
 */
export class WarmClientRegistry {
    private readonly scopes: NativeWarmScopes;
    private readonly records = new Map<string, WarmRecord>();
    private readonly logger?: WarmRegistryLogger;
    private readonly onStateChange?: WarmStateChangeListener;
    /** The one idle timer, armed for {@link timerAt}. */
    private timer?: ReturnType<typeof setTimeout>;
    private timerAt?: number;

    constructor(options: WarmClientRegistryOptions) {
        this.logger = options.logger;
        this.onStateChange = options.onStateChange;
        this.scopes = createWarmScopes(Number(options.ttlMs), Number(options.maxPinned ?? DEFAULT_PINNED_WARM_MAX));
    }

    /** Whether warming is enabled (TTL configured above zero). */
    get warmingEnabled(): boolean {
        return this.scopes.warmingEnabled;
    }

    /** The configured idle TTL in milliseconds. */
    get idleTtlMs(): number {
        return this.scopes.ttlMs;
    }

    /**
     * Acquire a client for an in-flight turn, reusing a warm one when possible.
     *
     * Marks the entry active (pausing its idle TTL) and:
     *   - returns the parked handle immediately on a warm hit, or
     *   - attaches to an in-flight warm (from prewarm or a concurrent acquire), or
     *   - cold-starts a new client via `factory` on a cold miss.
     *
     * The caller MUST pair every successful `acquire` with exactly one
     * {@link release}. If `factory` rejects, the entry is rolled back so no
     * registry leak remains and the rejection propagates — the caller should
     * fall back to a cold-start path.
     */
    async acquire(key: string, factory: WarmClientFactory, options?: WarmPinOptions): Promise<WarmAcquireResult> {
        const step = this.scopes.acquire(key, options?.pin === true, Date.now());
        const record = this.record(key, step.generation);
        // The key is now active whichever path resolves below; signal it
        // before any await so observers see the turn start immediately.
        this.emit(step.changes);
        this.schedule();

        if (step.path === 'hit' && record.handle) {
            return { handle: record.handle, warmHit: true };
        }

        if (step.path === 'attach' && record.warming) {
            try {
                const handle = await record.warming;
                return { handle, warmHit: true };
            } catch (err) {
                // The start we attached to failed: drop this turn's hold so the
                // key does not stay active forever, then let the caller fall back.
                this.emit(this.scopes.attachFailed(key, step.generation));
                this.forget(key, step.generation);
                throw err;
            }
        }

        // Cold miss: start the client now and park it on success.
        try {
            const warming = factory();
            record.warming = warming;
            const handle = await warming;
            if (this.scopes.coldStarted(key, step.generation)) {
                record.handle = handle;
                record.warming = undefined;
            }
            return { handle, warmHit: false };
        } catch (err) {
            // Roll back so a failed cold start leaves no orphan entry.
            if (this.records.get(key) === record) record.warming = undefined;
            this.emit(this.scopes.coldFailed(key, step.generation));
            this.forget(key, step.generation);
            throw err;
        }
    }

    /**
     * Release a turn's hold on a warm client.
     *
     * On clean completion (`keep: true`) with warming enabled, the client is
     * parked and the idle TTL (re)started. On abort/interrupt/error
     * (`keep: false`), or when warming is disabled (`ttlMs <= 0`), the client is
     * torn down immediately. When other turns are still in flight on the same
     * key, only the refcount is decremented.
     */
    async release(key: string, options: { keep: boolean }): Promise<void> {
        const step = this.scopes.release(key, options.keep, Date.now());
        this.emit(step.changes);
        if (step.action === 'park') {
            this.schedule();
            this.logger?.debug({ key, ttlMs: this.scopes.ttlMs }, 'Warm client parked; idle TTL started');
            return;
        }
        // Abort/error, warming disabled, or nothing parked: tear down now.
        if (step.action === 'evict') await this.evict(key);
    }

    /**
     * Pre-warm the client for a key without creating a session (AC-04).
     *
     * Idempotent and side-effect-light:
     *   - no-op when warming is disabled (`ttlMs <= 0`),
     *   - no-op during an active turn,
     *   - no-op (returns the in-flight warm) when already warm or warming.
     *
     * On success the client is parked with the idle TTL started, ready for the
     * next {@link acquire}. A real send arriving mid-warm will attach to the same
     * in-flight warming via {@link acquire}.
     *
     * The returned promise resolves when warming settles (success or failure);
     * callers may ignore it (fire-and-forget) or await it for idempotency.
     */
    prewarm(key: string, factory: WarmClientFactory, options?: WarmPinOptions): Promise<void> {
        const step = this.scopes.prewarm(key, options?.pin === true, Date.now());
        this.schedule(); // a pin may have moved idle deadlines
        if (step.action === 'skip') return Promise.resolve(); // disabled, active, or already warm
        const record = this.record(key, step.generation);
        if (step.action === 'await') {
            return (record.warming ?? Promise.resolve()).then(() => undefined, () => undefined);
        }

        let warming: Promise<WarmClientHandle>;
        try {
            warming = factory();
        } catch (err) {
            warming = Promise.reject(err);
        }
        record.warming = warming;
        this.emit(step.changes); // absent → warming
        return warming.then(
            (handle) => {
                const done = this.scopes.prewarmed(key, step.generation, Date.now());
                if (done.stale) {
                    // Evicted mid-warm — stop the freshly created client.
                    handle.stop().catch(() => undefined);
                    return;
                }
                record.handle = handle;
                record.warming = undefined;
                this.emit(done.changes); // warming → warm
                this.schedule();
                this.logger?.debug({ key }, 'Prewarm complete; client parked');
            },
            (err) => {
                if (this.records.get(key) === record && !record.handle) record.warming = undefined;
                this.emit(this.scopes.prewarmFailed(key, step.generation)); // warming → cold (rolled back)
                this.forget(key, step.generation);
                this.logger?.debug({ key, err: err instanceof Error ? err.message : String(err) }, 'Prewarm failed');
            },
        );
    }

    /**
     * Evict a key: cancel its idle TTL, remove the entry, and stop its client
     * (awaiting an in-flight warm first so a mid-warm eviction never leaks).
     */
    async evict(key: string): Promise<void> {
        const step = this.scopes.evict(key);
        if (step.generation == null) return;
        const record = this.records.get(key);
        if (record?.generation === step.generation) this.records.delete(key);
        this.emit(step.changes); // any → cold (entry removed)
        this.schedule();
        if (record?.generation !== step.generation) return;

        let handle = record.handle;
        if (!handle && record.warming) {
            handle = await record.warming.catch(() => undefined);
        }
        if (handle) {
            try {
                await handle.stop();
            } catch {
                /* stop() must not throw; ignore defensively */
            }
        }
    }

    /**
     * Evict every warm client. Used by the SDK service's `cleanup()`/`dispose()`
     * so no child process outlives the service.
     */
    async evictAll(): Promise<void> {
        const keys = this.scopes.keys();
        await Promise.allSettled(keys.map((key) => this.evict(key)));
    }

    /** Whether an entry (warming, ready, or active) exists for the key. */
    has(key: string): boolean {
        return this.scopes.has(key);
    }

    /** Whether a parked, ready-to-reuse handle exists for the key. */
    isWarm(key: string): boolean {
        return this.scopes.isWarm(key);
    }

    /**
     * Borrow a parked, idle warm handle for a one-off out-of-band operation
     * (e.g. history compaction) without taking a turn ref or disturbing the idle
     * TTL — the pool is left exactly as it was. Returns the first ready handle
     * whose key has no in-flight turn, or `undefined` when nothing is parked.
     *
     * Out-of-band callers (such as `compactSession`) receive a session id but no
     * warm scope key, so this scans rather than taking a key: a warm client is a
     * generic live process that can resume any session, and only idle entries are
     * returned so a borrow never collides with an in-flight turn. The caller MUST
     * NOT call `stop()` on the returned handle — it stays owned by the registry
     * and parked for its normal next {@link acquire}.
     */
    peekIdleWarmHandle(): WarmClientHandle | undefined {
        const key = this.scopes.idleKey();
        return key == null ? undefined : this.records.get(key)?.handle;
    }

    /** Whether the key is pinned (its parked client has no idle TTL). */
    isPinned(key: string): boolean {
        return this.scopes.isPinned(key);
    }

    /** Whether one or more turns are currently in flight on the key. */
    isActive(key: string): boolean {
        return this.scopes.isActive(key);
    }

    /** Number of tracked entries (warming, ready, or active). */
    size(): number {
        return this.scopes.size;
    }

    /**
     * Externally-visible {@link WarmStatus} for a key — the synchronous read side
     * of warm state, complementing the push-based {@link
     * WarmClientRegistryOptions.onStateChange}. Returns `cold` for an absent key.
     * Snapshot reads and streamed transitions come from the same native state,
     * so they never disagree.
     */
    getStatus(key: string): WarmStatus {
        return this.scopes.status(key);
    }

    /** The record for the key's current generation, new when the generation is. */
    private record(key: string, generation: number): WarmRecord {
        let record = this.records.get(key);
        if (record?.generation !== generation) {
            record = { generation };
            this.records.set(key, record);
        }
        return record;
    }

    /** Drop the generation's record once the native entry is gone. */
    private forget(key: string, generation: number): void {
        if (!this.scopes.has(key) && this.records.get(key)?.generation === generation) {
            this.records.delete(key);
        }
    }

    /**
     * Push status changes to the listener. The listener is wrapped so it can
     * never corrupt registry state or interrupt a lifecycle operation.
     */
    private emit(changes: WarmStatusChange[]): void {
        if (!this.onStateChange) return;
        for (const change of changes) {
            try {
                this.onStateChange(change.key, change.status);
            } catch {
                /* a throwing listener must never break the registry */
            }
        }
    }

    /** Keep the one idle timer armed for the earliest idle deadline. */
    private schedule(): void {
        const at = this.scopes.nextDeadline();
        if (at == null) {
            this.clearTimer();
            return;
        }
        if (this.timer !== undefined && this.timerAt === at) return;
        this.clearTimer();
        this.timerAt = at;
        const delay = Math.min(Math.max(0, at - Date.now()), MAX_TIMER_DELAY_MS);
        this.timer = setTimeout(() => {
            this.timer = undefined;
            this.timerAt = undefined;
            for (const key of this.scopes.takeDue(Date.now())) {
                this.logger?.debug({ key }, 'Warm client idle TTL expired');
                this.evict(key).catch(() => undefined);
            }
            this.schedule();
        }, delay);
        // Never let a parked warm client keep the host process alive.
        this.timer.unref?.();
    }

    private clearTimer(): void {
        if (this.timer !== undefined) {
            clearTimeout(this.timer);
            this.timer = undefined;
            this.timerAt = undefined;
        }
    }
}
