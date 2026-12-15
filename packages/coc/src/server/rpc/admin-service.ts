import { create, type JsonObject, type JsonValue } from '@bufbuild/protobuf';
import { timestampDate, timestampFromDate } from '@bufbuild/protobuf/wkt';
import type { ConnectRouter, ServiceImpl } from '@connectrpc/connect';
import {
    AdminService, DataStatsSchema, LogEntrySchema, LogLevel, WatchLogsResponseSchema,
    type DataStats, type LogEntry, type WatchLogsResponse,
} from '@plusplusoneplusplus/coc-api';
import type { AdminDataOps } from '../admin/admin-data-ops';
import type { WipeResult } from '../storage/data-wiper';
import {
    getLogEmitter, getLogHistory, levelToNum, type LogEntry as CapturedLogEntry, type LogHistoryOptions, type LogLevel as CapturedLevel,
} from '../logging/server-log-capture';

export interface AdminServiceDeps {
    /** Data stats, wipe and restart. */
    admin: Pick<AdminDataOps, 'stats' | 'wipe' | 'restart'>;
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

export function createAdminService(deps: AdminServiceDeps): ServiceImpl<typeof AdminService> {
    const levelOf = (level: LogLevel): CapturedLevel | undefined => (LEVEL_NAMES[level] || undefined) as CapturedLevel | undefined;

    return {
        listLogs(req) {
            const opts: LogHistoryOptions = {};
            const level = levelOf(req.minLevel);
            if (level) {opts.level = level;}
            if (req.component) {opts.component = req.component;}
            if (req.sessionId) {opts.sessionId = req.sessionId;}
            if (req.query) {opts.search = req.query;}
            if (req.before) {opts.before = timestampDate(req.before).toISOString();}
            if (req.limit > 0) {opts.limit = Math.min(req.limit, 1000);}
            return { entries: getLogHistory(opts).map(e => toLogEntry(e as LogEntryJson)) };
        },

        async *watchLogs(req, context): AsyncGenerator<WatchLogsResponse> {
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

        async getDataStats() {
            const { wipe, backend, dbPath } = await deps.admin.stats();
            return { stats: toDataStats(wipe), backend, dbPath: dbPath ?? '' };
        },

        async wipeData() {
            return { deleted: toDataStats(await deps.admin.wipe()) };
        },
    };
}

export function registerAdminService(router: ConnectRouter, deps: AdminServiceDeps): void {
    router.service(AdminService, createAdminService(deps));
}
