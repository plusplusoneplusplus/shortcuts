/**
 * `RemoteAcpTurn` and `probeRemoteAcpAgent` (`src/acp-remote-turn.ts`)
 * against a stand-in coc-server: what they send, the order of the calls on a
 * turn, how the turn ends, and that nothing runs here when coc-server is not
 * there. The real coc-server runs the same turns in coc's
 * `test/conformance/rust-front-acp-turns.conformance.test.ts`.
 */

import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, describe, expect, it } from 'vitest';

import type { AcpTurnOptions, AcpTurnOutput } from '../src/acp';
import { probeRemoteAcpAgent, RemoteAcpTurn } from '../src/acp-remote-turn';
import { InternalChannelClient } from '../src/internal-channel';

const OPTIONS: AcpTurnOptions = {
    agent: { command: 'freehand', args: ['acp'], cwd: '/w', env: { A: '1' } },
    cwd: '/w',
    systemText: 'be brief \ud800',
    mcpServers: [],
};
const SWITCH = 'ACP turn could not run in coc-server (COC_TURN_OWNER_ACP=server): ';

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { while (closers.length) await closers.pop()!(); });

/** A stand-in front: `open` holds its stream; other calls answer `answers[op]`. */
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
            if (op === 'open') {
                res.writeHead(200, { 'content-type': 'application/x-ndjson', 'x-coc-internal-version': '1' });
                res.flushHeaders();
                res.on('close', () => { closed = true; });
                stream = res;
                return;
            }
            res.writeHead(200, { 'content-type': 'application/json', 'x-coc-internal-version': '1' });
            res.end(JSON.stringify({ result: answers[op] ?? true }));
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const client = new InternalChannelClient({ port: (server.address() as AddressInfo).port, secret: 's'.repeat(64) });
    closers.push(() => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
    return {
        calls,
        channel: () => client,
        opened: () => until(() => stream !== undefined),
        send: (line: unknown) => stream!.write(JSON.stringify(line) + '\n'),
        end: () => stream!.end(),
        closed: () => closed,
    };
}

async function until(check: () => boolean): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (!check()) {
        if (Date.now() > deadline) throw new Error('timed out');
        await new Promise(resolve => setTimeout(resolve, 5));
    }
}

describe('RemoteAcpTurn', () => {
    it('holds calls until the turn is known, then sends them in order', async () => {
        const front = await fakeFront();
        const outputs: AcpTurnOutput[] = [];
        const turn = new RemoteAcpTurn(OPTIONS, output => outputs.push(output), front.channel);
        turn.prompt('hi \udc00', [{ path: '/a.png', type: 'file' }]);
        turn.answer(3, { approved: true, lasting: false });
        turn.answer(4, undefined);
        turn.cancel();
        await front.opened();
        await new Promise(resolve => setTimeout(resolve, 30));
        expect(front.calls.map(call => call.op)).toEqual(['open']);
        const { turn: id, ...open } = front.calls[0].body;
        expect(open).toEqual({ ...OPTIONS, systemText: 'be brief \ufffd' });

        front.send({ kind: 'started' });
        await until(() => front.calls.length === 5);
        expect(front.calls.slice(1)).toEqual([
            { op: 'prompt', body: { turn: id, text: 'hi \ufffd', attachments: [{ path: '/a.png', type: 'file' }] } },
            { op: 'answer', body: { turn: id, ask: 3, approved: true, lasting: false, cancel: false } },
            { op: 'answer', body: { turn: id, ask: 4, approved: false, lasting: false, cancel: true } },
            { op: 'cancel', body: { turn: id } },
        ]);

        front.send({ kind: 'ping' });
        front.send({ kind: 'text', text: 'yo', newBlock: false });
        front.send({ kind: 'ended', stopReason: 'cancelled' });
        front.end();
        await until(() => outputs.length === 2);
        expect(outputs).toEqual([{ kind: 'text', text: 'yo', newBlock: false }, { kind: 'ended', stopReason: 'cancelled' }]);
        turn.dispose();
        await new Promise(resolve => setTimeout(resolve, 30));
        expect(front.calls).toHaveLength(5);
        expect(outputs).toHaveLength(2);
    });

    it('spells out the working directory and environment the agent would inherit', async () => {
        const front = await fakeFront();
        new RemoteAcpTurn({ ...OPTIONS, agent: { command: 'freehand', args: [] } }, () => {}, front.channel);
        await front.opened();
        const agent = front.calls[0].body.agent as { cwd: string; env: Record<string, string> };
        expect(agent.cwd).toBe(process.cwd());
        expect(agent.env).toEqual({ ...process.env });
    });

    it('fails once, naming the switch, when coc-server ends the stream early', async () => {
        const front = await fakeFront();
        const outputs: AcpTurnOutput[] = [];
        new RemoteAcpTurn(OPTIONS, output => outputs.push(output), front.channel);
        await front.opened();
        front.send({ kind: 'started' });
        front.end();
        await until(() => outputs.length > 0);
        expect(outputs).toEqual([{ kind: 'error', message: `${SWITCH}coc-server ended the turn without an outcome` }]);
    });

    it('fails, and closes the stream, when a call on the turn breaks', async () => {
        const front = await fakeFront();
        const outputs: AcpTurnOutput[] = [];
        const client = front.channel();
        const broken = Object.create(client) as InternalChannelClient;
        broken.call = () => Promise.reject(new Error('no answer'));
        broken.stream = (...args) => client.stream(...args);
        const turn = new RemoteAcpTurn(OPTIONS, output => outputs.push(output), () => broken);
        await front.opened();
        front.send({ kind: 'started' });
        turn.prompt('hi');
        await until(() => outputs.length > 0 && front.closed());
        expect(outputs).toEqual([{ kind: 'error', message: `${SWITCH}no answer` }]);
    });

    it('fails when coc-server is not there', async () => {
        const nowhere = () => new InternalChannelClient(undefined);
        const output = await new Promise<AcpTurnOutput>(resolve => { new RemoteAcpTurn(OPTIONS, resolve, nowhere); });
        expect(output.message).toBe(`${SWITCH}coc-server internal channel is not configured (not running behind coc-server)`);
        await expect(probeRemoteAcpAgent(OPTIONS.agent, 1_000, nowhere)).rejects.toThrow(SWITCH);
    });
});

describe('probeRemoteAcpAgent', () => {
    it('resolves for a usable agent and rejects with the reason otherwise', async () => {
        const good = await fakeFront({ probe: {} });
        await expect(probeRemoteAcpAgent(OPTIONS.agent, 1_000, good.channel)).resolves.toBeUndefined();
        expect(good.calls).toEqual([{ op: 'probe', body: { agent: OPTIONS.agent, timeoutMs: 1_000 } }]);
        const bad = await fakeFront({ probe: { error: 'failed to start' } });
        await expect(probeRemoteAcpAgent(OPTIONS.agent, 1_000, bad.channel)).rejects.toThrow(/^failed to start$/);
    });
});
