/**
 * Decision cards: request_decision stores an open card on the chat (its own
 * envelope key, so a metadata write never drops it), close_decision answers
 * or withdraws it, and the chat summary counts open cards.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { SqliteProcessStore, type AIProcess } from '@plusplusoneplusplus/forge';
import {
    createCloseDecisionTool,
    createRequestDecisionTool,
    decisionMessage,
    settleDecision,
} from '../../../src/server/llm-tools/decision-tools';

type Handler = (args: unknown) => Promise<Record<string, unknown>>;
const run = (tool: { handler: unknown }, args: unknown) => (tool.handler as Handler)(args);

describe('decision tools', () => {
    let store: SqliteProcessStore;
    const now = () => new Date('2026-12-15T07:00:00Z');

    beforeEach(async () => {
        store = new SqliteProcessStore({ dbPath: ':memory:' });
        await store.addProcess({
            id: 'chat-1', type: 'chat', promptPreview: 'p', fullPrompt: 'p', status: 'completed',
            startTime: new Date('2026-12-15T06:00:00Z'), metadata: { workspaceId: 'group-p' },
        } as unknown as AIProcess);
    });

    afterEach(() => store.close?.());

    const ask = () => run(createRequestDecisionTool({ processId: 'chat-1', store, now }), {
        question: 'Ship the migration tonight?',
        options: [{ label: 'Ship now', consequence: 'Runs at 9 PM.' }, { label: 'Wait', consequence: 'Runs tomorrow.' }],
        recommended: 0,
        reason: 'CI is green.',
    });

    it('posts an open card that survives a metadata write and counts in the summary', async () => {
        const result = await ask();
        expect(result.posted).toBe(true);
        const id = result.decision_id as string;
        expect(id).toMatch(/^dec_/);
        await store.updateProcess('chat-1', { metadata: { workspaceId: 'group-p', liveStatus: { text: 'x' } } as AIProcess['metadata'] });
        const stored = (await store.getProcess('chat-1'))!.decisions!;
        expect(stored).toEqual([expect.objectContaining({ id, state: 'open', recommended: 0, reason: 'CI is green.', createdAt: '2026-12-15T07:00:00.000Z' })]);
        const { entries } = await store.getProcessSummaries!({ workspaceId: 'group-p' });
        expect(entries[0].openDecisionCount).toBe(1);
    });

    it('rejects bad cards', async () => {
        const tool = createRequestDecisionTool({ processId: 'chat-1', store });
        expect((await run(tool, { question: 'Q?', options: [{ label: 'A', consequence: '' }], recommended: 0 })).error).toMatch(/two to four/);
        expect((await run(tool, { question: 'Q?', options: [{ label: 'A', consequence: '' }, { label: 'B', consequence: '' }], recommended: 5 })).error).toMatch(/recommended/);
        expect((await run(tool, { question: ' ', options: [], recommended: 0 })).error).toMatch(/question/);
    });

    it('close_decision answers with a choice or withdraws, once', async () => {
        const first = (await ask()).decision_id as string;
        const second = (await ask()).decision_id as string;
        const close = createCloseDecisionTool({ processId: 'chat-1', store, now });
        expect(await run(close, { decision_id: first, chose: 1 })).toEqual({ decision_id: first, state: 'answered', chose: 'Wait' });
        expect(await run(close, { decision_id: second })).toEqual({ decision_id: second, state: 'closed' });
        expect((await run(close, { decision_id: second })).error).toMatch(/already closed/);
        expect((await run(close, { decision_id: 'dec_nope' })).error).toMatch(/no decision/);
        const stored = (await store.getProcess('chat-1'))!.decisions!;
        expect(stored.map(d => [d.state, d.chosen, d.answeredBy])).toEqual([['answered', 1, 'agent'], ['closed', undefined, 'agent']]);
        const { entries } = await store.getProcessSummaries!({ workspaceId: 'group-p' });
        expect(entries[0].openDecisionCount).toBeUndefined();
    });

    it('settles a tap and writes the message the chat receives', () => {
        const decisions = [{ id: 'dec_1', question: 'Q?', options: [{ label: 'A', consequence: '' }, { label: 'B', consequence: '' }], recommended: 0, state: 'open' as const, createdAt: '' }];
        const settled = settleDecision(decisions, 'dec_1', { chosen: 1, by: 'user' }, '2026-12-15T07:01:00.000Z');
        expect(settled).toMatchObject({ state: 'answered', chosen: 1, answeredBy: 'user', settledAt: '2026-12-15T07:01:00.000Z' });
        expect(decisionMessage(settled, 1)).toBe('Decision: Q? → B');
        expect(() => settleDecision(decisions, 'dec_1', { chosen: 0, by: 'user' }, '')).toThrow(/already answered/);
    });
});
