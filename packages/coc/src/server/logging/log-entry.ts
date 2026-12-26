import { create, type JsonObject, type JsonValue } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { LogEntrySchema, LogLevel, type LogEntry } from '@plusplusoneplusplus/coc-api';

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
