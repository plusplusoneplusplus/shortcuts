/**
 * `RemoteCopilotCliConnection` (`src/copilot-remote-cli.ts`) against a
 * stand-in coc-server: what it sends, how it reads the CLI's lines, that it
 * sends calls in order, and that it fails, never starts anything here, when
 * coc-server is not there. The real coc-server runs scripted Copilot turns in
 * coc's `test/conformance/rust-front-copilot-turns.conformance.test.ts`.
 */

import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, describe, expect, it } from 'vitest';

import { CopilotCliClosedError, CopilotCliRpcError, INTERNAL_ERROR, METHOD_NOT_FOUND } from '../src/copilot-cli';
import { RemoteCopilotCliConnection } from '../src/copilot-remote-cli';
import { InternalChannelClient } from '../src/internal-channel';

const SECRET = 's'.repeat(64);
const LAUNCH = { command: 'copilot', args: ['--x'], cwd: '/work', env: { A: '1' } };

interface Call { op: string; body: Record<string, any> }

/** A stand-in front: `open` streams what the test pushes; other calls answer `answer(op, body)`. */
async function fakeFront(answer: (op: string, body: Record<string, any>) => unknown | Promise<unknown> = () => ({})) {
    const calls: Call[] = [];
    let stream: http.ServerResponse | undefined;
    let opened: () => void = () => undefined;
    const isOpen = new Promise<void>(resolve => { opened = resolve; });
    const server = http.createServer((req, res) => {
        let text = '';
        req.on('data', chunk => { text += chunk; });
        req.on('end', async () => {
            const op = req.url!.split('/').pop()!;
            const body = JSON.parse(text);
            calls.push({ op, body });
            if (op === 'open') {
                res.writeHead(200, { 'content-type': 'application/x-ndjson', 'x-coc-internal-version': '1' });
                stream = res;
                opened();
                return;
            }
            const result = await answer(op, body);
            res.writeHead(200, { 'content-type': 'application/json', 'x-coc-internal-version': '1' });
            res.end(JSON.stringify({ result: result ?? null }));
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const channel = new InternalChannelClient({ port: (server.address() as AddressInfo).port, secret: SECRET });
    closers.push(() => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
    return {
        calls,
        channel,
        /** Send stream lines (after `open` arrived). */
        async push(...lines: unknown[]) {
            await isOpen;
            for (const line of lines) stream!.write(JSON.stringify(line) + '\n');
        },
        async end() { await isOpen; stream!.end(); },
        async drop() { await isOpen; stream!.destroy(); },
        ops: () => calls.map(call => call.op),
    };
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { while (closers.length) await closers.pop()!(); });

const until = async (check: () => boolean) => {
    const deadline = Date.now() + 5000;
    while (!check()) {
        if (Date.now() > deadline) throw new Error('timed out');
        await new Promise(resolve => setTimeout(resolve, 5));
    }
};

async function opened(front: Awaited<ReturnType<typeof fakeFront>>) {
    const open = RemoteCopilotCliConnection.open(LAUNCH, front.channel);
    await front.push({ kind: 'started', pid: 42 });
    return open;
}

describe('RemoteCopilotCliConnection', () => {
    it('opens with the launch as plain fields and answers requests in order with the stream', async () => {
        const front = await fakeFront();
        const connection = await opened(front);
        expect(connection.pid).toBe(42);
        expect(front.calls[0].body).toEqual({ conn: expect.stringMatching(/^copilot-/), command: 'copilot', args: ['--x'], cwd: '/work', env: { A: '1' } });
        const conn = front.calls[0].body.conn;

        const first = connection.request('echo', { a: 1 });
        const second = connection.request('fail');
        await until(() => front.calls.length === 3);
        expect(front.calls.slice(1)).toEqual([
            { op: 'request', body: { conn, tag: 1, method: 'echo', params: '{"a":1}' } },
            { op: 'request', body: { conn, tag: 2, method: 'fail' } },
        ]);
        await front.push(
            { kind: 'response', tag: 2, errorCode: -32001, errorMessage: 'nope', errorData: '{"why":1}' },
            { kind: 'response', tag: 1, result: '{"a":1}' },
        );
        await expect(first).resolves.toEqual({ a: 1 });
        const error = await second.catch(e => e);
        expect(error).toBeInstanceOf(CopilotCliRpcError);
        expect(error).toMatchObject({ code: -32001, message: 'nope', data: { why: 1 } });
        connection.dispose();
    });

    it('runs notifications and CLI requests through their handlers', async () => {
        const front = await fakeFront();
        const connection = await opened(front);
        const seen: unknown[] = [];
        connection.onNotification('session.event', params => seen.push(params));
        connection.onRequest('userInput.request', params => ({ answer: (params as { q: string }).q }));
        connection.onRequest('boom', () => { throw Object.assign(new Error('bad'), { code: -32010 }); });
        await front.push(
            { kind: 'notification', method: 'session.event', params: '{"type":"a"}' },
            { kind: 'notification', method: 'other', params: '{}' },
            { kind: 'request', requestId: '"r1"', method: 'userInput.request', params: '{"q":"x"}' },
            { kind: 'request', requestId: '2', method: 'unknown', params: null },
            { kind: 'request', requestId: '3', method: 'boom', params: null },
        );
        await until(() => front.calls.length === 4);
        expect(seen).toEqual([{ type: 'a' }]);
        const answers = front.calls.slice(1).map(({ op, body }) => ({ op, ...body, conn: undefined }));
        expect(answers).toEqual(expect.arrayContaining([
            { op: 'respond', conn: undefined, requestId: '"r1"', result: '{"answer":"x"}' },
            { op: 'respondError', conn: undefined, requestId: '2', code: METHOD_NOT_FOUND, message: 'Unhandled method unknown' },
            { op: 'respondError', conn: undefined, requestId: '3', code: -32010, message: 'bad' },
        ]));
        expect(INTERNAL_ERROR).toBe(-32603);
        connection.dispose();
    });

    it('sends each call after the one before it', async () => {
        let release: () => void = () => undefined;
        const held = new Promise<void>(resolve => { release = resolve; });
        const front = await fakeFront(async op => { if (op === 'notify') await held; return {}; });
        const connection = await opened(front);
        connection.notify('first', { n: 1 });
        void connection.request('second').catch(() => undefined);
        connection.endInput();
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(front.ops()).toEqual(['open', 'notify']);
        release();
        await until(() => front.calls.length === 4);
        expect(front.ops()).toEqual(['open', 'notify', 'request', 'endInput']);
        connection.dispose();
    });

    it('closes with the CLI\'s reason, failing the requests still waiting', async () => {
        const front = await fakeFront();
        const connection = await opened(front);
        const reasons: string[] = [];
        connection.onClose(reason => reasons.push(reason));
        const waiting = connection.request('slow');
        await until(() => front.calls.length === 2);
        await front.push({ kind: 'closed', reason: 'CLI server exited with code 3\nstderr: bye' });
        await front.end();
        const error = await waiting.catch(e => e);
        expect(error).toBeInstanceOf(CopilotCliClosedError);
        expect(error.message).toBe('CLI server exited with code 3\nstderr: bye');
        expect(connection.closedReason).toBe('CLI server exited with code 3\nstderr: bye');
        expect(reasons).toEqual(['CLI server exited with code 3\nstderr: bye']);
        await expect(connection.request('later')).rejects.toBeInstanceOf(CopilotCliClosedError);
        const late: string[] = [];
        connection.onClose(reason => late.push(reason));
        expect(late).toEqual(['CLI server exited with code 3\nstderr: bye']);
    });

    it('rejects a request coc-server could not send with its reason', async () => {
        const front = await fakeFront(op => (op === 'request' ? { error: 'invalid JSON: x' } : {}));
        const connection = await opened(front);
        await expect(connection.request('echo')).rejects.toThrow('invalid JSON: x');
        connection.dispose();
    });

    it('disposes in coc-server and closes as the addon does', async () => {
        const front = await fakeFront();
        const connection = await opened(front);
        const waiting = connection.request('slow');
        connection.dispose();
        await expect(waiting).rejects.toThrow('Copilot CLI connection closed');
        expect(connection.closedReason).toBe('Copilot CLI connection closed');
        await until(() => front.ops().includes('dispose'));
        connection.dispose();
        expect(front.ops().filter(op => op === 'dispose')).toHaveLength(1);
    });

    it('fails to open with the CLI\'s start failure', async () => {
        const front = await fakeFront();
        const open = RemoteCopilotCliConnection.open({ command: '/no/such', args: [] }, front.channel);
        await front.push({ kind: 'failed', message: 'Failed to start CLI server: spawn /no/such ENOENT' });
        await front.end();
        await expect(open).rejects.toThrow('Failed to start CLI server: spawn /no/such ENOENT');
        // No env given: the whole environment of this process goes along, as the addon's child would get it.
        expect(front.calls[0].body.env.PATH).toBe(process.env.PATH);
    });

    it('fails, naming the switch, when coc-server is not there or goes away', async () => {
        await expect(RemoteCopilotCliConnection.open(LAUNCH, new InternalChannelClient(undefined)))
            .rejects.toThrow(/^Copilot CLI could not run in coc-server \(COC_TURN_OWNER_COPILOT=server\): /);
        const front = await fakeFront();
        const connection = await opened(front);
        const waiting = connection.request('slow');
        await until(() => front.calls.length === 2);
        await front.drop();
        await expect(waiting).rejects.toThrow(/COC_TURN_OWNER_COPILOT=server/);
        expect(connection.closedReason).toMatch(/^Copilot CLI could not run in coc-server/);
    });
});
