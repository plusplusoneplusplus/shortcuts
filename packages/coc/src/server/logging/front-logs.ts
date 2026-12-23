/**
 * The recent log lines when `coc-server` keeps them (`COC_STORE_OWNER_LOGS=server`,
 * `rust/server/src/server_logs.rs` in coc-native): every line captured here is
 * handed over, and `WatchLogs` for the callers this server still answers reads
 * them back. The log files are not affected.
 */
import { fromJsonString, toJsonString } from '@bufbuild/protobuf';
import { LogEntrySchema, WatchLogsRequestSchema, WatchLogsResponseSchema, type WatchLogsRequest, type WatchLogsResponse } from '@plusplusoneplusplus/coc-api';
import { internalChannel, type InternalChannelClient } from '@plusplusoneplusplus/coc-native';
import { toLogEntry } from '../rpc/admin-service';
import { setLogKeeper } from './server-log-capture';

/** How long lines gather before they are sent. */
const GATHER_MS = 100;
/** Most lines waiting; the oldest go first. As many as `coc-server` keeps. */
const MAX_WAITING = 1000;

/** Hand every captured line to `coc-server`, in order. */
export function handOverLogs(channel: Pick<InternalChannelClient, 'call'> = internalChannel()): void {
    let waiting: string[] = [];
    let sending = false;
    let failed = false;
    const send = async () => {
        const entries = waiting;
        waiting = [];
        try {
            await channel.call('logs', 'append', { entries });
            failed = false;
        } catch (error) {
            // Not through the logger: that line would come back here.
            if (!failed) {process.stderr.write(`[coc] log lines did not reach coc-server: ${String(error)}\n`);}
            failed = true;
        }
        sending = false;
        if (waiting.length > 0) {schedule();}
    };
    const schedule = () => {
        if (sending) {return;}
        sending = true;
        setTimeout(() => { void send(); }, GATHER_MS).unref();
    };
    setLogKeeper(entry => {
        if (waiting.length >= MAX_WAITING) {waiting.shift();}
        waiting.push(toJsonString(LogEntrySchema, toLogEntry(entry)));
        schedule();
    });
}

/** `WatchLogs` from the lines `coc-server` keeps. */
export async function* watchFrontLogs(
    req: WatchLogsRequest,
    signal: AbortSignal,
    channel: Pick<InternalChannelClient, 'stream'> = internalChannel(),
): AsyncGenerator<WatchLogsResponse> {
    const stop = new AbortController();
    const answers: WatchLogsResponse[] = [];
    let wake: (() => void) | undefined;
    let ended = false;
    const watching = channel.stream('logs', 'watch', { request: toJsonString(WatchLogsRequestSchema, req) }, line => {
        answers.push(fromJsonString(WatchLogsResponseSchema, String(line)));
        wake?.();
    }, AbortSignal.any([signal, stop.signal])).finally(() => { ended = true; wake?.(); });
    // Rethrown by the `await` below.
    watching.catch(() => undefined);
    try {
        while (!ended || answers.length > 0) {
            if (answers.length === 0) {await new Promise<void>(resolve => { wake = resolve; });}
            yield* answers.splice(0);
        }
        if (!signal.aborted) {await watching;}
    } finally {
        stop.abort();
    }
}
