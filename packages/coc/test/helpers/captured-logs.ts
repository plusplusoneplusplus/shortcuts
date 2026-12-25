import { setLogKeeper, type LogEntry } from '../../src/server/logging/server-log-capture';

/** The log lines this server passes on, newest first, from the last {@link clearCapturedLogs} on. */
let lines: LogEntry[] = [];

export function clearCapturedLogs(): void {
    lines = [];
    setLogKeeper(entry => { lines.unshift(entry); });
    lines = [];
}

export function capturedLogs(filter: { component?: string; sessionId?: string } = {}): LogEntry[] {
    return lines.filter(line => (!filter.component || line.component === filter.component) && (!filter.sessionId || line.sessionId === filter.sessionId));
}
