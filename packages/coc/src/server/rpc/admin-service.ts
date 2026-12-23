import { create, type JsonObject, type JsonValue } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import type { ServiceImpl } from '@connectrpc/connect';
import {
    DataStatsSchema, ServerDataStatsSchema, LogEntrySchema, LogLevel, WatchLogsResponseSchema,
    type DataStats, type LogEntry, type ServerDataStats, type ServerService, type WatchLogsRequest, type WatchLogsResponse,
} from '@plusplusoneplusplus/coc-api';
import type { AdminDataOps } from '../admin/admin-data-ops';
import type { WipeResult } from '../storage/data-wiper';
import {
    getLogEmitter, getLogHistory, levelToNum, type LogEntry as CapturedLogEntry, type LogLevel as CapturedLevel,
} from '../logging/server-log-capture';

export interface AdminServiceDeps {
    /** Data stats, wipe and restart. */
    admin: Pick<AdminDataOps, 'stats' | 'wipe' | 'restart'>;
    /** The log's watch when `coc-server` keeps it. */
    watchFrontLogs?: (req: WatchLogsRequest, signal: AbortSignal) => AsyncIterable<WatchLogsResponse>;
    /** Tests: how often WatchLogs sends a heartbeat. */
    logHeartbeatMs?: number;
}

/** WatchLogs replays this many recent entries before going live. */
const WATCH_HISTORY = 200;
const LOG_HEARTBEAT_MS = 15_000;

export function toDataStats(r: WipeResult): DataStats {
    return create(DataStatsSchema, {
        processes: BigInt(r.deletedProcesses), workspaces: BigInt(r.deletedWorkspaces), queues: BigInt(r.deletedQueues),
        schedules: BigInt(r.deletedSchedules), gitOps: BigInt(r.deletedGitOps), repoPreferences: BigInt(r.deletedRepoPreferences),
        preferences: r.deletedPreferences, preservedFiles: r.preservedFiles, errors: r.errors,
    });
}

interface LogEntryJson { ts: string; level: string | number; component?: string; sessionId?: string; msg?: string; [key: string]: unknown }

const LEVEL_NAMES = ['', 'trace', 'debug', 'info', 'warn', 'error', 'fatal'];
const PINO_LEVELS: Record<number, LogLevel> = {
    10: LogLevel.TRACE, 20: LogLevel.DEBUG, 30: LogLevel.INFO, 40: LogLevel.WARN, 50: LogLevel.ERROR, 60: LogLevel.FATAL,
};

/** JSON for a config value; undefined (absent) becomes null. */
function json(value: unknown): JsonValue {
    return value === undefined ? null : JSON.parse(JSON.stringify(value)) as JsonValue;
}

export function toLogEntry(e: LogEntryJson): LogEntry {
    const { ts, level, component, sessionId, msg, ...rest } = e;
    const ms = Date.parse(ts);
    return create(LogEntrySchema, {
        time: Number.isFinite(ms) ? timestampFromDate(new Date(ms)) : undefined,
        level: typeof level === 'number' ? PINO_LEVELS[level] ?? LogLevel.UNSPECIFIED : Math.max(0, LEVEL_NAMES.indexOf(level)) as LogLevel,
        component: component ?? '', sessionId: sessionId ?? '', message: msg ?? '',
        fields: json(rest) as JsonObject,
    });
}

/** Server.data_stats: what WipeData would delete now, and where it lives. */
export async function readDataStats(admin: Pick<AdminDataOps, 'stats'>): Promise<ServerDataStats> {
    const { wipe, backend, dbPath } = await admin.stats();
    return create(ServerDataStatsSchema, { stats: toDataStats(wipe), backend, dbPath: dbPath ?? '' });
}

/** ServerService's log and data methods: WatchLogs, RestartServer, WipeData. */
export function createAdminMethods(deps: AdminServiceDeps): Pick<ServiceImpl<typeof ServerService>, 'watchLogs' | 'restartServer' | 'wipeData'> {
    const levelOf = (level: LogLevel): CapturedLevel | undefined => (LEVEL_NAMES[level] || undefined) as CapturedLevel | undefined;

    return {
        async *watchLogs(req, context): AsyncGenerator<WatchLogsResponse> {
            if (deps.watchFrontLogs) {
                yield* deps.watchFrontLogs(req, context.signal);
                return;
            }
            const level = levelOf(req.minLevel);
            const sessionId = req.sessionId || undefined;
            const matches = (e: CapturedLogEntry) =>
                (!level || levelToNum(e.level) >= levelToNum(level)) && (!sessionId || e.sessionId === sessionId);
            const queue: CapturedLogEntry[] = [];
            let wake: (() => void) | undefined;
            let beat = false;
            const onEntry = (entry: unknown) => {
                const e = entry as CapturedLogEntry;
                if (!matches(e)) {return;}
                if (queue.length >= 1000) {queue.shift();}
                queue.push(e);
                wake?.();
            };
            const emitter = getLogEmitter();
            emitter.on('log-entry', onEntry);
            const timer = setInterval(() => { beat = true; wake?.(); }, deps.logHeartbeatMs ?? LOG_HEARTBEAT_MS);
            const abort = () => wake?.();
            context.signal.addEventListener('abort', abort);
            try {
                const history = getLogHistory({ limit: WATCH_HISTORY, ...(level ? { level } : {}), ...(sessionId ? { sessionId } : {}) }).reverse();
                yield create(WatchLogsResponseSchema, { entries: history.map(e => toLogEntry(e as LogEntryJson)) });
                while (!context.signal.aborted) {
                    if (queue.length > 0) {
                        yield create(WatchLogsResponseSchema, { entries: queue.splice(0).map(e => toLogEntry(e as LogEntryJson)) });
                    } else if (beat) {
                        beat = false;
                        yield create(WatchLogsResponseSchema, {});
                    } else {
                        await new Promise<void>(resolve => { wake = resolve; });
                        wake = undefined;
                    }
                }
            } finally {
                clearInterval(timer);
                context.signal.removeEventListener('abort', abort);
                emitter.removeListener('log-entry', onEntry);
            }
        },

        restartServer() {
            deps.admin.restart();
            return {};
        },

        async wipeData() {
            return { deleted: toDataStats(await deps.admin.wipe()) };
        },
    };
}
