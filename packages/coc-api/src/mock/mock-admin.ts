import { clone, create } from '@bufbuild/protobuf';
import { timestampDate, timestampFromDate } from '@bufbuild/protobuf/wkt';
import type { ServiceImpl } from '@connectrpc/connect';
import { AdminService, LogEntrySchema, LogLevel, type LogEntry } from '../gen/coc/v1/admin_pb';

export function defaultMockLogs(): LogEntry[] {
    const start = Date.parse('2026-12-13T06:00:00.000Z');
    const levels = [LogLevel.INFO, LogLevel.DEBUG, LogLevel.WARN, LogLevel.INFO, LogLevel.ERROR];
    const components = ['http', 'queue', 'ai-service', 'http', 'queue'];
    return levels.map((level, i) => create(LogEntrySchema, {
        time: timestampFromDate(new Date(start + i * 1000)), level, component: components[i],
        message: `mock log line ${i + 1}`, fields: { line: i + 1 },
    })).reverse();
}

export function createMockAdminService(logs: LogEntry[]): ServiceImpl<typeof AdminService> {
    return {
        listLogs: (req) => {
            const query = req.query.toLowerCase();
            const before = req.before ? timestampDate(req.before).getTime() : Infinity;
            const limit = Math.min(req.limit || 200, 1000);
            return {
                entries: logs.filter(e =>
                    e.level >= (req.minLevel || LogLevel.TRACE)
                    && (!req.component || e.component === req.component)
                    && (!req.sessionId || e.sessionId === req.sessionId)
                    && (!query || `${e.message} ${e.component} ${e.sessionId}`.toLowerCase().includes(query))
                    && (!e.time || timestampDate(e.time).getTime() < before),
                ).slice(0, limit).map(e => clone(LogEntrySchema, e)),
            };
        },
        restartServer: () => ({}),
    };
}
