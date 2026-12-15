/**
 * The server log over ServerService.WatchLogs, as a stream of plain entries in
 * the shape the in-process log capture writes (`ts`, `level`, `component`,
 * `sessionId`, `msg`, then the entry's other fields).
 */

import { LogLevel, ServerService, type LogEntry } from '@plusplusoneplusplus/coc-api';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { createRpcClient } from './rpc';

export type LogLineLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

export interface LogLine {
    ts: string;
    level: LogLineLevel;
    component?: string;
    sessionId?: string;
    msg: string;
    [key: string]: unknown;
}

export interface LogStreamHandlers {
    /** The recent entries, oldest first, once per connection. */
    onHistory(lines: LogLine[]): void;
    onEntries(lines: LogLine[]): void;
    /** Connected, or a heartbeat arrived. */
    onAlive(): void;
    /** The stream ended or failed; it is closed. */
    onClosed(): void;
}

const LEVELS: Record<LogLevel, LogLineLevel> = {
    [LogLevel.UNSPECIFIED]: 'info', [LogLevel.TRACE]: 'trace', [LogLevel.DEBUG]: 'debug', [LogLevel.INFO]: 'info',
    [LogLevel.WARN]: 'warn', [LogLevel.ERROR]: 'error', [LogLevel.FATAL]: 'fatal',
};

export function toLogLine(e: LogEntry): LogLine {
    return {
        ...(e.fields ?? {}),
        ts: e.time ? timestampDate(e.time).toISOString() : '',
        level: LEVELS[e.level] ?? 'info',
        ...(e.component ? { component: e.component } : {}),
        ...(e.sessionId ? { sessionId: e.sessionId } : {}),
        msg: e.message,
    };
}

/** Opens a live log stream on the server at `apiBase`; call the result to close it. */
export function openLogStream(
    target: { apiBase: string; fetch?: (url: string, init?: RequestInit) => Promise<Response> },
    filter: { sessionId?: string },
    handlers: LogStreamHandlers,
): () => void {
    const controller = new AbortController();
    void (async () => {
        let first = true;
        try {
            const stream = createRpcClient(ServerService, target).watchLogs({ sessionId: filter.sessionId ?? '' }, { signal: controller.signal });
            for await (const message of stream) {
                const lines = message.entries.map(toLogLine);
                if (first) {handlers.onHistory(lines);} else if (lines.length > 0) {handlers.onEntries(lines);}
                first = false;
                handlers.onAlive();
            }
        } catch {
            // Closed below; the caller reconnects.
        }
        if (!controller.signal.aborted) {handlers.onClosed();}
    })();
    return () => controller.abort();
}
