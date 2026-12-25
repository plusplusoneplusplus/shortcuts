/**
 * Every log call of this server passes here on its way to coc-server, which
 * keeps the recent lines and answers ServerService.WatchLogs (`front-logs.ts`).
 */

// ============================================================================
// Types
// ============================================================================

export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

export interface LogEntry {
    /** ISO 8601 timestamp */
    ts: string;
    /** Numeric Pino level (10=trace, 20=debug, 30=info, 40=warn, 50=error, 60=fatal) */
    level: LogLevel;
    /** Source component (http, websocket, queue, ai-service, coc-service, …) */
    component?: string;
    /** AI session identifier (present on SDK wrapper logs) */
    sessionId?: string;
    msg: string;
    /** Any extra structured fields from the log call */
    [key: string]: unknown;
}

// ============================================================================
// Level utilities
// ============================================================================

const NUM_LEVEL: Record<number, LogLevel> = {
    10: 'trace',
    20: 'debug',
    30: 'info',
    40: 'warn',
    50: 'error',
    60: 'fatal',
};

export function numToLevel(num: number): LogLevel {
    return NUM_LEVEL[num] ?? 'info';
}

// ============================================================================
// Capture
// ============================================================================

/** Most lines kept from before the hand-over; the oldest go first. */
const MAX_EARLY = 1000;
const early: LogEntry[] = [];
let keeper: ((entry: LogEntry) => void) | undefined;

/** From now on `keep` gets every entry, starting with those from before; `undefined` ends that. */
export function setLogKeeper(keep: ((entry: LogEntry) => void) | undefined): void {
    keeper = keep;
    if (keep) {early.splice(0).forEach(keep);}
}

/** Pass on one log entry. Called by the server-logger proxy wrapper. */
export function captureEntry(entry: LogEntry): void {
    if (keeper) {
        keeper(entry);
        return;
    }
    early.push(entry);
    if (early.length > MAX_EARLY) {early.shift();}
}

/**
 * Build a LogEntry from raw Pino bindings and a log call's arguments.
 * Handles the two Pino call forms:
 *   logger.info(msg)
 *   logger.info({ ...mergeObj }, msg)
 */
export function buildLogEntry(
    pinoLevelNum: number,
    bindings: Record<string, unknown>,
    args: unknown[],
): LogEntry | null {
    if (args.length === 0) return null;

    let msg = '';
    let extra: Record<string, unknown> = {};

    if (typeof args[0] === 'string') {
        // logger.info(msg, ...formatArgs)
        msg = args[0] as string;
    } else if (args[0] !== null && typeof args[0] === 'object' && !Buffer.isBuffer(args[0])) {
        // logger.info({ ...mergeObj }, msg)
        const mergeObj = args[0] as Record<string, unknown>;
        msg = typeof args[1] === 'string' ? args[1] : '';
        // Copy merge obj fields (excluding internal Pino keys)
        for (const [k, v] of Object.entries(mergeObj)) {
            if (k !== 'level' && k !== 'time' && k !== 'pid' && k !== 'hostname') {
                extra[k] = v;
            }
        }
    } else {
        return null;
    }

    const level = numToLevel(pinoLevelNum);
    const component = (bindings.component as string | undefined)
        ?? (extra.component as string | undefined);

    const entry: LogEntry = {
        ts: new Date().toISOString(),
        level,
        msg,
    };

    if (component !== undefined) {
        entry.component = component;
    }

    // Copy remaining bindings (excluding internal fields & component already applied)
    for (const [k, v] of Object.entries(bindings)) {
        if (k !== 'component' && k !== 'store') {
            entry[k] = v;
        }
    }
    for (const [k, v] of Object.entries(extra)) {
        if (k !== 'component') {
            entry[k] = v;
        }
    }

    return entry;
}
