import { clone, create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import type { ServiceImpl } from '@connectrpc/connect';
import { DataStatsSchema, LogEntrySchema, LogLevel, type LogEntry } from '../gen/coc/v1/admin_pb';
import { ServerDataStatsSchema, type ServerDataStats, type ServerService } from '../gen/coc/v1/server_pb';

export function defaultMockLogs(): LogEntry[] {
    const start = Date.parse('2026-12-13T06:00:00.000Z');
    const levels = [LogLevel.INFO, LogLevel.DEBUG, LogLevel.WARN, LogLevel.INFO, LogLevel.ERROR];
    const components = ['http', 'queue', 'ai-service', 'http', 'queue'];
    return levels.map((level, i) => create(LogEntrySchema, {
        time: timestampFromDate(new Date(start + i * 1000)), level, component: components[i],
        message: `mock log line ${i + 1}`, fields: { line: i + 1 },
    })).reverse();
}

/** Mock runtime data sizes: what WipeData deletes, then nothing until restart. */
const MOCK_DATA = { processes: 12n, workspaces: 3n, queues: 2n, schedules: 1n, gitOps: 4n, repoPreferences: 3n, preferences: true };
const NO_DATA = { processes: 0n, workspaces: 0n, queues: 0n, schedules: 0n, gitOps: 0n, repoPreferences: 0n, preferences: false };

/** ServerService's log and data methods, plus `dataStats` for Server.data_stats. */
export function createMockAdmin(logs: LogEntry[]): Pick<ServiceImpl<typeof ServerService>, 'watchLogs' | 'restartServer' | 'wipeData'> & { dataStats(): ServerDataStats } {
    let wiped = false;
    const stats = () => create(DataStatsSchema, { ...(wiped ? NO_DATA : MOCK_DATA), preservedFiles: ['config.yaml'] });
    return {
        dataStats: () => create(ServerDataStatsSchema, { stats: stats(), backend: 'sqlite', dbPath: '/mock/.coc/processes.db' }),
        wipeData: () => {
            const deleted = stats();
            wiped = true;
            return { deleted };
        },
        // The mock writes no new log lines: the recent ones (oldest first), then
        // a heartbeat every 15 s until the client goes.
        async *watchLogs(req, context) {
            yield {
                entries: logs.filter(e => e.level >= (req.minLevel || LogLevel.TRACE) && (!req.sessionId || e.sessionId === req.sessionId))
                    .slice(0, 200).reverse().map(e => clone(LogEntrySchema, e)),
            };
            while (!context.signal.aborted) {
                await new Promise<void>(resolve => {
                    const timer = setTimeout(resolve, 15_000);
                    context.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
                });
                if (!context.signal.aborted) {yield { entries: [] };}
            }
        },
        restartServer: () => ({}),
    };
}
