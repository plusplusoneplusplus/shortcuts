/**
 * `RemoteCopilotRun` (`src/copilot-remote-run.ts`): how it reads a turn's
 * lines, answers questions and fails. Whole turns run through the real
 * coc-server in coc's
 * `test/conformance/rust-front-copilot-turns.conformance.test.ts`.
 */

import { describe, expect, it } from 'vitest';

import { RemoteCopilotRun, type CopilotRunHandlers } from '../src/copilot-remote-run';
import type { InternalChannelClient } from '../src/internal-channel';

const REQUEST = { prompt: 'hi', timeoutMs: 1, deadline: 1, cwd: '/', cocHome: '/h', tempDir: '/t', interceptTools: [] };

/** A run on a channel the test drives by hand; `seen` lists what the handlers got. */
function start(overrides: Partial<CopilotRunHandlers> = {}, answer: (op: string) => unknown = () => ({})) {
    const calls: Array<{ op: string; body: Record<string, unknown> }> = [];
    const seen: unknown[][] = [];
    let push!: (line: unknown) => void;
    let end!: (error?: Error) => void;
    let closed = false;
    const channel = {
        stream: (_area: string, op: string, body: Record<string, unknown>, onLine: (line: unknown) => void, signal: AbortSignal) => {
            calls.push({ op, body });
            push = onLine;
            return new Promise<void>((resolve, reject) => {
                end = error => (error ? reject(error) : resolve());
                signal.addEventListener('abort', () => { closed = true; reject(new Error('the call was cancelled')); });
            });
        },
        call: async (_area: string, op: string, body: Record<string, unknown>) => {
            calls.push({ op, body });
            return answer(op);
        },
    } as unknown as InternalChannelClient;
    const note = (name: string) => (...args: unknown[]) => { seen.push([name, ...args]); };
    const run = new RemoteCopilotRun(channel, 'conn-1', REQUEST, {
        onSession: note('session'), onRunning: note('running'), onChunk: note('chunk'), onTool: note('tool'), onUsage: note('usage'),
        onCompaction: note('compaction'), onBackgroundTasks: note('background'), onOauth: note('oauth'), onLog: note('log'),
        onQuestion: () => null,
        ...overrides,
    });
    return { run, calls, seen, push: (line: unknown) => push(line), end: (error?: Error) => end(error), isClosed: () => closed };
}

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

describe('RemoteCopilotRun', () => {
    it('passes lines on in order and resolves with the result', async () => {
        const t = start();
        expect(t.calls[0]).toEqual({ op: 'run', body: { conn: 'conn-1', run: expect.stringMatching(/^run-/), request: JSON.stringify(REQUEST) } });
        for (const line of [
            { kind: 'started' }, { kind: 'session', sessionId: 's' }, { kind: 'running' }, { kind: 'chunk', text: 'a' },
            { kind: 'tool', event: '{"z":1,"a":2}', content: 'raw' }, { kind: 'tool', event: '{}', content: null },
            { kind: 'usage', usage: '{"currentTokens":1}' }, { kind: 'backgroundTasks' }, { kind: 'backgroundTasks', shells: '[{"id":"x"}]' },
            { kind: 'ping' }, { kind: 'done', result: '{"success":true}' },
        ]) t.push(line);
        t.end();
        await expect(t.run.done).resolves.toEqual({ success: true });
        expect(t.seen).toEqual([
            ['session', 's'], ['running'], ['chunk', 'a'], ['tool', { z: 1, a: 2 }, 'raw'], ['tool', {}, undefined],
            ['usage', { currentTokens: 1 }], ['background', undefined], ['background', [{ id: 'x' }]],
        ]);
    });

    it('answers questions with the result or the error of the handler', async () => {
        const t = start({
            onQuestion: async (type, payload) => {
                if (type === 'permission') throw new Error('no handler');
                return type === 'inventory' ? undefined : payload;
            },
        });
        t.push({ kind: 'started' });
        t.push({ kind: 'ask', id: 1, type: 'userInput', payload: '{"q":1}' });
        t.push({ kind: 'ask', id: 2, type: 'permission', payload: '{}' });
        t.push({ kind: 'ask', id: 3, type: 'inventory', payload: '{}' });
        await settle();
        const run = t.calls[0].body.run;
        expect(t.calls.slice(1).sort((a, b) => Number(a.body.id) - Number(b.body.id))).toEqual([
            { op: 'answer', body: { run, id: 1, result: '{"q":1}' } },
            { op: 'answer', body: { run, id: 2, error: 'no handler' } },
            { op: 'answer', body: { run, id: 3, result: 'null' } },
        ]);
        t.push({ kind: 'done', result: '{}' });
        t.end();
        await t.run.done;
    });

    it('holds a cancel until coc-server knows the run', async () => {
        const t = start();
        t.run.cancel();
        await settle();
        expect(t.calls.map(call => call.op)).toEqual(['run']);
        t.push({ kind: 'started' });
        await settle();
        expect(t.calls.map(call => call.op)).toEqual(['run', 'cancel']);
        t.push({ kind: 'done', result: '{}' });
        t.end();
        await t.run.done;
    });

    it('steers and stops, and says when a stop failed', async () => {
        const t = start({}, op => (op === 'steer' ? { steered: true } : op === 'detach' ? { error: 'not now' } : {}));
        t.push({ kind: 'started' });
        await expect(t.run.steer({ prompt: 'left' })).resolves.toBe(true);
        expect(t.calls[1].body.message).toBe('{"prompt":"left"}');
        await expect(t.run.abort()).resolves.toBeUndefined();
        await expect(t.run.detach()).rejects.toThrow('not now');
        t.push({ kind: 'done', result: '{}' });
        t.end();
        await t.run.done;
    });

    it('fails with an error that names the switch when coc-server cannot run it', async () => {
        const lost = start();
        lost.end(new Error('unreachable'));
        await expect(lost.run.done).rejects.toThrow('Copilot turn could not run in coc-server (COC_TURN_OWNER_COPILOT=server): unreachable');
        const cut = start();
        cut.end();
        await expect(cut.run.done).rejects.toThrow('COC_TURN_OWNER_COPILOT=server');
    });

    it("ends the turn with a handler's own error", async () => {
        const t = start({ onSession: () => { throw new Error('store is gone'); } });
        t.push({ kind: 'started' });
        t.push({ kind: 'session', sessionId: 's' });
        await expect(t.run.done).rejects.toThrow('store is gone');
        expect(t.isClosed()).toBe(true);
    });
});
