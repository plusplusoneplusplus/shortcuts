/** Which chat turns coc-server is given, and what is told back and forth about one. */
import { describe, expect, it, vi } from 'vitest';
import type { InternalChannelClient } from '@plusplusoneplusplus/coc-native';
import type { QueuedTask } from '@plusplusoneplusplus/forge';
import { ServerTurnResult, ServerTurns } from '../../../src/server/executors/server-turns';

const owners = vi.hoisted(() => ({ queue: 'node', turns: 'node' }));
vi.mock('@plusplusoneplusplus/coc-native', async importOriginal => ({
    ...await importOriginal<object>(), storeOwner: () => owners.queue, turnOwner: () => owners.turns,
}));

const task = (payload: object = {}): QueuedTask => ({
    id: 't1', type: 'chat', priority: 'normal', status: 'running', createdAt: 5, config: { model: 'm' },
    payload: { kind: 'chat', mode: 'autopilot', prompt: 'hi', ...payload },
} as unknown as QueuedTask);

function setup() {
    const call = vi.fn(async (_area: string, _op: string, _body: unknown): Promise<unknown> => null);
    const turns = new ServerTurns(() => ({ call }) as unknown as InternalChannelClient);
    const lines: unknown[] = [];
    const withdraw = turns.offer('t1', ['copilot'], line => lines.push(line));
    return { call, turns, lines, withdraw };
}

const START = { processId: 'p1', provider: 'copilot', signIns: false } as const;

describe('ServerTurns', () => {
    it('gives coc-server the plain chat turns of the providers it named, while it waits', () => {
        const { turns, withdraw } = setup();
        expect(turns.takes(task(), 'copilot')).toBe(true);
        expect(turns.takes(task({ processId: 'p1' }), 'copilot')).toBe(true);
        expect(turns.takes(task(), 'claude')).toBe(false);
        expect(turns.takes({ ...task(), id: 'other' }, 'copilot')).toBe(false);
        withdraw();
        expect(turns.takes(task(), 'copilot')).toBe(false);
    });

    it.each([
        ['a comment chat', { tools: ['resolve-comments'] }],
        ['a note chat', { context: { noteChat: { notePath: 'a.md' } } }],
        ['a commit chat', { context: { commitChat: { commitHash: 'abc' } } }],
        ['a chat that writes a task file', { context: { taskGeneration: {} } }],
        ['a Ralph iteration', { mode: 'ralph', context: { ralph: { sessionId: 's' } } }],
        ['a chat with a script before it', { beforeScript: 'make' }],
        ['a chat with a script after it', { afterScript: 'make' }],
        ['a chat with actions after it', { postActions: [{ type: 'skill', skillName: 'impl' }] }],
    ])('gives coc-server %s', (_name, payload) => {
        expect(setup().turns.takes(task(payload), 'copilot')).toBe(true);
    });

    it.each([
        ['a task that is no chat', { kind: 'run-script', script: 'ls' }],
    ])('keeps %s here', (_name, payload) => {
        expect(setup().turns.takes(task(payload), 'copilot')).toBe(false);
    });

    it('says when a stop of the chat is over, also when it fails', async () => {
        const { turns, call } = setup();
        await turns.stopped('p1');
        let fail: (error: Error) => void = () => undefined;
        call.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
        const stop = turns.stop('p1');
        const over = vi.fn();
        const stopped = turns.stopped('p1').then(over);
        await turns.stopped('p2');
        expect(over).not.toHaveBeenCalled();
        fail(new Error('gone'));
        await expect(stop).rejects.toThrow('gone');
        await stopped;
        expect(over).toHaveBeenCalled();
    });

    it('hands the turn over, passes its events on, and ends with it', async () => {
        const { turns, lines } = setup();
        const events: unknown[] = [];
        expect(turns.hasRun('t1')).toBe(false);
        const ended = turns.run(task(), { ...START, metadata: { type: 'chat' } }, event => events.push(event));
        expect(lines).toEqual([{ turn: {
            processId: 'p1', metadata: { type: 'chat' }, signIns: false, enqueuedAt: 5,
            payload: JSON.stringify({ kind: 'chat', mode: 'autopilot', prompt: 'hi', provider: 'copilot' }), config: '{"model":"m"}',
        } }]);
        expect(await turns.event({ task: 't1', event: { kind: 'prepared', systemPrompt: 's' } })).toEqual({});
        expect(events).toEqual([{ kind: 'prepared', systemPrompt: 's' }]);
        expect(await turns.ended({ task: 't1', end: { outcome: 'done', response: 'yes' } })).toEqual({});
        expect(await ended).toEqual({ outcome: 'done', response: 'yes' });
        expect(turns.hasRun('t1')).toBe(true);
    });

    it('fails a turn nobody waits for, and one it already handed over', async () => {
        const { turns, withdraw } = setup();
        void turns.run(task(), START, () => undefined);
        expect((await turns.run(task(), START, () => undefined)).outcome).toBe('failed');
        withdraw();
        expect((await turns.run(task(), START, () => undefined)).outcome).toBe('failed');
    });

    it('hands a dream over, and answers its result or why it failed', async () => {
        const { turns, lines } = setup();
        const dream = task({ kind: 'dream-run', workspaceId: 'w1', trigger: 'idle' });
        const job = { workspaceId: 'w1', trigger: 'idle', provider: 'copilot' } as const;
        expect(turns.takes(dream, 'copilot')).toBe(true);
        expect(turns.takes(dream, 'claude')).toBe(false);
        const made = turns.dream(dream, job);
        expect(lines).toEqual([{ turn: { job: JSON.stringify(job), codexBaseUrl: expect.any(String) } }]);
        await turns.ended({ task: 't1', end: { outcome: 'done', response: '{"response":"Dreamt."}' } });
        expect(await made).toEqual({ response: 'Dreamt.' });
        await expect(turns.dream(dream, job)).rejects.toThrow('no longer waiting');
    });

    it('refuses events and ends it cannot read', async () => {
        const { turns } = setup();
        expect(await turns.event({ task: 't1' })).toBeUndefined();
        expect(await turns.ended({ task: 't1', end: { outcome: 'maybe' } })).toBeUndefined();
    });

    it('answers `steered` once the messages on their way have been answered', async () => {
        const { turns, call } = setup();
        let answer!: (taken: boolean) => void;
        call.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
        const steer = turns.steer('p1', 's1', 'hurry');
        expect(call).toHaveBeenCalledWith('chat_turns', 'steer', { processId: 'p1', steeringId: 's1', text: 'hurry', attachments: [] });
        const told = vi.fn();
        const steered = turns.event({ task: 't1', event: { kind: 'steered' } }).then(told);
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(told).not.toHaveBeenCalled();
        answer(true);
        expect(await steer).toBe(true);
        await steered;
        expect(told).toHaveBeenCalledWith({});
    });

    it('has coc-server leave a chat only when it could have run it', async () => {
        const { turns, call } = setup();
        await turns.leave({ ...task(), id: 'other' }, 'p1');
        expect(call).not.toHaveBeenCalled();
        await turns.leave(task(), 'p1');
        expect(call).toHaveBeenCalledWith('chat_turns', 'leave', { processId: 'p1' });
    });

    it('releases an idle chat in coc-server without a task offer', async () => {
        const { turns, call, withdraw } = setup();
        withdraw();
        Object.assign(owners, { queue: 'server', turns: 'server' });
        const ids = Array.from({ length: 50 }, (_, i) => `p${i}`);
        await turns.closeWarm(ids);
        expect(call).toHaveBeenCalledOnce();
        expect(call).toHaveBeenCalledWith('chat_turns', 'leave', { processIds: ids });
        Object.assign(owners, { queue: 'node', turns: 'node' });
        call.mockClear();
        await turns.closeWarm(['p1']);
        expect(call).not.toHaveBeenCalled();
    });
});

describe('ServerTurnResult', () => {
    it('is the answer, or throws why there is none', () => {
        expect(new ServerTurnResult({ outcome: 'done', response: 'yes', sessionId: 's' })).toMatchObject({ response: 'yes', sessionId: 's' });
        expect(() => new ServerTurnResult({ outcome: 'failed', message: 'no model' })).toThrow('no model');
    });

    it.each([
        ['copilot', 'server', 'server', true],
        ['claude', 'server', 'server', true],
        ['codex', 'server', 'server', false],
        ['copilot', 'node', 'server', false],
        ['copilot', 'server', 'node', false],
    ] as const)('compacts a %s chat with the queue in %s and its turns in %s: %s', (provider, queue, turns, expected) => {
        Object.assign(owners, { queue, turns });
        expect(setup().turns.compacts(provider)).toBe(expected);
    });

    it('waits for a compaction as long as it takes', async () => {
        const { call, turns } = setup();
        await turns.compact('p1', 'completed', 'keep names');
        expect(call).toHaveBeenCalledWith('chat_turns', 'compact', { processId: 'p1', priorStatus: 'completed', instructions: 'keep names' }, 0);
    });
});
