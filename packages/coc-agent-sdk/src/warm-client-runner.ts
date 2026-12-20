/**
 * runWithWarmClient — shared warm-client turn lifecycle for SDK providers.
 *
 * Wraps a single turn in the acquire → run → release dance against a
 * {@link WarmClientRegistry}:
 *   1. Acquire a client for the key — reusing a parked/warming one when
 *      available (a warm hit), cold-starting otherwise (a cold miss).
 *   2. Run the turn with that client.
 *   3. Release it — parking the client on clean completion (`keepWarm: true`)
 *      or tearing it down on abort/error (`keepWarm: false`).
 *
 * If acquisition fails (the factory rejects — e.g. the client process won't
 * spawn), the registry rolls its entry back and this helper transparently falls
 * back to {@link WarmRunParams.coldFallback} so the turn still runs cold. This
 * is the path providers that can't stay warm rely on indirectly, and it keeps a
 * flaky warm-start from ever failing a turn outright.
 *
 * Both the Copilot and Codex providers route their warm turns through here, so
 * the warm-lifecycle bookkeeping lives in exactly one place. Each provider
 * supplies its own client factory (how to spawn/start its client) and turn body
 * (how to run a turn on it and whether the outcome is clean).
 */

import { WarmClientRegistry, makeWarmKey, type WarmClientFactory, type WarmClientHandle, type WarmClientRegistryOptions, type WarmStateChangeListener, type WarmStatus } from './warm-client-registry';
import { resolvePinnedWarmMax, resolveWarmClientTtlMs } from './warm-client-config';
import { WarmStatusBroadcaster } from './warm-status-broadcaster';
import type { PrewarmOptions } from './sdk-service-interface';

/** Outcome of a warm turn: the provider result plus whether to keep the client warm. */
export interface WarmRunOutcome<T> {
    /** The value to return to the caller. */
    result: T;
    /**
     * `true` to park the client for reuse (clean completion); `false` to tear it
     * down now (abort/interrupt/error).
     */
    keepWarm: boolean;
}

/** Minimal structured-logger shape (pino-compatible). */
interface WarmRunLogger {
    debug(obj: unknown, msg?: string): void;
}

export interface WarmRunParams<T> {
    /** The registry owning warm clients for this provider. */
    registry: WarmClientRegistry;
    /** Registry key for this turn — typically `makeWarmKey(provider, warmKey)`. */
    key: string;
    /** Creates and starts a warm client handle on a cold miss. */
    factory: WarmClientFactory;
    /** Pin the key so its parked client has no idle TTL (see `WarmPinOptions`). */
    pin?: boolean;
    /** Runs the turn with the acquired client, reporting whether to keep it warm. */
    run: (handle: WarmClientHandle, warmHit: boolean) => Promise<WarmRunOutcome<T>>;
    /** Runs the turn cold when warm acquisition fails (no registry entry left behind). */
    coldFallback: () => Promise<T>;
    /** Optional structured logger for diagnostics. */
    logger?: WarmRunLogger;
}

/**
 * Run a turn against a warm client, parking it on clean completion and tearing
 * it down on abort/error. See the module docstring for the full contract.
 */
export async function runWithWarmClient<T>(params: WarmRunParams<T>): Promise<T> {
    const { registry, key, factory, run, coldFallback, logger, pin } = params;

    let acquired;
    try {
        acquired = await registry.acquire(key, factory, pin ? { pin } : undefined);
    } catch (err) {
        // Warm cold-start failed; the registry already rolled its entry back, so
        // there is no leak. Run the turn cold so the user still gets a response.
        logger?.debug(
            { key, err: err instanceof Error ? err.message : String(err) },
            'Warm client unavailable; falling back to cold start',
        );
        return coldFallback();
    }

    let keepWarm = false;
    try {
        const outcome = await run(acquired.handle, acquired.warmHit);
        keepWarm = outcome.keepWarm;
        return outcome.result;
    } finally {
        // Park on clean completion; tear down on abort/error (keepWarm stays false
        // if `run` threw before reporting an outcome).
        await registry.release(key, { keep: keepWarm });
    }
}

/** Service-scoped warm-client lifecycle shared by provider adapters. */
export class WarmClientEngine {
    private readonly status = new WarmStatusBroadcaster();
    readonly registry: WarmClientRegistry;

    constructor(
        private readonly provider: string,
        private readonly logger: NonNullable<WarmClientRegistryOptions['logger']> & {
            warn(obj: unknown, msg?: string): void;
        },
    ) {
        this.registry = new WarmClientRegistry({
            ttlMs: resolveWarmClientTtlMs(),
            maxPinned: resolvePinnedWarmMax(),
            logger,
            onStateChange: this.status.emit,
        });
    }

    run<T>(params: Omit<WarmRunParams<T>, 'registry'>): Promise<T> {
        return runWithWarmClient({ ...params, registry: this.registry });
    }

    async prewarm(
        options: PrewarmOptions,
        isAvailable: () => Promise<{ available: boolean }>,
        factory: () => WarmClientFactory,
    ): Promise<void> {
        if (!this.registry.warmingEnabled) return;
        if (!options.warmKey) {
            this.logger.warn(
                { provider: this.provider, workingDirectory: options.workingDirectory },
                'Prewarm requested without warmKey; skipping',
            );
            return;
        }
        if (!(await isAvailable()).available) return;
        await this.registry.prewarm(makeWarmKey(this.provider, options.warmKey), factory(), { pin: options.pinWarm === true });
    }

    getStatus(warmKey?: string): WarmStatus {
        return warmKey ? this.registry.getStatus(makeWarmKey(this.provider, warmKey)) : 'cold';
    }

    subscribe(listener: WarmStateChangeListener): () => void {
        return this.status.subscribe(listener);
    }

    async dispose(): Promise<void> {
        await this.registry.evictAll();
        this.status.clear();
    }
}
