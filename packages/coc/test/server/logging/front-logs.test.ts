import { create } from '@bufbuild/protobuf';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LogLevel, WatchLogsRequestSchema } from '@plusplusoneplusplus/coc-api';
import { handOverLogs, watchFrontLogs } from '../../../src/server/logging/front-logs';
import { captureEntry, clearLogBuffer, getLogHistory, setLogKeeper, type LogEntry } from '../../../src/server/logging/server-log-capture';

const entry = (msg: string): LogEntry => ({ ts: '2026-01-02T03:04:05.000Z', level: 'warn', msg, component: 'http', status: 404 });

describe('the log lines coc-server keeps', () => {
    beforeEach(() => { vi.useFakeTimers(); clearLogBuffer(); });
    afterEach(() => { setLogKeeper(undefined); vi.useRealTimers(); vi.restoreAllMocks(); });

    it('hands over the lines from before the start and every later one, in order', async () => {
        const sent: string[][] = [];
        captureEntry(entry('early'));
        handOverLogs({ call: async <T>(store: string, op: string, body?: unknown) => {
            expect([store, op]).toEqual(['logs', 'append']);
            sent.push((body as { entries: string[] }).entries);
            if (sent.length === 1) {captureEntry(entry('while sending'));}
            return null as T;
        } });
        captureEntry(entry('next'));
        await vi.advanceTimersByTimeAsync(100);
        await vi.advanceTimersByTimeAsync(100);
        expect(sent.map(lines => lines.map(line => JSON.parse(line)))).toEqual([
            [expect.objectContaining({ message: 'early', level: 'LOG_LEVEL_WARN', component: 'http', fields: { status: 404 } }), expect.objectContaining({ message: 'next' })],
            [expect.objectContaining({ message: 'while sending' })],
        ]);
        expect(getLogHistory()).toEqual([]);
    });

    it('says once that lines were lost, and goes on', async () => {
        const wrote = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
        const call = vi.fn().mockRejectedValueOnce(new Error('gone')).mockRejectedValueOnce(new Error('gone')).mockResolvedValue(null);
        handOverLogs({ call });
        for (const msg of ['1', '2', '3']) {
            captureEntry(entry(msg));
            await vi.advanceTimersByTimeAsync(100);
        }
        expect(call).toHaveBeenCalledTimes(3);
        expect(wrote.mock.calls).toEqual([['[coc] log lines did not reach coc-server: Error: gone\n']]);
    });

    it('watches them until the caller leaves, and fails when coc-server does', async () => {
        let end: (error?: Error) => void = () => undefined;
        let closed: AbortSignal | undefined;
        const channel = { stream: (_store: string, _op: string, body: unknown, onLine: (line: unknown) => void, signal?: AbortSignal) => {
            expect(body).toEqual({ request: '{"minLevel":"LOG_LEVEL_WARN"}' });
            closed = signal;
            onLine('{"entries":[{"message":"a"}]}');
            onLine('{}');
            return new Promise<void>((resolve, reject) => { end = error => error ? reject(error) : resolve(); });
        } };
        const request = create(WatchLogsRequestSchema, { minLevel: LogLevel.WARN });
        const open = () => watchFrontLogs(request, new AbortController().signal, channel);
        const first = open();
        expect((await first.next()).value?.entries.map(e => e.message)).toEqual(['a']);
        expect((await first.next()).value?.entries).toEqual([]);
        await first.return(undefined);
        expect(closed?.aborted).toBe(true);

        const second = open();
        await second.next();
        await second.next();
        const next = second.next();
        end(new Error('gone'));
        await expect(next).rejects.toThrow('gone');
    });
});
