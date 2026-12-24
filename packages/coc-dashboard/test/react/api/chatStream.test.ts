import { describe, it, expect, vi, afterEach } from 'vitest';
vi.unmock('../../../src/react/api/rpc');
vi.unmock('../../../src/react/api/chatStream');
import type { CocClient } from '../../../src/react/api/coc-client';
import { openChatStream, CHAT_STREAM_RETRY_MS } from '../../../src/react/api/chatStream';
import { WATCH_RESPONSE_TIMEOUT_MS } from '../../../src/react/api/pageWatch';

/** A Connect JSON server-stream body: one enveloped frame per message, then the end-of-stream frame. */
function streamResponse(messages: unknown[], end: unknown = {}, hold?: Promise<void>): Response {
    const frames: Uint8Array[] = [];
    const frame = (flags: number, body: unknown) => {
        const json = new TextEncoder().encode(JSON.stringify(body));
        const out = new Uint8Array(5 + json.length);
        out[0] = flags;
        new DataView(out.buffer).setUint32(1, json.length);
        out.set(json, 5);
        frames.push(out);
    };
    for (const m of messages) {frame(0, m);}
    frame(2, end);
    if (hold) {
        return new Response(new ReadableStream<Uint8Array>({
            async start(controller) {
                for (const f of frames.slice(0, -1)) controller.enqueue(f);
                await hold;
                controller.enqueue(frames[frames.length - 1]);
                controller.close();
            },
        }), { headers: { 'content-type': 'application/connect+json' } });
    }
    const all = new Uint8Array(frames.reduce((n, f) => n + f.length, 0));
    let at = 0;
    for (const f of frames) { all.set(f, at); at += f.length; }
    return new Response(all, { status: 200, headers: { 'content-type': 'application/connect+json' } });
}

const bodyText = (body: unknown) => {
    const bytes = body as Uint8Array;
    return JSON.parse(new TextDecoder().decode(bytes.subarray(5)));
};

function clientAt(baseUrl: string, fetchMock: ReturnType<typeof vi.fn>): CocClient {
    return { options: { baseUrl, apiBasePath: '/api', fetch: fetchMock } } as unknown as CocClient;
}

const activity = (kind: string, data: unknown) => ({ subscriptionId: 'chat', activity: { kind, data } });

afterEach(() => { vi.useRealTimers(); });

describe('openChatStream over EventService.Watch', () => {
    it('subscribes to the chat on the client\'s server and dispatches each activity under its kind', async () => {
        const fetchMock = vi.fn().mockResolvedValue(streamResponse([
            { heartbeat: true },
            activity('conversation-snapshot', { turns: [{ role: 'user', content: 'hi' }] }),
            activity('chunk', { content: 'tok' }),
            activity('done', { processId: 'p1' }),
        ]));
        const stream = openChatStream(clientAt('https://remote.test', fetchMock), 'p1', { workspace: 'ws-1' });
        const seen: [string, unknown][] = [];
        const opened = vi.fn();
        stream.onopen = opened;
        for (const kind of ['conversation-snapshot', 'chunk']) {
            stream.addEventListener(kind, e => seen.push([kind, JSON.parse((e as MessageEvent).data)]));
        }
        await new Promise<void>(resolve => stream.addEventListener('done', () => { stream.close(); resolve(); }));

        expect(String(fetchMock.mock.calls[0][0])).toBe('https://remote.test/rpc/coc.v1.EventService/Watch');
        expect(bodyText(fetchMock.mock.calls[0][1].body)).toEqual({
            subscriptions: [{ id: 'chat', chat: { chatId: 'p1', activity: true, workspaceId: 'ws-1' } }],
        });
        expect(opened).toHaveBeenCalledTimes(1);
        expect(seen).toEqual([
            ['conversation-snapshot', { turns: [{ role: 'user', content: 'hi' }] }],
            ['chunk', { content: 'tok' }],
        ]);
    });

    it('asks for warm-only events with the provider', async () => {
        const fetchMock = vi.fn().mockResolvedValue(streamResponse([activity('warm_status', { status: 'warm' })]));
        const stream = openChatStream(clientAt('', fetchMock), 'p2', { workspace: 'ws-1', warm: true, provider: 'codex' });
        const status = await new Promise(resolve => stream.addEventListener('warm_status', e => resolve(JSON.parse((e as MessageEvent).data))));
        stream.close();
        expect(status).toEqual({ status: 'warm' });
        expect(bodyText(fetchMock.mock.calls[0][1].body).subscriptions[0].chat).toEqual({
            chatId: 'p2', activity: true, workspaceId: 'ws-1', warmOnly: true, warmProvider: 'codex',
        });
    });

    it('reports an error and reconnects, like an EventSource, until closed', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(streamResponse([], { error: { code: 'unavailable', message: 'down' } }))
            .mockResolvedValue(streamResponse([activity('chunk', { content: 'again' })]));
        const stream = openChatStream(clientAt('', fetchMock), 'p3');
        const errors = vi.fn();
        stream.onerror = errors;
        await vi.waitFor(() => expect(errors).toHaveBeenCalledTimes(1));
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const chunk = new Promise(resolve => stream.addEventListener('chunk', e => resolve(JSON.parse((e as MessageEvent).data))));
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2), { timeout: CHAT_STREAM_RETRY_MS + 2000 });
        expect(await chunk).toEqual({ content: 'again' });
        stream.close();
    });

    it('detects a frozen chat Watch and delivers its new snapshot after reconnect', async () => {
        vi.useFakeTimers();
        const signals: AbortSignal[] = [];
        const fetchMock = vi.fn().mockImplementation((_url, init) => {
            signals.push(init.signal);
            if (signals.length === 1) {
                const hold = new Promise<void>(resolve => init.signal.addEventListener('abort', resolve, { once: true }));
                return Promise.resolve(streamResponse([{ heartbeat: true }], {}, hold));
            }
            return Promise.resolve(streamResponse([
                { heartbeat: true },
                activity('conversation-snapshot', { revision: 2 }),
                activity('chunk', { content: 'after reconnect' }),
            ]));
        });
        const stream = openChatStream(clientAt('', fetchMock), 'frozen-chat');
        const errors = vi.fn();
        stream.onerror = errors;
        const snapshot = new Promise(resolve => stream.addEventListener('conversation-snapshot', event =>
            resolve(JSON.parse((event as MessageEvent).data))));

        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(WATCH_RESPONSE_TIMEOUT_MS);
        await vi.advanceTimersByTimeAsync(CHAT_STREAM_RETRY_MS);

        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(signals[0].aborted).toBe(true);
        expect(await snapshot).toEqual({ revision: 2 });
        expect(errors).toHaveBeenCalled();
        stream.close();
    });

    it('a not-found chat ends the subscription with an error', async () => {
        const fetchMock = vi.fn().mockResolvedValue(streamResponse([{ subscriptionId: 'chat', ended: { code: 'not_found', message: 'chat p4 not found' } }]));
        const stream = openChatStream(clientAt('', fetchMock), 'p4');
        const error = await new Promise<unknown>(resolve => { stream.onerror = resolve; });
        stream.close();
        expect(String(error)).toContain('chat p4 not found');
    });
    it('stops retrying after repeated not-found answers', async () => {
        vi.useFakeTimers();
        const fetchMock = vi.fn().mockImplementation(() =>
            Promise.resolve(streamResponse([{ subscriptionId: 'chat', ended: { code: 'not_found', message: 'gone' } }])));
        const stream = openChatStream(clientAt('', fetchMock), 'missing');
        const errors = vi.fn();
        stream.onerror = errors;
        await vi.advanceTimersByTimeAsync(CHAT_STREAM_RETRY_MS * 10);
        expect(fetchMock).toHaveBeenCalledTimes(3);
        expect(errors).toHaveBeenCalledTimes(3);
        expect(stream.gaveUp).toBe(true);
        stream.close();
    });

    it.each(['ended', 'error', 'eof'])('aborts the old request before retry after %s', async kind => {
        vi.useFakeTimers();
        const signals: AbortSignal[] = [];
        const fetchMock = vi.fn().mockImplementation((_url, init) => {
            signals.push(init.signal);
            return Promise.resolve(streamResponse(kind === 'ended'
                ? [{ subscriptionId: 'chat', ended: { code: 'not_found' } }] : [],
                kind === 'error' ? { error: { code: 'unavailable' } } : {}));
        });
        const stream = openChatStream(clientAt('', fetchMock), 'missing');
        await vi.advanceTimersByTimeAsync(0);
        expect(signals[0].aborted).toBe(true);
        await vi.advanceTimersByTimeAsync(CHAT_STREAM_RETRY_MS);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        stream.close();
        expect(signals.every(signal => signal.aborted)).toBe(true);
        await vi.advanceTimersByTimeAsync(CHAT_STREAM_RETRY_MS * 2);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('lets an error consumer give up without leaving a request or retry', async () => {
        vi.useFakeTimers();
        let signal!: AbortSignal;
        const fetchMock = vi.fn().mockImplementation((_url, init) => {
            signal = init.signal;
            return Promise.resolve(streamResponse([{ subscriptionId: 'chat', ended: { code: 'not_found' } }]));
        });
        const stream = openChatStream(clientAt('', fetchMock), 'missing');
        stream.onerror = () => { expect(signal.aborted).toBe(true); stream.close(); };
        await vi.advanceTimersByTimeAsync(CHAT_STREAM_RETRY_MS * 3);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('aborts a terminal subscription even while the HTTP response remains open', async () => {
        vi.useFakeTimers();
        const signals: AbortSignal[] = [];
        const fetchMock = vi.fn().mockImplementation((_url, init) => {
            signals.push(init.signal);
            const hold = new Promise<void>(resolve => init.signal.addEventListener('abort', () => resolve(), { once: true }));
            return Promise.resolve(streamResponse([{ subscriptionId: 'chat', ended: { code: 'not_found' } }], {}, hold));
        });
        const stream = openChatStream(clientAt('', fetchMock), 'not-created-yet');
        try {
            await vi.advanceTimersByTimeAsync(0);
            expect(signals[0].aborted).toBe(true);
            await vi.advanceTimersByTimeAsync(CHAT_STREAM_RETRY_MS);
            expect(fetchMock).toHaveBeenCalledTimes(2);
            expect(signals.every(signal => signal.aborted)).toBe(true);
        } finally { stream.close(); }
    });

    it('does not reconnect when disposed before a late fetch failure', async () => {
        vi.useFakeTimers();
        let reject!: (error: Error) => void;
        const fetchMock = vi.fn(() => new Promise<Response>((_resolve, fail) => { reject = fail; }));
        const stream = openChatStream(clientAt('', fetchMock), 'p1');
        const errors = vi.fn();
        stream.onerror = errors;
        await vi.advanceTimersByTimeAsync(0);
        stream.close();
        reject(new Error('late disconnect'));
        await vi.advanceTimersByTimeAsync(CHAT_STREAM_RETRY_MS * 2);
        expect(errors).not.toHaveBeenCalled();
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

});
