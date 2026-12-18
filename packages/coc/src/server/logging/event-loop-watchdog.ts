/**
 * Event-loop stall watchdog.
 *
 * The server is one Node thread: any synchronous work (a big SQLite read and
 * JSON parse, sync fs, a CPU-heavy transform) holds every other request until
 * it returns. The per-request "slow request" log cannot tell a request that
 * waited behind someone else's sync work from the one that did it.
 *
 * This watchdog ticks on a short timer. When a tick arrives late by
 * {@link EventLoopWatchdogOptions.stallMs} or more, the loop was blocked for
 * about that long, and it logs one `event loop blocked` warning naming the
 * HTTP requests that were running (in flight) or that finished during the
 * stall. Those are the suspects: sync work runs inside a request handler, and
 * a handler that blocked usually finishes before the late tick fires.
 */

import { getServerLogger } from './server-logger';
import { chargeStall, takeTickOps } from './request-phases';

export interface EventLoopWatchdogOptions {
    /** How often to tick. Default 100 ms. */
    intervalMs?: number;
    /** A tick this late (ms) counts as a stall. Default 250 ms. */
    stallMs?: number;
    /** Clock, for tests. */
    now?: () => number;
    /** Receives each stall instead of the server logger, for tests. */
    onStall?: (stall: EventLoopStall) => void;
}

export interface StallSuspect {
    /** `METHOD /path` without the query string. */
    request: string;
    /** How long it had run when the stall ended (in flight) or in total (finished). */
    ms: number;
    finished: boolean;
}

export interface EventLoopStall {
    blockedMs: number;
    suspects: StallSuspect[];
    inFlight: number;
    /**
     * The costliest native SQLite and sync fs calls since the previous tick
     * (`kind:op 120ms x3`), made by requests or by background work. Absent
     * when none were timed: the stall was JS work (JSON, transforms) or GC.
     */
    blockingOps?: string[];
}

interface Tracked {
    request: string;
    startedAt: number;
    finishedAt?: number;
}

/** Suspects listed per stall; the log line stays short. */
const MAX_SUSPECTS = 8;

const inFlight = new Set<Tracked>();
/** Requests that finished since the last tick (cleared every tick). */
let recentlyFinished: Tracked[] = [];
let clock: () => number = Date.now;

/**
 * Records a piece of work by name so a stall can name it. Returns the
 * function that ends it. Batched reads use it to name each read.
 */
export function trackWork(name: string): () => void {
    const entry: Tracked = { request: name, startedAt: clock() };
    inFlight.add(entry);
    let done = false;
    return () => {
        if (done) {return;}
        done = true;
        inFlight.delete(entry);
        entry.finishedAt = clock();
        recentlyFinished.push(entry);
    };
}

/**
 * Records an HTTP request so a stall can name it. Call once per request, as
 * the server receives it; tracking ends when the response finishes or the
 * connection closes. Cheap enough for every request.
 *
 * Connect streams (`application/connect+...`) are left out: Watch streams
 * stay open for minutes, so they would always look like the longest-running
 * suspect, and BatchReads names each of its reads through {@link trackWork}.
 */
export function trackRequest(
    req: { method?: string; url?: string; headers?: Record<string, string | string[] | undefined> },
    res: { once(event: 'close' | 'finish', fn: () => void): unknown },
): void {
    const type = req.headers?.['content-type'];
    if (typeof type === 'string' && type.startsWith('application/connect+')) {return;}
    const finish = trackWork(`${req.method ?? 'GET'} ${(req.url ?? '/').split('?')[0]}`);
    res.once('finish', finish);
    res.once('close', finish);
}

function collectSuspects(now: number, stallStart: number): StallSuspect[] {
    const suspects: StallSuspect[] = [];
    for (const entry of recentlyFinished) {
        // Finished before the stall began: it can't have caused it.
        if ((entry.finishedAt ?? now) < stallStart) {continue;}
        suspects.push({ request: entry.request, ms: (entry.finishedAt ?? now) - entry.startedAt, finished: true });
    }
    for (const entry of inFlight) {
        suspects.push({ request: entry.request, ms: now - entry.startedAt, finished: false });
    }
    // Longest first: the one holding the loop has usually run the longest.
    return suspects.sort((a, b) => b.ms - a.ms).slice(0, MAX_SUSPECTS);
}

/** Servers in this process sharing the one running watchdog. */
let users = 0;
let stopRunning: (() => void) | undefined;

/**
 * Starts the watchdog. Returns a stop function. The timer is unref'd, so it
 * never keeps the process alive. Several servers in one process (tests) share
 * one watchdog; it stops when the last one stops.
 */
export function startEventLoopWatchdog(options: EventLoopWatchdogOptions = {}): () => void {
    if (users === 0) {stopRunning = runWatchdog(options);}
    users++;
    let stopped = false;
    return () => {
        if (stopped) {return;}
        stopped = true;
        users--;
        if (users === 0) {
            stopRunning?.();
            stopRunning = undefined;
        }
    };
}

function runWatchdog(options: EventLoopWatchdogOptions): () => void {
    const intervalMs = options.intervalMs ?? 100;
    const stallMs = options.stallMs ?? 250;
    clock = options.now ?? Date.now;
    const report = options.onStall ?? ((stall: EventLoopStall) => {
        getServerLogger().warn(stall, 'event loop blocked');
    });
    let last = clock();
    const timer = setInterval(() => {
        const now = clock();
        const blockedMs = now - last - intervalMs;
        // Every request in flight waited this long (small lags too: they add up).
        if (blockedMs >= 10) {chargeStall(blockedMs);}
        const ops = takeTickOps();
        if (blockedMs >= stallMs) {
            report({
                blockedMs,
                suspects: collectSuspects(now, last),
                inFlight: inFlight.size,
                ...(ops.length ? { blockingOps: ops } : {}),
            });
        }
        recentlyFinished = [];
        last = now;
    }, intervalMs);
    timer.unref?.();
    return () => {
        clearInterval(timer);
        recentlyFinished = [];
        inFlight.clear();
        takeTickOps();
        clock = Date.now;
    };
}
