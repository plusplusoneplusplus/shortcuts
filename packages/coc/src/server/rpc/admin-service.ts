import { create, type JsonObject, type JsonValue } from '@bufbuild/protobuf';
import { timestampDate, timestampFromDate } from '@bufbuild/protobuf/wkt';
import type { ConnectRouter, ServiceImpl } from '@connectrpc/connect';
import { AdminService, DataStatsSchema, LogEntrySchema, LogLevel, type DataStats, type LogEntry } from '@plusplusoneplusplus/coc-api';
import type { AdminDataOps } from '../admin/admin-data-ops';
import type { WipeResult } from '../storage/data-wiper';
import { loopbackJson } from './loopback';

export interface AdminServiceDeps {
    /** This server's own REST base URL; ListLogs goes through its log routes. */
    getLocalBaseUrl: () => string;
    /** Data stats, wipe and restart. */
    admin: Pick<AdminDataOps, 'stats' | 'wipe' | 'restart'>;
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

export function createAdminService(deps: AdminServiceDeps): ServiceImpl<typeof AdminService> {
    const call = <T>(pathname: string, method = 'GET', body?: unknown) => loopbackJson<T>(deps.getLocalBaseUrl(), pathname, method, body);

    return {
        async listLogs(req) {
            const q = new URLSearchParams();
            if (req.minLevel) {q.set('level', LEVEL_NAMES[req.minLevel] ?? '');}
            if (req.component) {q.set('component', req.component);}
            if (req.sessionId) {q.set('sessionId', req.sessionId);}
            if (req.query) {q.set('search', req.query);}
            if (req.before) {q.set('before', timestampDate(req.before).toISOString());}
            if (req.limit > 0) {q.set('limit', String(Math.min(req.limit, 1000)));}
            const qs = q.toString();
            const { entries } = await call<{ entries: LogEntryJson[] }>(`/api/logs/history${qs ? `?${qs}` : ''}`);
            return { entries: entries.map(toLogEntry) };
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
