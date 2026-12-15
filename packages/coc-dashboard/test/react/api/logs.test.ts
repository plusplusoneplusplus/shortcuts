import { describe, expect, it, vi } from 'vitest';

vi.unmock('../../../src/react/api/logs');
const { openLogStream, toLogLine } = await import('../../../src/react/api/logs');
const { LogLevel } = await import('@plusplusoneplusplus/coc-api');

/** A Connect server-stream answer: enveloped JSON messages, then the end-of-stream trailer. */
function streamBody(messages: unknown[], end: unknown = {}): Uint8Array {
    const parts = [...messages.map(m => [0, m] as const), [2, end] as const].map(([flags, value]) => {
        const json = new TextEncoder().encode(JSON.stringify(value));
        const frame = new Uint8Array(5 + json.length);
        frame[0] = flags;
        new DataView(frame.buffer).setUint32(1, json.length);
        frame.set(json, 5);
        return frame;
    });
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
}

describe('toLogLine', () => {
    it('flattens a LogEntry into the capture shape', () => {
        expect(toLogLine({
            time: { seconds: 1765605600n, nanos: 0 }, level: LogLevel.WARN, component: 'queue', sessionId: 's1', message: 'boom', fields: { taskId: 't1' },
        } as never)).toEqual({ ts: '2025-12-13T06:00:00.000Z', level: 'warn', component: 'queue', sessionId: 's1', msg: 'boom', taskId: 't1' });
    });
});

describe('openLogStream', () => {
    it('hands the first message over as history, later ones as entries, heartbeats as alive, then closes', async () => {
        const entry = (message: string) => ({ time: '2026-12-13T06:00:00Z', level: 'LOG_LEVEL_INFO', component: 'http', message });
        const fetch = vi.fn(async (url: string, init?: RequestInit) => {
            expect(url).toBe('https://m.test/rpc/coc.v1.ServerService/WatchLogs');
            expect(JSON.parse(new TextDecoder().decode(init!.body as Uint8Array).slice(5))).toEqual({ sessionId: 's1' });
            return new Response(streamBody([{ entries: [entry('old')] }, {}, { entries: [entry('new')] }]), {
                status: 200, headers: { 'Content-Type': 'application/connect+json' },
            });
        });
        const calls: string[] = [];
        await new Promise<void>(resolve => {
            openLogStream({ apiBase: 'https://m.test/api', fetch }, { sessionId: 's1' }, {
                onHistory: lines => calls.push(`history:${lines.map(l => l.msg).join(',')}`),
                onEntries: lines => calls.push(`entries:${lines.map(l => l.msg).join(',')}`),
                onAlive: () => calls.push('alive'),
                onClosed: () => { calls.push('closed'); resolve(); },
            });
        });
        expect(calls).toEqual(['history:old', 'alive', 'alive', 'entries:new', 'alive', 'closed']);
    });

    it('does not report closed after the caller closes it', async () => {
        const fetch = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        }));
        const onClosed = vi.fn();
        const close = openLogStream({ apiBase: '/api', fetch }, {}, { onHistory: vi.fn(), onEntries: vi.fn(), onAlive: vi.fn(), onClosed });
        close();
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(onClosed).not.toHaveBeenCalled();
    });
});
