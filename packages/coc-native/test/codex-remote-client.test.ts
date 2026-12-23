/**
 * `RemoteCodexClient` (`src/codex-remote-client.ts`) against a stand-in
 * coc-server: what it sends for a turn, how it reads the turn's lines, and
 * that it fails, never runs anything here, when coc-server is not there. The
 * real coc-server runs the same turns in coc's
 * `test/conformance/rust-front-codex-turns.conformance.test.ts`.
 */

import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, describe, expect, it } from 'vitest';

import { RemoteCodexClient, type RemoteCodexOutput } from '../src/codex-remote-client';
import { InternalChannelClient } from '../src/internal-channel';

const SECRET = 's'.repeat(64);
const SPAWN = { command: 'codex', prefixArgs: ['--x'], env: { A: '1' } };

interface Call { path: string; body: Record<string, unknown> }

/** A stand-in front: `run` streams `lines` (then `hold`s or ends); other calls answer `answers[op]`. */
async function fakeFront(lines: unknown[], options: { hold?: boolean; answers?: Record<string, unknown> } = {}) {
    const calls: Call[] = [];
    const server = http.createServer((req, res) => {
        let text = '';
        req.on('data', chunk => { text += chunk; });
        req.on('end', () => {
            const op = req.url!.split('/').pop()!;
            calls.push({ path: req.url!, body: JSON.parse(text) });
            if (op === 'run') {
                res.writeHead(200, { 'content-type': 'application/x-ndjson', 'x-coc-internal-version': '1' });
                for (const line of lines) res.write(JSON.stringify(line) + '\n');
                if (!options.hold) res.end();
                return;
            }
            res.writeHead(200, { 'content-type': 'application/json', 'x-coc-internal-version': '1' });
            res.end(JSON.stringify({ result: options.answers?.[op] ?? null }));
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const channel = new InternalChannelClient({ port: (server.address() as AddressInfo).port, secret: SECRET });
    closers.push(() => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
    return { calls, channel: () => channel };
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { while (closers.length) await closers.pop()!(); });

async function drain(turn: AsyncGenerator<RemoteCodexOutput>): Promise<{ outputs: RemoteCodexOutput[]; error?: Error }> {
    const outputs: RemoteCodexOutput[] = [];
    try {
        for await (const output of turn) outputs.push(output);
        return { outputs };
    } catch (error) {
        return { outputs, error: error as Error };
    }
}

describe('RemoteCodexClient', () => {
    it('sends a turn as plain fields and yields its lines, done last', async () => {
        const front = await fakeFront([
            { kind: 'event', activeTools: 0 },
            { kind: 'sessionId', text: 'thread-1' },
            { kind: 'ping' },
            { kind: 'inventory' },
            { kind: 'chunk', text: 'hi' },
            { kind: 'tool', text: '{"type":"tool-start"}' },
            { kind: 'done', response: 'hi', tokenUsage: null, toolCalls: '[]' },
        ]);
        const client = new RemoteCodexClient(() => SPAWN, { idleClose: true }, front.channel);
        client.setThreadConfig({ mcp_servers: {} });
        client.setSkillRoots(['/skills']);
        const thread = client.startThread({ model: 'gpt-5', sandboxMode: 'read-only' });
        const { outputs, error } = await drain(thread.runTurn('hello', { contextWindow: 1000, diffDirectory: '/repo' }));
        expect(error).toBeUndefined();
        expect(outputs).toEqual([
            { kind: 'event', activeTools: 0 },
            { kind: 'sessionId', text: 'thread-1' },
            { kind: 'inventory' },
            { kind: 'chunk', text: 'hi' },
            { kind: 'tool', text: '{"type":"tool-start"}' },
            { kind: 'done', response: 'hi', tokenUsage: null, toolCalls: '[]' },
        ]);
        expect(thread.id).toBe('thread-1');
        const run = front.calls[0];
        expect(run.path).toBe('/__coc_internal/v1/store/codex_turns/run');
        expect(run.body).toMatchObject({
            idleClose: true, spawn: SPAWN, threadId: null, options: { model: 'gpt-5', sandboxMode: 'read-only' },
            inputJson: '"hello"', threadConfig: '{"mcp_servers":{}}', skillRoots: ['/skills'], contextWindow: 1000, diffDirectory: '/repo',
        });
        // Settings go with the next turn only.
        await drain(client.resumeThread('thread-1').runTurn('again'));
        expect(front.calls[1].body).not.toHaveProperty('threadConfig');
        expect(front.calls[1].body).toMatchObject({ threadId: 'thread-1', client: run.body.client });
    });

    it('throws the turn\'s own message, with the spawn code', async () => {
        const front = await fakeFront([{ kind: 'error', message: 'spawn /no/codex ENOENT' }]);
        const { error } = await drain(new RemoteCodexClient(() => SPAWN, {}, front.channel).startThread().runTurn('x'));
        expect(error?.message).toBe('spawn /no/codex ENOENT');
        expect((error as Error & { code?: string }).code).toBe('ENOENT');
    });

    it('answers approvals through its handler and cancels when aborted or left early', async () => {
        const front = await fakeFront([
            { kind: 'approval', request: JSON.stringify({ approvalId: 3, command: 'rm -rf x', cwd: '/w' }) },
            { kind: 'event', activeTools: 1 },
        ], { hold: true });
        const client = new RemoteCodexClient(() => SPAWN, {}, front.channel);
        const stop = new AbortController();
        const asked: unknown[] = [];
        const turn = client.startThread().runTurn('x', {
            signal: stop.signal,
            onCommandApproval: request => { asked.push(request); return false; },
        });
        expect((await turn.next()).value).toEqual({ kind: 'event', activeTools: 1 });
        stop.abort();
        await turn.return(undefined);
        const deadline = Date.now() + 5000;
        while (front.calls.filter(c => /approve|cancel/.test(c.path)).length < 2 && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        expect(asked).toEqual([{ command: 'rm -rf x', cwd: '/w' }]);
        const run = front.calls[0].body.run;
        expect(front.calls.find(c => c.path.endsWith('/approve'))?.body).toEqual({ run, approvalId: 3, allow: false });
        expect(front.calls.find(c => c.path.endsWith('/cancel'))?.body).toEqual({ run });
    });

    it('fails, naming coc-server, when the channel is not there or ends without an outcome', async () => {
        const none = new RemoteCodexClient(() => SPAWN, {}, () => new InternalChannelClient(undefined));
        const { error } = await drain(none.startThread().runTurn('x'));
        expect(error?.message).toBe('Codex turn could not run in coc-server (COC_TURN_OWNER_CODEX=server): coc-server internal channel is not configured (not running behind coc-server)');
        await expect(none.connect()).rejects.toThrow('Codex turn could not run in coc-server');

        const front = await fakeFront([{ kind: 'chunk', text: 'a' }]);
        const cut = await drain(new RemoteCodexClient(() => SPAWN, {}, front.channel).startThread().runTurn('x'));
        expect(cut.outputs).toEqual([{ kind: 'chunk', text: 'a' }]);
        expect(cut.error?.message).toContain('ended the turn without an outcome');
    });

    it('steers, connects and closes through the channel; a closed client runs nothing', async () => {
        const front = await fakeFront([], { answers: { steer: true, connect: { error: 'spawn codex ENOENT' } } });
        const client = new RemoteCodexClient(() => SPAWN, {}, front.channel);
        expect(await client.steer('thread-1', 'go')).toBe(true);
        await expect(client.connect()).rejects.toThrow('spawn codex ENOENT');
        client.close();
        expect(await client.steer('thread-1', 'go')).toBe(false);
        const { error } = await drain(client.startThread().runTurn('x'));
        expect(error?.message).toBe('Codex app-server client is closed');
        const deadline = Date.now() + 5000;
        while (front.calls.length < 3 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
        const ops = front.calls.map(c => c.path.split('/').pop());
        expect(ops).toEqual(['steer', 'connect', 'close']);
        expect(front.calls[0].body).toMatchObject({ threadId: 'thread-1', inputJson: '"go"' });
    });
});
