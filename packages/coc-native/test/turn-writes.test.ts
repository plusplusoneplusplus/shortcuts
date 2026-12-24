/**
 * `TurnWrites` (`src/turn-writes.ts`) against a stand-in channel: what it
 * asks coc-server for, how it feeds the store's bus from the live turn, and
 * that a turn coc-server cannot take fails naming the switch. The real
 * coc-server is in coc's `rust-front-codex-turn-writes.conformance.test.ts`.
 */

import { describe, expect, it } from 'vitest';

import type { InternalChannelClient } from '../src/internal-channel';
import { TurnWrites } from '../src/turn-writes';

interface Fake {
    calls: Array<[string, Record<string, unknown>]>;
    line(line: unknown): void;
    end(error?: Error): void;
    channel: () => InternalChannelClient;
}

function fake(answers: Record<string, unknown> = {}, refuse?: Error): Fake {
    const calls: Fake['calls'] = [];
    let onLine: (line: unknown) => void = () => undefined;
    let finish: (error?: Error) => void = () => undefined;
    const client = {
        stream(_area: string, op: string, body: Record<string, unknown>, lines: (line: unknown) => void) {
            calls.push([op, body]);
            if (refuse) return Promise.reject(refuse);
            onLine = lines;
            return new Promise<void>((resolve, reject) => { finish = error => (error ? reject(error) : resolve()); });
        },
        async call(_area: string, op: string, body: Record<string, unknown>) {
            calls.push([op, body]);
            const answer = answers[op];
            return (typeof answer === 'function' ? answer(body) : answer) ?? null;
        },
    };
    return { calls, line: line => onLine(line), end: error => finish(error), channel: () => client as unknown as InternalChannelClient };
}

function bus() {
    const seen: unknown[] = [];
    return { seen, bus: { event: (id: string, event: unknown) => { seen.push([id, event]); }, complete: (id: string, status: string, duration: string) => { seen.push([id, 'complete', status, duration]); } } };
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

describe('TurnWrites', () => {
    it('feeds the bus from the live turn and keeps the reply as the bus carried it', async () => {
        const front = fake();
        const writes = new TurnWrites(front.channel);
        const { seen, bus: target } = bus();
        writes.attach(target);
        expect(writes.attached).toBe(true);
        const begun = writes.begin('p');
        front.line({ live: null });
        await begun;
        expect(front.calls[0]).toEqual(['follow', { processId: 'p', begin: true }]);
        expect(writes.owns('p')).toBe(true);
        expect(writes.live('p')).toBeUndefined();

        const at = '2026-01-01T00:00:00.000Z';
        front.line({ event: JSON.stringify({ type: 'chunk', content: 'Hel' }), item: JSON.stringify({ type: 'content', timestamp: at, content: 'Hel' }) });
        front.line({ event: JSON.stringify({ type: 'chunk', content: 'lo' }), item: JSON.stringify({ type: 'content', timestamp: at, content: 'lo' }) });
        front.line({ event: JSON.stringify({ type: 'tool-start', toolCallId: 't' }), item: JSON.stringify({ type: 'tool-start', timestamp: at, toolCall: { id: 't', startTime: at } }) });
        const live = writes.live('p')!;
        expect(live.content).toBe('Hello');
        expect(live.timeline.map(item => item.type)).toEqual(['content', 'tool-start']);
        expect(live.timeline[0].content).toBe('Hello');
        expect(live.timeline[1].timestamp).toBeInstanceOf(Date);
        expect(live.timeline[1].toolCall.startTime).toBeInstanceOf(Date);
        expect(seen).toEqual([
            ['p', { type: 'chunk', content: 'Hel' }],
            ['p', { type: 'chunk', content: 'lo' }],
            ['p', { type: 'tool-start', toolCallId: 't' }],
        ]);

        // Node's own copies of the reply's events are dropped; the rest go out in order.
        expect(writes.emit('p', { type: 'chunk', content: 'x' } as never)).toBe(true);
        expect(writes.emit('p', { type: 'tool-complete' } as never)).toBe(true);
        expect(writes.emit('p', { type: 'suggestions', suggestions: ['a'] } as never)).toBe(true);
        expect(writes.emit('other', { type: 'suggestions' } as never)).toBe(false);
        await writes.flush('p', true);
        await tick();
        expect(front.calls.slice(1)).toEqual([
            ['publish', { processId: 'p', eventJson: '{"type":"suggestions","suggestions":["a"]}' }],
            ['flush', { processId: 'p', streaming: true }],
        ]);

        front.line({ finalized: true });
        expect(writes.live('p')).toBeUndefined();
        expect(writes.complete('p', 'completed', '1ms')).toBe(true);
        // Made after `complete`: held until the live turn's events end.
        expect(writes.emit('p', { type: 'token-usage' } as never)).toBe(true);
        await tick();
        expect(front.calls.at(-1)).toEqual(['publish', { processId: 'p', eventJson: '{"type":"complete","status":"completed","duration":"1ms"}' }]);
        front.line({ event: JSON.stringify({ type: 'complete', status: 'completed', duration: '1ms' }) });
        front.end();
        await tick();
        expect(seen.slice(3)).toEqual([['p', 'complete', 'completed', '1ms'], ['p', { type: 'token-usage' }]]);
        expect(writes.owns('p')).toBe(false);
    });

    it('keeps one turn across the messages of a running turn (`/goal` rounds)', async () => {
        const front = fake();
        const writes = new TurnWrites(front.channel);
        const { seen, bus: target } = bus();
        writes.attach(target);
        const at = '2026-01-01T00:00:00.000Z';
        const chunk = (text: string) => front.line({ event: JSON.stringify({ type: 'chunk', content: text }), item: JSON.stringify({ type: 'content', timestamp: at, content: text }) });

        const first = writes.begin('p');
        front.line({ live: null });
        await first;
        chunk('Round one. ');
        // The second round's message: the same turn, still followed from its first round.
        await writes.begin('p');
        await tick();
        expect(front.calls).toEqual([['follow', { processId: 'p', begin: true }]]);
        expect(writes.owns('p')).toBe(true);
        chunk('Round two.');
        expect(writes.live('p')!.content).toBe('Round one. Round two.');
        expect(writes.live('p')!.timeline.map(item => item.content)).toEqual(['Round one. Round two.']);
        expect(seen).toEqual([
            ['p', { type: 'chunk', content: 'Round one. ' }],
            ['p', { type: 'chunk', content: 'Round two.' }],
        ]);
    });

    it('starts a new turn once the earlier one is finished, and lets a begin still waiting finish first', async () => {
        const front = fake({ finish: { turnIndex: 0, allTurns: '[]' } });
        const writes = new TurnWrites(front.channel);
        writes.attach(bus().bus);
        const first = writes.begin('p');
        const again = writes.begin('p');
        front.line({ live: null });
        await Promise.all([first, again]);
        expect(front.calls).toEqual([['follow', { processId: 'p', begin: true }]]);

        await writes.finish('p', { role: 'assistant', content: 'a', timestamp: new Date(0), turnIndex: -1 }, undefined);
        const next = writes.begin('p', true);
        await tick();
        expect(front.calls.at(-1)).toEqual(['release', { processId: 'p' }]);
        front.end();
        await tick();
        expect(front.calls.at(-1)).toEqual(['follow', { processId: 'p', begin: true, waiting: true }]);
        front.line({ live: null });
        await next;
        expect(writes.owns('p')).toBe(true);
    });

    it('stores the final turn there and lets the chat go when the executor does', async () => {
        const front = fake({ finish: { turnIndex: 3, allTurns: '[{"role":"assistant","content":"a","timestamp":"2026-01-01T00:00:00.000Z","turnIndex":3,"timeline":[]}]' } });
        const writes = new TurnWrites(front.channel, 5);
        writes.attach(bus().bus);
        const begun = writes.begin('p');
        front.line({ live: null });
        await begun;
        writes.turnEnded('p');
        expect(writes.owns('p')).toBe(true);
        const stored = await writes.finish('p', { role: 'assistant', content: 'a', timestamp: new Date(0), turnIndex: -1, extra: 1 }, { status: 'completed', bogus: 1 });
        expect(stored!.turnIndex).toBe(3);
        expect(stored!.allTurns[0].timestamp).toBeInstanceOf(Date);
        expect(front.calls[1]).toEqual(['finish', {
            processId: 'p', filterStreaming: true,
            turnJson: '{"turnIndex":-1,"role":"assistant","content":"a","timestamp":"1970-01-01T00:00:00.000Z"}',
            updatesJson: '{"status":"completed"}', updateKeys: ['status'],
        }]);
        // No more writes of the reply.
        await writes.flush('p', true);
        expect(front.calls).toHaveLength(2);
        writes.turnEnded('p');
        await tick();
        expect(front.calls).toHaveLength(2);
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(front.calls.at(-1)).toEqual(['release', { processId: 'p' }]);
        front.end();
        await tick();
        expect(writes.owns('p')).toBe(false);
    });

    it('makes the process updates from the head coc-server reads, and again when it changed', async () => {
        const heads = ['{"id":"p","status":"running","startTime":"2026-01-01T00:00:00.000Z"}', '{"id":"p","status":"cancelling","startTime":"2026-01-01T00:00:00.000Z"}'];
        const front = fake({
            finish: (body: Record<string, unknown>) => body.headJson === heads[1]
                ? { turnIndex: 1, allTurns: '[]' }
                : { head: body.headJson === '' ? heads[0] : heads[1] },
        });
        const writes = new TurnWrites(front.channel);
        writes.attach(bus().bus);
        const begun = writes.begin('p');
        front.line({ live: null });
        await begun;
        const seen: unknown[] = [];
        const stored = await writes.finish('p', { role: 'assistant', content: 'a', timestamp: new Date(0) }, current => {
            seen.push(current);
            return { status: current.status === 'cancelling' ? 'cancelled' : 'completed' };
        });
        expect(stored).toEqual({ turnIndex: 1, allTurns: [] });
        expect(seen.map(head => (head as { status: string }).status)).toEqual(['running', 'cancelling']);
        expect((seen[0] as { startTime: unknown }).startTime).toBeInstanceOf(Date);
        const finishes = front.calls.filter(([op]) => op === 'finish').map(([, body]) => [body.headJson, body.updatesJson]);
        expect(finishes).toEqual([['', undefined], [heads[0], '{"status":"completed"}'], [heads[1], '{"status":"cancelled"}']]);
    });

    it('sends the calls of a tool script to an owned chat\'s reply', async () => {
        const front = fake({});
        const writes = new TurnWrites(front.channel);
        writes.attach(bus().bus);
        const event = { type: 'tool-start', toolCallId: 'n', parentToolCallId: 't' };
        writes.nested('p', event);
        const begun = writes.begin('p');
        front.line({ live: null });
        await begun;
        writes.nested('p', event);
        await tick();
        expect(front.calls.filter(([op]) => op === 'nested')).toEqual([['nested', { processId: 'p', eventJson: JSON.stringify(event) }]]);
    });

    it('notes on the reply of a turn coc-server runs by itself, in order and past a failure', async () => {
        const failures: string[] = [];
        const front = fake({ approval: () => { throw new Error('no turn'); } });
        const writes = new TurnWrites(front.channel);
        writes.attach(bus().bus, message => failures.push(message));
        const notes = writes.noteOn('q');
        notes.nested({ type: 'tool-start', toolCallId: 'n' });
        notes.approval({ toolName: 'mcp_call', outcome: 'allow' });
        notes.nested({ type: 'tool-complete', toolCallId: 'n' });
        await tick();
        expect(front.calls).toEqual([
            ['nested', { processId: 'q', eventJson: '{"type":"tool-start","toolCallId":"n"}' }],
            ['approval', { processId: 'q', toolName: 'mcp_call', outcome: 'allow' }],
            ['nested', { processId: 'q', eventJson: '{"type":"tool-complete","toolCallId":"n"}' }],
        ]);
        expect(failures).toEqual([expect.stringContaining('did not take approval for q')]);
    });

    it('puts an approval and a tool\'s progress on the reply\'s rows as coc-server did', async () => {
        const front = fake({ approval: { stamped: 't' } });
        const writes = new TurnWrites(front.channel);
        const { seen, bus: target } = bus();
        writes.attach(target);
        const begun = writes.begin('p');
        front.line({ live: null });
        await begun;
        const at = '2026-01-01T00:00:00.000Z';
        front.line({ event: JSON.stringify({ type: 'tool-start', toolCallId: 't' }), item: JSON.stringify({ type: 'tool-start', timestamp: at, toolCall: { id: 't', status: 'running', startTime: at } }) });
        expect(writes.approval('p', { toolName: 'ask_user', outcome: 'allow' })).toBe(true);
        expect(writes.approval('other', { toolName: 'ask_user', outcome: 'allow' })).toBe(false);
        await tick();
        expect(front.calls.at(-1)).toEqual(['approval', { processId: 'p', toolName: 'ask_user', outcome: 'allow' }]);
        expect(writes.live('p')!.timeline[0].toolCall.approvalOutcome).toBe('allow');
        // Node's own progress is dropped; coc-server's updates the row in place.
        expect(writes.emit('p', { type: 'tool-progress', toolCallId: 't', progressMessage: 'mine' } as never)).toBe(true);
        front.line({ event: JSON.stringify({ type: 'tool-progress', toolCallId: 't', progressMessage: 'half' }) });
        expect(writes.live('p')!.timeline).toHaveLength(1);
        expect(writes.live('p')!.timeline[0].toolCall.progressMessage).toBe('half');
        expect(seen.at(-1)).toEqual(['p', { type: 'tool-progress', toolCallId: 't', progressMessage: 'half' }]);
        expect(front.calls.some(([op]) => op === 'publish')).toBe(false);
    });

    it('fails a turn coc-server cannot take, naming the switch', async () => {
        const writes = new TurnWrites(fake({}, new Error('coc-server is not there')).channel);
        await expect(writes.begin('p')).rejects.toThrow('no process store follows it');
        writes.attach(bus().bus);
        await expect(writes.begin('p')).rejects.toThrow('coc-server could not write this turn (COC_STORE_OWNER_SQLITE=server): coc-server is not there');
        expect(writes.owns('p')).toBe(false);
    });
});
