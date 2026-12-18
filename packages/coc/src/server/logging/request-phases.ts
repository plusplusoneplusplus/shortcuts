/**
 * Where a slow request's time went.
 *
 * The server is one Node thread, so a slow read is slow for one of three
 * reasons: its own synchronous work (native SQLite calls, sync fs), its own
 * JS work (JSON, transforms), or waiting while *something else* held the
 * thread. Each RPC (and each read in a BatchReads call) runs with its own
 * {@link RequestPhases} in an AsyncLocalStorage; native SQLite calls and sync
 * fs calls made inside it add their time, and the event-loop watchdog adds
 * every stall that happened while it was in flight. The slow-request log
 * prints the split ({@link phaseSummary}).
 */

import { AsyncLocalStorage } from 'async_hooks';
import { createRequire, syncBuiltinESMExports } from 'module';
import { setNativeCallObserver } from '@plusplusoneplusplus/coc-native';

interface OpTime { ms: number; n: number }

export interface RequestPhases {
    /** Time in native SQLite (and other native store) calls, by `kind op`. */
    sqliteMs: number;
    sqliteCalls: number;
    ops: Map<string, OpTime>;
    /** Time in synchronous fs calls, by function name. */
    fsSyncMs: number;
    fsSyncCalls: number;
    fsOps: Map<string, OpTime>;
    /** Event-loop stalls (any cause) seen while this request was in flight. */
    stalledMs: number;
}

const storage = new AsyncLocalStorage<RequestPhases>();
/** Requests in flight, so the watchdog can charge each stall to them. */
const active = new Set<RequestPhases>();

function newPhases(): RequestPhases {
    return { sqliteMs: 0, sqliteCalls: 0, ops: new Map(), fsSyncMs: 0, fsSyncCalls: 0, fsOps: new Map(), stalledMs: 0 };
}

function add(map: Map<string, OpTime>, key: string, ms: number): void {
    const entry = map.get(key);
    if (entry) { entry.ms += ms; entry.n++; } else { map.set(key, { ms, n: 1 }); }
}

/** Runs `work` with its own phases; `phases` is filled while it (and its async continuations) run. */
export function runWithPhases<T>(work: (phases: RequestPhases) => T): T {
    const phases = newPhases();
    active.add(phases);
    let result: T;
    try {
        result = storage.run(phases, () => work(phases));
    } catch (err) {
        active.delete(phases);
        throw err;
    }
    return result;
}

/** Stops charging stalls to `phases` (the request finished). */
export function endPhases(phases: RequestPhases): void {
    active.delete(phases);
}

/** Runs async `work` with its own phases and resolves with both. */
export async function measurePhases<T>(work: () => Promise<T>): Promise<{ result: T; phases: RequestPhases }> {
    let phases: RequestPhases | undefined;
    try {
        const result = await runWithPhases(p => { phases = p; return work(); });
        return { result, phases: phases! };
    } finally {
        if (phases) {endPhases(phases);}
    }
}

/**
 * Blocking ops since the last watchdog tick, whether or not a request made
 * them. A stall with no request in flight (background jobs, timers, watchers)
 * still shows which SQLite and sync fs calls held the thread.
 */
let tickOps = new Map<string, OpTime>();
/** Distinct op names kept per tick; the rest are folded into `other`. */
const MAX_TICK_OPS = 200;

function addTickOp(key: string, ms: number): void {
    if (tickOps.size >= MAX_TICK_OPS && !tickOps.has(key)) {key = 'other';}
    add(tickOps, key, ms);
}

/**
 * Returns the costliest blocking ops since the last call (as `op 12ms x3`) and
 * starts a new tick. The watchdog calls it every tick and logs the result with
 * a stall.
 */
export function takeTickOps(count = 5): string[] {
    const ops = tickOps;
    tickOps = new Map();
    return ops.size ? top(ops, count) : [];
}

/** Called by the watchdog for every late tick: each request in flight waited that long. */
export function chargeStall(ms: number): void {
    for (const phases of active) {phases.stalledMs += ms;}
}

const round = (ms: number) => Math.round(ms);

function top(map: Map<string, OpTime>, count: number): string[] {
    return [...map.entries()]
        .sort((a, b) => b[1].ms - a[1].ms)
        .slice(0, count)
        .map(([op, t]) => `${op} ${round(t.ms)}ms x${t.n}`);
}

/**
 * The log fields for a finished request: SQLite and sync fs time (the request's
 * own blocking work), the stalls it sat through, and `otherMs`, the rest:
 * its own JS work plus waiting on async I/O and other requests' non-blocking work.
 */
export function phaseSummary(phases: RequestPhases, durationMs: number): Record<string, unknown> {
    const own = phases.sqliteMs + phases.fsSyncMs;
    // A stall this request caused is its own SQLite/fs time, not waiting.
    const waitedMs = Math.max(0, phases.stalledMs - own);
    return {
        sqliteMs: round(phases.sqliteMs),
        sqliteCalls: phases.sqliteCalls,
        ...(phases.ops.size ? { topSqlite: top(phases.ops, 3) } : {}),
        fsSyncMs: round(phases.fsSyncMs),
        fsSyncCalls: phases.fsSyncCalls,
        ...(phases.fsOps.size ? { topFs: top(phases.fsOps, 3) } : {}),
        waitedOnStallsMs: round(waitedMs),
        otherMs: round(Math.max(0, durationMs - own - waitedMs)),
    };
}

const FS_SYNC = [
    'readFileSync', 'readdirSync', 'statSync', 'lstatSync', 'existsSync', 'realpathSync', 'readlinkSync',
    'accessSync', 'openSync', 'readSync', 'writeFileSync', 'appendFileSync', 'mkdirSync', 'renameSync',
    'unlinkSync', 'rmSync', 'copyFileSync', 'opendirSync', 'fstatSync', 'closeSync',
] as const;

let installed = false;

/**
 * Starts attributing native store calls and sync fs calls to the request that
 * made them, and to the current watchdog tick (see {@link takeTickOps}).
 * Idempotent. Each call costs two clock reads and one AsyncLocalStorage lookup.
 */
export function installRequestPhases(): void {
    if (installed) {return;}
    installed = true;
    setNativeCallObserver((kind, op, ms) => {
        addTickOp(`${kind}:${op}`, ms);
        const phases = storage.getStore();
        if (!phases) {return;}
        phases.sqliteMs += ms;
        phases.sqliteCalls++;
        add(phases.ops, `${kind}:${op}`, ms);
    });
    // The CommonJS fs object (writable), whatever this file was compiled to.
    const target = createRequire(`${process.cwd()}/`)('fs') as Record<string, (...args: unknown[]) => unknown>;
    for (const name of FS_SYNC) {
        const original = target[name];
        if (typeof original !== 'function') {continue;}
        const timed = function timedFsSync(this: unknown, ...args: unknown[]) {
            const start = performance.now();
            try {
                return original.apply(this, args);
            } finally {
                const ms = performance.now() - start;
                addTickOp(`fs:${name}`, ms);
                const phases = storage.getStore();
                if (phases) {
                    phases.fsSyncMs += ms;
                    phases.fsSyncCalls++;
                    add(phases.fsOps, name, ms);
                }
            }
        };
        // Keep the original's own properties, e.g. fs.realpathSync.native: code
        // that calls it must not find it gone once the wrapper is installed.
        Object.assign(timed, original);
        try { target[name] = timed; } catch { /* read-only in this runtime: leave it untimed */ }
    }
    // ESM `import { readFileSync } from 'fs'` sees the timed functions too.
    syncBuiltinESMExports();
}
