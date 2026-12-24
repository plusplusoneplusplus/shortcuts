import { create, type JsonObject, type JsonValue } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import type { ServiceImpl } from '@connectrpc/connect';
import {
    DataStatsSchema, ServerDataStatsSchema, LogEntrySchema, LogLevel,
    type DataStats, type LogEntry, type ServerDataStats, type ServerService, type WatchLogsRequest, type WatchLogsResponse,
} from '@plusplusoneplusplus/coc-api';
import type { AdminDataOps } from '../admin/admin-data-ops';
import type { WipeResult } from '../storage/data-wiper';
import { needsRustServer } from '../shared/needs-rust-server';

export interface AdminServiceDeps {
    /** Data stats, wipe and restart. */
    admin: Pick<AdminDataOps, 'stats' | 'wipe' | 'restart'>;
    /** The log's watch; without it (a Node server alone) there is no live log. */
    watchFrontLogs?: (req: WatchLogsRequest, signal: AbortSignal) => AsyncIterable<WatchLogsResponse>;
}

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
    return {
        async *watchLogs(req, context): AsyncGenerator<WatchLogsResponse> {
            if (!deps.watchFrontLogs) {throw needsRustServer('The live log needs');}
            yield* deps.watchFrontLogs(req, context.signal);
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
