/**
 * `RemoteClaudeRun` (`src/claude-remote-run.ts`) against a stand-in
 * coc-server: what it sends to run a turn, how it reads the turn's lines and
 * answers its questions, and that it fails, never runs anything here, when
 * coc-server is not there. The real coc-server runs the same turns in coc's
 * `test/conformance/rust-front-claude-turns.conformance.test.ts`.
 */

import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, describe, expect, it } from 'vitest';

import { closeRemoteClaudeSessions, RemoteClaudeRun, type ClaudeRunHandlers, type ClaudeRunRequest } from '../src/claude-remote-run';
import { InternalChannelClient } from '../src/internal-channel';

const REQUEST: ClaudeRunRequest = {
    launch: { command: 'claude', args: ['--x'] }, initialize: { hooks: {} }, bidirectional: true,
    content: 'hi', sessionId: 's-1', permissions: true, inventory: true, usage: true, textOnly: false,
    idleTimeoutMs: 0, drainCapMs: 1000, contextUsageTimeoutMs: 5000,
};
const DONE = { kind: 'done', result: { success: true, response: 'ok', sessionId: 's-2' }, thrown: false, retry: false, killed: false, live: false, closed: [] };

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { while (closers.length) await closers.pop()!(); });

/** A stand-in front: `run` holds its stream for `send`; other calls answer `answers[op]`. */
async function fakeFront(answers: Record<string, unknown> = {}) {
    const calls: Array<{ op: string; body: Record<string, unknown> }> = [];
    let stream: http.ServerResponse | undefined;
    let closed = false;
    const server = http.createServer((req, res) => {
        let text = '';
        req.on('data', chunk => { text += chunk; });
        req.on('end', () => {
            const op = req.url!.split('/').pop()!;
            calls.push({ op, body: JSON.parse(text) });
            if (op === 'run') {
                res.writeHead(200, { 'content-type': 'application/x-ndjson', 'x-coc-internal-version': '1' });
                res.write(JSON.stringify({ kind: 'started' }) + '\n');
                res.on('close', () => { closed = true; });
                stream = res;
                return;
            }
            res.writeHead(200, { 'content-type': 'application/json', 'x-coc-internal-version': '1' });
            res.end(JSON.stringify({ result: answers[op] ?? null }));
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const channel = new InternalChannelClient({ port: (server.address() as AddressInfo).port, secret: 's'.repeat(64) });
    closers.push(() => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
    return {
        calls,
        channel: () => channel,
        opened: () => until(() => stream !== undefined),
        send: (...lines: unknown[]) => { for (const line of lines) stream!.write(JSON.stringify(line) + '\n'); },
        end: () => stream!.end(),
        closed: () => closed,
    };
}

const until = async (check: () => boolean) => {
    const deadline = Date.now() + 5_000;
    while (!check()) {
        if (Date.now() > deadline) throw new Error('timed out');
        await new Promise(resolve => setTimeout(resolve, 10));
    }
};

function handlers(over: Partial<ClaudeRunHandlers> = {}): { seen: unknown[]; handlers: ClaudeRunHandlers } {
    const seen: unknown[] = [];
    return {
        seen,
        handlers: {
            onOutput: output => { seen.push(output); },
            onResultFailed: frame => { seen.push(['failed', frame]); },
            onUsage: usage => { seen.push(['usage', usage]); },
            onAccount: info => { seen.push(['account', info]); },
            onQuestion: () => null,
            onLog: (level, message) => { seen.push([level, message]); },
            ...over,
        },
    };
}

describe('RemoteClaudeRun', () => {
    it('sends plain fields, passes the lines on in order and resolves how it ended', async () => {
        const front = await fakeFront();
        const { seen, handlers: on } = handlers();
        const run = new RemoteClaudeRun(REQUEST, on, front.channel);
        await front.opened();
        front.send(
            { kind: 'account', info: { subscriptionType: 'pro' } }, { kind: 'ping' }, { kind: 'sessionId', text: 's-2' },
            { kind: 'chunk', text: 'ok' }, { kind: 'usage', usage: { currentTokens: 1 } },
            { kind: 'log', level: 'warn', message: 'm', fields: {} }, { kind: 'resultFailed', json: '{}' }, DONE,
        );
        front.end();
        expect(await run.done).toMatchObject({ result: { response: 'ok' }, live: false });
        expect(seen).toEqual([
            ['account', { subscriptionType: 'pro' }], { kind: 'sessionId', text: 's-2' }, { kind: 'chunk', text: 'ok' },
            ['usage', { currentTokens: 1 }], ['warn', 'm'], ['failed', '{}'],
        ]);
        expect(front.calls[0]!.body).toEqual({ ...REQUEST, run: expect.any(String), initialize: '{"hooks":{}}', content: '"hi"' });
    });

    it('answers questions, with the error of a handler that fails, and drops a cancelled one', async () => {
        const front = await fakeFront();
        let cancelled: AbortSignal | undefined;
        const run = new RemoteClaudeRun(REQUEST, handlers({
            onQuestion: async (type, payload, signal) => {
                if (type === 'inventory') throw new Error('disk full');
                if (payload.toolName === 'Bash') return { behavior: 'allow' };
                cancelled = signal;
                await new Promise(resolve => signal.addEventListener('abort', resolve));
                return {};
            },
        }).handlers, front.channel);
        await front.opened();
        front.send(
            { kind: 'ask', id: 1, type: 'permission', payload: '{"toolName":"Bash"}' },
            { kind: 'ask', id: 2, type: 'inventory', payload: '{"frame":null}' },
            { kind: 'ask', id: 3, type: 'permission', payload: '{"toolName":"Write"}' },
        );
        await until(() => front.calls.filter(call => call.op === 'answer').length === 2 && !!cancelled);
        front.send({ kind: 'cancelAsk', id: 3 });
        await until(() => cancelled!.aborted);
        front.send(DONE);
        front.end();
        await run.done;
        const id = front.calls[0]!.body.run;
        const answers = front.calls.filter(call => call.op === 'answer').map(call => call.body).sort((a, b) => Number(a.id) - Number(b.id));
        expect(answers).toEqual([
            { run: id, id: 1, result: '{"behavior":"allow"}' },
            { run: id, id: 2, error: 'disk full' },
        ]);
    });

    it('steers, stops tasks and stops the run it started, and closes live sessions', async () => {
        const front = await fakeFront({ steer: { steered: true }, stopTasks: { stopped: false }, closeLive: { closed: ['chat'] } });
        const run = new RemoteClaudeRun(REQUEST, handlers().handlers, front.channel);
        expect(await run.steer([{ type: 'text', text: 'left' }])).toBe(true);
        expect(await run.stopBackgroundTasks()).toBe(false);
        run.stop();
        await until(() => front.calls.some(call => call.op === 'stop'));
        expect(await closeRemoteClaudeSessions({ key: 'chat' }, front.channel)).toEqual(['chat']);
        const id = front.calls[0]!.body.run;
        expect(front.calls.slice(1)).toEqual([
            { op: 'steer', body: { run: id, content: '[{"type":"text","text":"left"}]' } },
            { op: 'stopTasks', body: { run: id } },
            { op: 'stop', body: { run: id } },
            { op: 'closeLive', body: { key: 'chat' } },
        ]);
        front.send(DONE);
        front.end();
        await run.done;
    });

    it('a handler that throws fails the turn and lets coc-server stop it', async () => {
        const front = await fakeFront();
        const run = new RemoteClaudeRun(REQUEST, handlers({ onOutput: () => { throw new Error('renderer broke'); } }).handlers, front.channel);
        await front.opened();
        front.send({ kind: 'chunk', text: 'x' });
        await expect(run.done).rejects.toThrow('renderer broke');
        await until(() => front.closed());
    });

    it('fails, naming the switch, when coc-server is not there or loses the turn', async () => {
        const absent = new RemoteClaudeRun(REQUEST, handlers().handlers, () => new InternalChannelClient(undefined));
        await expect(absent.done).rejects.toThrow(
            'Claude turn could not run in coc-server (COC_TURN_OWNER_CLAUDE=server): coc-server internal channel is not configured',
        );
        const front = await fakeFront();
        const run = new RemoteClaudeRun(REQUEST, handlers().handlers, front.channel);
        await front.opened();
        front.end();
        await expect(run.done).rejects.toThrow('coc-server ended the turn without a result');
    });
});
