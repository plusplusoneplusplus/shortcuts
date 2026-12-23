/**
 * `RemoteClaudeQuery` (`src/claude-remote-query.ts`) against a stand-in
 * coc-server: what it sends to open a query, how it reads the query's lines
 * (frames, translated turns, CLI requests, the end), the order of its input
 * and turn operations, and that it fails, never runs anything here, when
 * coc-server is not there. The real coc-server runs the same queries in coc's
 * `test/conformance/rust-front-claude-turns.conformance.test.ts`.
 */

import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, describe, expect, it } from 'vitest';

import { RemoteClaudeQuery } from '../src/claude-remote-query';
import { InternalChannelClient } from '../src/internal-channel';

const SECRET = 's'.repeat(64);
const LAUNCH = { command: 'claude', args: ['--x'], env: { A: '1' } };

interface Call { op: string; body: Record<string, unknown> }

/** A stand-in front: `open` streams `lines` and holds; other calls answer `answers[op]`. */
async function fakeFront(lines: unknown[], answers: Record<string, unknown> = {}) {
    const calls: Call[] = [];
    let stream: http.ServerResponse | undefined;
    const server = http.createServer((req, res) => {
        let text = '';
        req.on('data', chunk => { text += chunk; });
        req.on('end', () => {
            const op = req.url!.split('/').pop()!;
            calls.push({ op, body: JSON.parse(text) });
            if (op === 'open') {
                res.writeHead(200, { 'content-type': 'application/x-ndjson', 'x-coc-internal-version': '1' });
                for (const line of lines) res.write(JSON.stringify(line) + '\n');
                stream = res;
                return;
            }
            res.writeHead(200, { 'content-type': 'application/json', 'x-coc-internal-version': '1' });
            res.end(JSON.stringify({ result: answers[op] ?? null }));
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const channel = new InternalChannelClient({ port: (server.address() as AddressInfo).port, secret: SECRET });
    closers.push(() => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
    return {
        calls,
        channel: () => channel,
        send: (line: unknown) => stream!.write(JSON.stringify(line) + '\n'),
        end: () => stream!.end(),
    };
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { while (closers.length) await closers.pop()!(); });

async function* messages(...texts: string[]) {
    for (const text of texts) yield { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null };
}

const until = async (check: () => boolean) => {
    const deadline = Date.now() + 5_000;
    while (!check()) {
        if (Date.now() > deadline) throw new Error('timed out');
        await new Promise(resolve => setTimeout(resolve, 10));
    }
};

const state = (seq: number, extra: Record<string, unknown> = {}) => ({
    seq, activeToolCount: 0, backgroundTaskCount: 0, startedToolCount: 0, steerAllowed: true,
    accepted: true, userMessageEventId: 'p-1', sessionId: 's-2', tokenUsage: null, ...extra,
});

describe('RemoteClaudeQuery', () => {
    it('opens with plain fields, sends input in order and reads frames to the end', async () => {
        const front = await fakeFront([
            { kind: 'spawned', pid: 42 },
            { kind: 'initialized', response: { models: [{ value: 'sonnet' }] } },
            { kind: 'ping' },
            { kind: 'frame', line: '{"type":"assistant","n":1}' },
        ]);
        const pids: number[] = [];
        const query = new RemoteClaudeQuery({
            launch: LAUNCH, initialize: { hooks: {} }, bidirectional: true, prompt: messages('a', 'b'),
            onProcessSpawned: pid => pids.push(pid), onRequest: () => ({}),
        }, front.channel);
        expect(await query.initialization).toEqual({ models: [{ value: 'sonnet' }] });
        const iterator = query[Symbol.asyncIterator]();
        expect((await iterator.next()).value).toEqual({ type: 'assistant', n: 1 });
        expect(pids).toEqual([42]);
        await until(() => front.calls.some(call => call.op === 'endInput'));
        const open = front.calls[0]!;
        expect(open.op).toBe('open');
        expect(open.body).toMatchObject({ launch: LAUNCH, initialize: '{"hooks":{}}', bidirectional: true, translate: false });
        const id = open.body.query;
        expect(front.calls.slice(1).map(call => [call.op, call.body.query, call.body.message])).toEqual([
            ['input', id, JSON.stringify({ type: 'user', message: { role: 'user', content: 'a' }, parent_tool_use_id: null })],
            ['input', id, JSON.stringify({ type: 'user', message: { role: 'user', content: 'b' }, parent_tool_use_id: null })],
            ['endInput', id, undefined],
        ]);
        front.send({ kind: 'closed', reason: 'Claude Code process exited with code 0', exitError: null });
        front.end();
        expect(await iterator.next()).toEqual({ done: true, value: undefined });
    });

    it('fails with the exit error, as the in-process query does', async () => {
        const front = await fakeFront([
            { kind: 'spawned', pid: 1 },
            { kind: 'closed', reason: 'Claude Code process exited with code 2\nstderr: boom', exitError: 'Claude Code process exited with code 2\nstderr: boom' },
        ]);
        const query = new RemoteClaudeQuery({ launch: LAUNCH, initialize: {}, bidirectional: false, prompt: messages(), onRequest: () => ({}) }, front.channel);
        await expect(query[Symbol.asyncIterator]().next()).rejects.toThrow('Claude Code process exited with code 2\nstderr: boom');
        await expect(query.initialization).rejects.toThrow('exited with code 2');
    });

    it('answers CLI requests through the handler and honours a cancel', async () => {
        const front = await fakeFront([{ kind: 'spawned', pid: 1 }]);
        let cancelled: AbortSignal | undefined;
        const query = new RemoteClaudeQuery({
            launch: LAUNCH, initialize: {}, bidirectional: true, prompt: messages(),
            onRequest: async (subtype, request, signal) => {
                if (subtype === 'hook_callback') {
                    cancelled = signal;
                    await new Promise(resolve => signal.addEventListener('abort', resolve));
                    return {};
                }
                if (subtype === 'can_use_tool') return { behavior: 'allow', tool: request.tool_name };
                throw new Error(`Unsupported control request subtype: ${subtype}`);
            },
        }, front.channel);
        await until(() => front.calls.length > 0);
        front.send({ kind: 'request', requestId: '"r1"', subtype: 'can_use_tool', request: { tool_name: 'Bash' } });
        front.send({ kind: 'request', requestId: '"r2"', subtype: 'mcp_message', request: {} });
        front.send({ kind: 'request', requestId: '"r3"', subtype: 'hook_callback', request: {} });
        await until(() => front.calls.filter(call => call.op === 'respond').length === 2 && !!cancelled);
        front.send({ kind: 'cancel', requestId: '"r3"' });
        await until(() => cancelled!.aborted);
        await new Promise(resolve => setTimeout(resolve, 50));
        const responds = front.calls.filter(call => call.op === 'respond').map(call => call.body);
        expect(responds).toEqual([
            { query: expect.any(String), requestId: '"r1"', result: '{"behavior":"allow","tool":"Bash"}' },
            { query: expect.any(String), requestId: '"r2"', error: 'Unsupported control request subtype: mcp_message' },
        ]);
        void query.return();
    });

    it('a turn runs the translations of the frames it reads, and its state as of them', async () => {
        const front = await fakeFront([{ kind: 'spawned', pid: 1 }], {
            turnOp: { outputs: [{ kind: 'backgroundTasks', json: '{}' }], state: state(9, { backgroundTaskCount: 0, tokenUsage: '{"x":1}' }) },
        });
        const query = new RemoteClaudeQuery({ launch: LAUNCH, initialize: {}, bidirectional: false, prompt: messages('hi'), onRequest: () => ({}), translate: true }, front.channel);
        const turn = query.beginTurn('p-1', 's-1', false);
        expect(turn.sessionId).toBe('s-1');
        expect(turn.accepted).toBe(false);
        await until(() => front.calls.some(call => call.op === 'turn') && front.calls.some(call => call.op === 'endInput'));
        // The turn may go before or after the input: coc-server holds frames until a turn is current.
        expect(front.calls.slice(1).map(call => call.op).sort()).toEqual(['endInput', 'input', 'turn']);
        expect(front.calls.find(call => call.op === 'turn')!.body).toMatchObject({ turn: turn.id, promptUuid: 'p-1', sessionId: 's-1', live: false });
        front.send({
            kind: 'frame', line: '{"type":"assistant"}', turn: turn.id,
            first: [{ kind: 'sessionId', text: 's-2' }], second: [{ kind: 'chunk', text: 'Hi' }, { kind: 'settle' }],
            states: [state(1, { backgroundTaskCount: 1 }), state(2, { backgroundTaskCount: 2, startedToolCount: 3 })],
        });
        const frame = await query[Symbol.asyncIterator]().next();
        expect(frame.value).toEqual({ type: 'assistant' });
        expect(turn.push('{"type":"assistant"}')).toEqual([{ kind: 'sessionId', text: 's-2' }]);
        expect([turn.backgroundTaskCount, turn.sessionId, turn.hasChunks]).toEqual([1, 's-2', false]);
        expect(turn.process()).toEqual([{ kind: 'chunk', text: 'Hi' }, { kind: 'settle' }]);
        expect([turn.backgroundTaskCount, turn.startedToolCount, turn.response]).toEqual([2, 3, 'Hi']);
        expect(await turn.teardown()).toEqual([{ kind: 'backgroundTasks', json: '{}' }]);
        expect([turn.backgroundTaskCount, turn.tokenUsage]).toEqual([0, '{"x":1}']);
        expect(front.calls.find(call => call.op === 'turnOp')!.body).toEqual({ turn: turn.id, op: 'teardown' });
        void query.return();
    });

    it('an abort kills the CLI in coc-server and fails with the caller\'s error', async () => {
        const front = await fakeFront([{ kind: 'spawned', pid: 1 }]);
        const controller = new AbortController();
        const query = new RemoteClaudeQuery({
            launch: LAUNCH, initialize: {}, bidirectional: false, prompt: messages(), onRequest: () => ({}),
            signal: controller.signal, abortError: () => new Error('Claude Code process aborted by user'),
        }, front.channel);
        await until(() => front.calls.length > 0);
        await new Promise(resolve => setTimeout(resolve, 20));
        controller.abort();
        await expect(query[Symbol.asyncIterator]().next()).rejects.toThrow('Claude Code process aborted by user');
        await until(() => front.calls.some(call => call.op === 'kill'));
        await expect(query.control('interrupt')).rejects.toThrow('Query closed before response received');
    });

    it('fails, naming the switch, when coc-server is not there', async () => {
        const query = new RemoteClaudeQuery(
            { launch: LAUNCH, initialize: {}, bidirectional: false, prompt: messages('x'), onRequest: () => ({}) },
            () => new InternalChannelClient(undefined),
        );
        await expect(query[Symbol.asyncIterator]().next()).rejects.toThrow(
            'Claude turn could not run in coc-server (COC_TURN_OWNER_CLAUDE=server): coc-server internal channel is not configured',
        );
    });
});
