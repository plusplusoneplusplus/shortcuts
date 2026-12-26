import { describe, expect, it, vi } from 'vitest';
import type { AskUserEmitControl, AskUserSSEPayload } from '../../../src/server/llm-tools/ask-user-tool';
import { APIError } from '../../../src/server/errors';
import { FrontMessaging, type FrontMessagingActs } from '../../../src/server/messaging/front-messaging';

const ORIGIN = { connector: 'whatsapp' as const, chatKey: '1@g.us' };
const question = (questionId: string) => ({ questionId, batchId: 'b', question: '?', type: 'text' }) as unknown as AskUserSSEPayload;

/** `coc-server`'s side is `answer`; `order` has every step in the order it happened. */
function setup(answer: (op: string, input: any) => unknown = () => null, chats: Record<string, any> = {}, over: Partial<FrontMessagingActs> = {}) {
    const order: unknown[] = [];
    const store = {
        getProcess: async (id: string) => chats[id],
        updateProcess: vi.fn(async (id: string, change: object) => { Object.assign(chats[id], change); }),
    };
    const messaging = new FrontMessaging({
        store: store as never,
        queueStored: async () => { order.push('stored'); },
        channel: {
            call: async (name: string, op: string, body: any) => {
                expect(name).toBe('messaging');
                const input = JSON.parse(body.input);
                order.push([op, input]);
                return await answer(op, input) as never;
            },
        },
    });
    const compact = vi.fn<FrontMessagingActs['compact']>();
    const queries = messaging.front({ answerQuestions: async () => true, compact, ...over }).queries!;
    const ask = (name: string, input: object) => queries[name]({ input: JSON.stringify(input) });
    return { messaging, order, ask, compact, queries, chats };
}

/** A turn that waits for `ids`. */
function waiting(ids: string[]) {
    const open = new Map(ids.map(id => { const settled = Promise.withResolvers<void>(); return [id, settled] as const; }));
    let cancelled = () => {};
    const settle = (id: string) => { const one = open.get(id); open.delete(id); one?.resolve(); return !!one; };
    const control = {
        isPending: (id: string) => open.has(id),
        waitFor: (id: string) => open.get(id)?.promise ?? Promise.resolve(),
        answer: vi.fn(settle), skip: vi.fn(settle), resolveUnavailable: vi.fn(settle),
        onCancelAll: (listener: () => void) => { cancelled = listener; return () => {}; },
    } satisfies AskUserEmitControl;
    return { control, settle, end: () => cancelled() };
}

describe('jobs', () => {
    it('are handed over once coc-server has the queue they are in', async () => {
        const { messaging, order } = setup();
        await messaging.restore();
        const job = { processId: 'p', workspaceId: 'w1', origin: ORIGIN, taskId: 't' };
        await messaging.track(job);
        const result = { ...job, receiptId: 'r', repo: 'A', title: 'T', body: 'half \ud800 pair', status: 'completed' as const };
        await messaging.queueResult(result);
        await messaging.reconcile();
        expect(order).toEqual(['stored', ['restore', {}], 'stored', ['track', job], ['queue-result', result], ['reconcile', {}]]);
    });

    it('fail with coc-server, so that a result is not taken as told', async () => {
        const { messaging } = setup(() => { throw new Error('gone'); });
        await expect(messaging.queueResult({
            processId: 'p', workspaceId: 'w1', origin: ORIGIN, receiptId: 'r', repo: 'A', title: 'T', body: 'b', status: 'completed',
        })).rejects.toThrow('gone');
    });
});

describe('questions', () => {
    it('go where their turn came from', async () => {
        const { messaging } = setup((op, { requestId }) => op === 'origin' && requestId === 't1' ? JSON.stringify(ORIGIN) : null);
        expect(await messaging.locateOrigin({ processId: 'p', requestId: 't1' })).toEqual(ORIGIN);
        expect(await messaging.owns({ processId: 'p', requestId: 't1' })).toBe(true);
        expect(await messaging.owns({ processId: 'p', requestId: 't2' })).toBe(false);
    });

    it('stay in the dashboard when coc-server fails', async () => {
        const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
        const { messaging } = setup(() => { throw new Error('gone'); });
        expect(await messaging.relay({ processId: 'p', requestId: 't1', questions: [question('q1')] })).toBe(false);
        expect(logged).toHaveBeenCalledOnce();
        logged.mockRestore();
    });

    it('that a turn waits for are answered here and there', async () => {
        const { messaging, order, ask, chats } = setup(op => op === 'ask' ? true : null, { p: { pendingAskUser: ['q1', 'q2', 'q3', 'q4'].map(question) } });
        const { control, settle, end } = waiting(['q1', 'q2', 'q3', 'q4']);
        expect(await messaging.relay({ processId: 'p', requestId: 't1', questions: ['q1', 'q2', 'q3', 'q4'].map(question), control })).toBe(true);
        const { held } = (order[0] as [string, { held: string }])[1];

        expect(await ask('messaging-held-answer', { held, questionId: 'q1', outcome: { answer: 'yes' } })).toBe(true);
        expect(control.answer).toHaveBeenCalledWith('q1', 'yes');
        expect(await ask('messaging-held-answer', { held, questionId: 'q2', outcome: { skipped: true } })).toBe(true);
        expect(control.skip).toHaveBeenCalledWith('q2');
        expect(await ask('messaging-held-answer', { held, questionId: 'q3', outcome: { unavailable: true } })).toBe(true);
        expect(control.resolveUnavailable).toHaveBeenCalledWith('q3');
        expect(chats.p.pendingAskUser).toEqual([question('q4')]);

        settle('q4');
        await vi.waitFor(() => expect(order).toContainEqual(['question-settled', { held, questionId: 'q4' }]));
        expect(await ask('messaging-held-answer', { held, questionId: 'q4', outcome: { answer: 'late' } })).toBe(false);
        end();
        await vi.waitFor(() => expect(order.at(-1)).toEqual(['turn-ended', { held }]));
        expect(await ask('messaging-held-answer', { held, questionId: 'q4', outcome: { answer: 'late' } })).toBe(false);
    });

    it('that wait in their chat are answered like in the dashboard', async () => {
        const answerQuestions = vi.fn(async () => true);
        const { ask } = setup(undefined, {}, { answerQuestions });
        const answers = [{ questionId: 'q1', answer: 'yes' }];
        expect(await ask('messaging-answers', { processId: 'p', batchId: 'b', answers })).toBe(true);
        expect(answerQuestions).toHaveBeenCalledWith('p', 'b', answers);
    });
});

describe('compacting', () => {
    const chat = { id: 'c', metadata: { workspaceId: 'w' } };

    it('compacts a chat and says how it went', async () => {
        const { queries, compact } = setup(undefined, { c: chat });
        const ask = queries['messaging-compact'];
        const origin = { connector: 'whatsapp', chatKey: 'k' };
        compact.mockResolvedValueOnce({ result: {}, tokensBefore: 9, tokensAfter: 3 } as never);
        expect(await ask({ chatId: 'c', instructions: 'short', origin })).toEqual({ outcome: 'done', tokensBefore: 9, tokensAfter: 3 });
        expect(compact).toHaveBeenLastCalledWith(chat, 'short', origin);
        for (const state of ['queued', 'running']) {
            compact.mockResolvedValueOnce({ result: { state }, taskId: 't' } as never);
            expect(await ask({ chatId: 'c', instructions: '', origin: null })).toEqual({ outcome: state });
        }
        expect(compact).toHaveBeenLastCalledWith(chat, undefined, undefined);
        expect(await ask({ chatId: 'gone' })).toBeUndefined();
    });

    it('says why a chat can\'t be compacted, and fails for anything else', async () => {
        const { queries, compact } = setup(undefined, { c: chat });
        const ask = queries['messaging-compact'];
        for (const [status, outcome] of [[400, 'noSession'], [409, 'busy'], [422, 'unsupported']] as const) {
            compact.mockRejectedValueOnce(new APIError(status, 'no'));
            expect(await ask({ chatId: 'c' })).toEqual({ outcome });
        }
        compact.mockRejectedValueOnce(new APIError(500, 'broken'));
        await expect(ask({ chatId: 'c' })).rejects.toThrow('broken');
    });
});
