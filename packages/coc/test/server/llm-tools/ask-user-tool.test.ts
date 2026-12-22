import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createAskUserTool, parseSensitiveInputReceipt, type AskUserPostedResult, type AskUserToolDeps, type AskUserSSEPayload, type AskUserEmitControl } from '../../../src/server/llm-tools/ask-user-tool';

describe('createAskUserTool', () => {
    let emitQuestions: ReturnType<typeof vi.fn>;
    let computeTurnIndex: ReturnType<typeof vi.fn>;
    let deps: AskUserToolDeps;

    beforeEach(() => {
        emitQuestions = vi.fn();
        computeTurnIndex = vi.fn().mockReturnValue(3);
        deps = { emitQuestions, computeTurnIndex };
    });

    it('returns a list-based ask_user tool schema', () => {
        const { tool } = createAskUserTool(deps);
        expect(tool.name).toBe('ask_user');
        expect(tool.overridesBuiltInTool).toBe(true);

        const params = tool.parameters as any;
        // Either `questions` (ask) or `close` (settle answered ones) is given.
        expect(params.required).toBeUndefined();
        expect(params.properties.questions.type).toBe('array');
        expect(params.properties.questions.items.required).toEqual(['question', 'type']);
        expect(params.properties.close.items.required).toEqual(['questionId', 'answer']);
    });

    it('tells the model to close a question the user answered in the chat', () => {
        const { tool } = createAskUserTool(deps);
        expect(tool.description).toContain('typing in the chat instead of on the card');
        expect(tool.description).toContain('`close`');
        expect(tool.description).toContain('Never close a question the user has not answered');
        expect(tool.description).not.toMatch(/omit answer/);
    });

    it('closes questions through closeQuestions without posting anything', async () => {
        const closeQuestions = vi.fn().mockResolvedValue({
            status: 'closed', closed: [{ questionId: 'q1', question: 'Which OS?', answer: 'Ubuntu', reason: 'answered-in-chat' }], notFound: [],
        });
        const { tool } = createAskUserTool({ ...deps, closeQuestions });
        const result = await tool.handler({ close: [{ questionId: ' q1 ', answer: 'Ubuntu' }] });
        expect(closeQuestions).toHaveBeenCalledWith([{ questionId: 'q1', answer: 'Ubuntu' }]);
        expect(emitQuestions).not.toHaveBeenCalled();
        expect(result).toMatchObject({ status: 'closed', closed: [{ questionId: 'q1', answer: 'Ubuntu' }] });
    });

    it('refuses a malformed or unsupported close call', async () => {
        const closeQuestions = vi.fn();
        const { tool } = createAskUserTool({ ...deps, closeQuestions });
        await expect(tool.handler({ close: [] })).rejects.toThrow('close requires');
        await expect(tool.handler({ close: [{ questionId: '' }] })).rejects.toThrow('close requires');
        await expect(tool.handler({ close: [{ questionId: 'q1' }], questions: [{ question: 'Q', type: 'text' }] })).rejects.toThrow('not both');
        expect(closeQuestions).not.toHaveBeenCalled();
        await expect(createAskUserTool(deps).tool.handler({ close: [{ questionId: 'q1' }] })).rejects.toThrow('not available');
    });

    it('posts the batch and returns at once with its ids, emitting no turn control', async () => {
        const { tool, hasPending } = createAskUserTool(deps);

        const result = await tool.handler({
            questions: [
                { question: 'Pick a color', type: 'select', options: [{ value: 'r', label: 'Red' }] },
                { question: 'Explain why', type: 'text' },
            ],
        });

        expect(emitQuestions).toHaveBeenCalledTimes(1);
        expect(emitQuestions.mock.calls[0]).toHaveLength(1);
        const payloads = emitQuestions.mock.calls[0][0] as AskUserSSEPayload[];
        expect(payloads).toHaveLength(2);
        expect(payloads[0].batchId).toBe(payloads[1].batchId);
        expect(payloads.map(p => p.index)).toEqual([0, 1]);
        expect(payloads.map(p => p.batchSize)).toEqual([2, 2]);
        expect(payloads.map(p => p.turnIndex)).toEqual([3, 3]);
        expect(result).toEqual({
            status: 'posted',
            batchId: payloads[0].batchId,
            questionIds: payloads.map(p => p.questionId),
            guidance: expect.stringMatching(/do not wait, poll, or ask the same question again/i),
        });
        // Nothing waits on a posted batch, so the turn can end.
        expect(hasPending()).toBe(false);
    });

    it('gives each posted call its own batch', async () => {
        const { tool } = createAskUserTool(deps);
        const first = await tool.handler({ questions: [{ question: 'Q1', type: 'yes-no' }] }) as AskUserPostedResult;
        const second = await tool.handler({ questions: [{ question: 'Q2', type: 'confirm' }] }) as AskUserPostedResult;
        expect(first.batchId).not.toBe(second.batchId);
    });

    it('surfaces an emit failure as a tool error', async () => {
        const { tool } = createAskUserTool({ ...deps, emitQuestions: () => { throw new Error('store down'); } });
        await expect(tool.handler({ questions: [{ question: 'Q1', type: 'text' }] })).rejects.toThrow('store down');
    });

    it('tells the model the call returns before the answers', () => {
        const { tool } = createAskUserTool(deps);
        expect(tool.description).toContain('returns at once without the answers');
    });

    it('rejects empty question lists', async () => {
        const { tool } = createAskUserTool(deps);
        await expect(tool.handler({ questions: [] })).rejects.toThrow(/at least one question/);
    });

    // ========================================================================
    // Non-interactive turns (cron / wakeup / trigger ticks)
    // ========================================================================

    describe('non-interactive turns', () => {
        it('resolves immediately as unavailable without emitting or pending', async () => {
            const { tool, hasPending } = createAskUserTool({ ...deps, isInteractive: () => false });

            const responses = await tool.handler({ questions: [{ question: 'Proceed?', type: 'confirm' }] });

            expect(responses).toHaveLength(1);
            expect(responses[0]).toMatchObject({ answer: null, skipped: true, reason: 'unavailable' });
            expect(responses[0].questionId).toEqual(expect.any(String));
            expect(responses[0].guidance).toBeTruthy();
            expect(emitQuestions).not.toHaveBeenCalled();
            expect(hasPending()).toBe(false);
        });

        it('returns one response per question with order preserved', async () => {
            const { tool } = createAskUserTool({ ...deps, isInteractive: () => false });

            const responses = await tool.handler({
                questions: [
                    { question: 'Q1', type: 'text' },
                    { question: 'Q2', type: 'text' },
                    { question: 'Q3', type: 'yes-no' },
                ],
            });

            expect(responses).toHaveLength(3);
            expect(new Set(responses.map(r => r.questionId)).size).toBe(3);
            expect(responses.every(r => r.reason === 'unavailable')).toBe(true);
        });

        it('reports the question count through onUnavailable', async () => {
            const onUnavailable = vi.fn();
            const { tool } = createAskUserTool({ ...deps, isInteractive: () => false, onUnavailable });

            await tool.handler({ questions: [{ question: 'Q1', type: 'text' }, { question: 'Q2', type: 'text' }] });

            expect(onUnavailable).toHaveBeenCalledWith(2);
        });

        it.each([
            ['true', () => true],
            ['omitted', undefined],
        ])('posts as usual when isInteractive is %s', async (_label, isInteractive) => {
            const { tool } = createAskUserTool({ ...deps, ...(isInteractive ? { isInteractive } : {}) });
            await expect(tool.handler({ questions: [{ question: 'Pick', type: 'text' }] })).resolves.toMatchObject({ status: 'posted' });
            expect(emitQuestions).toHaveBeenCalledTimes(1);
        });

        it('keeps the tool description mode-neutral', () => {
            const { tool } = createAskUserTool(deps);
            // The description is part of the serialized tool block. It must not
            // mention a chat mode, or the block stops being mode-invariant in
            // spirit even while it stays byte-identical.
            expect(tool.description).not.toMatch(/autopilot/i);
            expect(tool.description).toContain('never in unattended or automated runs');
        });
    });
});

describe('createAskUserTool sensitive-input', () => {
    const cookieQuestion = {
        question: 'Paste your example.com cookies',
        type: 'sensitive-input' as const,
        sink: 'browser.cookies' as const,
        sinkArgs: { domain: ' example.com ', viewId: 'view-1' },
    };

    function setup(overrides: Partial<AskUserToolDeps> = {}) {
        const emitQuestions = vi.fn();
        const deps: AskUserToolDeps = {
            emitQuestions,
            computeTurnIndex: () => 0,
            isSensitiveInputEnabled: () => true,
            ...overrides,
        };
        return { emitQuestions, ...createAskUserTool(deps) };
    }

    it('keeps the default schema unchanged when the flag is off or unset', () => {
        for (const deps of [{}, { isSensitiveInputEnabled: () => false }]) {
            const params = createAskUserTool({ emitQuestions: vi.fn(), computeTurnIndex: () => 0, ...deps }).tool.parameters as any;
            const item = params.properties.questions.items;
            expect(item.properties.type.enum).toEqual(['select', 'multi-select', 'yes-no', 'confirm', 'text', 'textarea']);
            expect(item.properties.sink).toBeUndefined();
            expect(item.properties.sinkArgs).toBeUndefined();
        }
    });

    it('lists sensitive-input with its sink and sinkArgs when the flag is on', () => {
        const { tool } = setup();
        const item = (tool.parameters as any).properties.questions.items;
        expect(item.properties.type.enum).toContain('sensitive-input');
        expect(item.properties.sink.enum).toEqual(['browser.cookies']);
        expect(item.properties.sinkArgs.required).toEqual(['domain']);
        expect(tool.description).toContain('sensitive-input');
    });

    it('refuses sensitive-input when the flag is off', async () => {
        const { tool, emitQuestions } = setup({ isSensitiveInputEnabled: () => false });
        await expect(tool.handler({ questions: [cookieQuestion] })).rejects.toThrow(/not enabled/);
        expect(emitQuestions).not.toHaveBeenCalled();
    });

    it('re-reads the flag at call time', async () => {
        let enabled = true;
        const { tool } = setup({ isSensitiveInputEnabled: () => enabled });
        enabled = false;
        await expect(tool.handler({ questions: [cookieQuestion] })).rejects.toThrow(/not enabled/);
    });

    it.each([
        ['an unknown sink', { ...cookieQuestion, sink: 'secret.store' as any }, /sink/],
        ['a missing sink', { ...cookieQuestion, sink: undefined }, /sink/],
        ['missing sinkArgs', { ...cookieQuestion, sinkArgs: undefined }, /domain/],
        ['a blank domain', { ...cookieQuestion, sinkArgs: { domain: '  ' } }, /domain/],
        ['a non-string viewId', { ...cookieQuestion, sinkArgs: { domain: 'a.com', viewId: 3 as any } }, /viewId/],
    ])('rejects %s', async (_label, question, error) => {
        const { tool, emitQuestions } = setup();
        await expect(tool.handler({ questions: [question] })).rejects.toThrow(error);
        expect(emitQuestions).not.toHaveBeenCalled();
    });

    it('emits sink and normalized sinkArgs, without options or defaultValue', async () => {
        const { tool, emitQuestions, cancelAll } = setup();
        const pending = tool.handler({
            questions: [{ ...cookieQuestion, options: [{ value: 'x', label: 'X' }], defaultValue: 'x' }],
        });
        const [payload] = emitQuestions.mock.calls[0][0] as AskUserSSEPayload[];
        expect(payload.type).toBe('sensitive-input');
        expect(payload.sink).toBe('browser.cookies');
        expect(payload.sinkArgs).toEqual({ domain: 'example.com', viewId: 'view-1' });
        expect(payload).not.toHaveProperty('options');
        expect(payload).not.toHaveProperty('defaultValue');
        cancelAll();
        await pending;
    });

    it('does not add sink fields to ordinary questions', async () => {
        const { tool, emitQuestions, cancelAll } = setup();
        const pending = tool.handler({ questions: [{ question: 'Name?', type: 'text' }] });
        const [payload] = emitQuestions.mock.calls[0][0] as AskUserSSEPayload[];
        expect(payload).not.toHaveProperty('sink');
        expect(payload).not.toHaveProperty('sinkArgs');
        cancelAll();
        await pending;
    });

    it('answers unavailable with desktop guidance on a non-interactive turn', async () => {
        const { tool, emitQuestions } = setup({ isInteractive: () => false });
        const [sensitive, plain] = await tool.handler({
            questions: [cookieQuestion, { question: 'Name?', type: 'text' }],
        });
        expect(emitQuestions).not.toHaveBeenCalled();
        expect(sensitive).toMatchObject({ answer: null, skipped: true, reason: 'unavailable' });
        expect(sensitive.guidance).toMatch(/CoC desktop/);
        expect(plain.guidance).not.toMatch(/CoC desktop/);
    });

    it('resolveUnavailable gives a pending sensitive-input question the desktop guidance', async () => {
        const { tool, emitQuestions } = setup();
        const pending = tool.handler({ questions: [cookieQuestion] });
        const [payloads, control] = emitQuestions.mock.calls[0] as [AskUserSSEPayload[], AskUserEmitControl];
        expect(control.resolveUnavailable(payloads[0].questionId)).toBe(true);
        const [response] = await pending;
        expect(response).toMatchObject({ questionId: payloads[0].questionId, skipped: true, reason: 'unavailable' });
        expect(response.guidance).toMatch(/CoC desktop/);
    });

    describe('receipts', () => {
        async function ask(extra: Partial<AskUserToolDeps> = {}) {
            const tools = setup(extra);
            const result = tools.tool.handler({ questions: [cookieQuestion] });
            const [payloads, control] = tools.emitQuestions.mock.calls[0] as [AskUserSSEPayload[], AskUserEmitControl];
            return { ...tools, result, questionId: payloads[0].questionId, control };
        }

        it('answers with { ok, sink, domain, count } built from the question', async () => {
            const { answerQuestions, result, questionId } = await ask();
            expect(answerQuestions([{ questionId, receipt: { ok: true, count: 2 } }])).toBe(true);
            const [response] = await result;
            expect(response).toEqual({
                questionId,
                skipped: false,
                answer: { ok: true, sink: 'browser.cookies', domain: 'example.com', count: 2 },
            });
        });

        it('answers a failed import with a reason code only', async () => {
            const { answerQuestions, result, questionId } = await ask();
            expect(answerQuestions([{ questionId, receipt: { ok: false, reason: 'invalid-input' } }])).toBe(true);
            const [response] = await result;
            expect(response.answer).toEqual({ ok: false, sink: 'browser.cookies', domain: 'example.com', reason: 'invalid-input' });
        });

        it.each([
            ['a plain answer', { answer: 'a=1; b=2' }],
            ['a receipt plus an answer', { answer: 'a=1', receipt: { ok: true, count: 1 } }],
            ['no receipt', {}],
            ['a receipt with extra keys', { receipt: { ok: true, count: 1, names: ['a'] } as any }],
            ['a negative count', { receipt: { ok: true, count: -1 } }],
            ['a fractional count', { receipt: { ok: true, count: 1.5 } }],
            ['a free-text reason', { receipt: { ok: false, reason: 'bad cookie a=1' } as any }],
            ['a count on a failure', { receipt: { ok: false, reason: 'import-failed', count: 1 } as any }],
        ])('rejects %s and keeps the question pending', async (_label, input) => {
            const { answerQuestions, cancelAll, result, questionId, control } = await ask();
            expect(answerQuestions([{ questionId, ...input }])).toBe(false);
            expect(control.isPending(questionId)).toBe(true);
            cancelAll();
            await result;
        });

        it('refuses single-answer paths so a relay cannot deliver the secret', async () => {
            const { answerQuestion, cancelAll, result, questionId, control } = await ask();
            expect(answerQuestion(questionId, 'a=1')).toBe(false);
            expect(control.answer(questionId, 'a=1')).toBe(false);
            expect(control.isPending(questionId)).toBe(true);
            cancelAll();
            await result;
        });

        it('keeps skip and need-more-context working', async () => {
            const skipped = await ask();
            expect(skipped.answerQuestions([{ questionId: skipped.questionId, skipped: true }])).toBe(true);
            expect((await skipped.result)[0]).toMatchObject({ skipped: true, reason: 'user-skipped', answer: null });

            const deferred = await ask();
            expect(deferred.answerQuestions([{ questionId: deferred.questionId, deferred: true, reason: 'needs-context' }])).toBe(true);
            expect((await deferred.result)[0]).toMatchObject({ deferred: true, reason: 'needs-context', answer: null });
        });

        it('waits on a whole batch that mixes a secret with ordinary questions', async () => {
            const { tool, emitQuestions, answerQuestions, hasPending } = setup();
            const result = tool.handler({ questions: [{ question: 'Name?', type: 'text' }, cookieQuestion] });
            await Promise.resolve();
            const [payloads, control] = emitQuestions.mock.calls[0] as [AskUserSSEPayload[], AskUserEmitControl];
            expect(control).toBeDefined();
            expect(hasPending()).toBe(true);
            expect(answerQuestions([
                { questionId: payloads[0].questionId, answer: 'Ada' },
                { questionId: payloads[1].questionId, skipped: true },
            ])).toBe(true);
            await expect(result).resolves.toMatchObject([{ answer: 'Ada' }, { skipped: true }]);
        });

        it('answers unavailable with desktop guidance when the dashboard has no bridge', async () => {
            const { answerQuestions, result, questionId } = await ask();
            expect(answerQuestions([{ questionId, skipped: true, reason: 'unavailable' }])).toBe(true);
            const [response] = await result;
            expect(response).toMatchObject({ skipped: true, reason: 'unavailable', answer: null });
            expect(response.guidance).toContain('CoC desktop');
        });

        it('rejects unavailable without skipped or on an ordinary question', async () => {
            const sensitive = await ask();
            expect(sensitive.answerQuestions([{ questionId: sensitive.questionId, reason: 'unavailable' }])).toBe(false);
            expect(sensitive.control.isPending(sensitive.questionId)).toBe(true);
            sensitive.cancelAll();
            await sensitive.result;

            const { tool, emitQuestions, answerQuestions, cancelAll } = setup();
            const result = tool.handler({ questions: [{ question: 'Name?', type: 'text' }] });
            const [payload] = emitQuestions.mock.calls[0][0] as AskUserSSEPayload[];
            expect(answerQuestions([{ questionId: payload.questionId, skipped: true, reason: 'unavailable' }])).toBe(false);
            cancelAll();
            await result;
        });

        it('rejects a receipt on an ordinary question', async () => {
            const { tool, emitQuestions, answerQuestions, cancelAll } = setup();
            const result = tool.handler({ questions: [{ question: 'Name?', type: 'text' }] });
            const [payload] = emitQuestions.mock.calls[0][0] as AskUserSSEPayload[];
            expect(answerQuestions([{ questionId: payload.questionId, answer: 'x', receipt: { ok: true, count: 1 } }])).toBe(false);
            cancelAll();
            await result;
        });
    });
});

describe('parseSensitiveInputReceipt', () => {
    it.each([
        [{ ok: true, count: 0 }, { ok: true, count: 0 }],
        [{ ok: false, reason: 'import-failed' }, { ok: false, reason: 'import-failed' }],
        [{ ok: true }, null],
        [{ ok: 'yes', count: 1 }, null],
        [[], null],
        ['{"ok":true,"count":1}', null],
        [null, null],
    ])('parses %j as %j', (input, expected) => {
        expect(parseSensitiveInputReceipt(input)).toEqual(expected);
    });
});


describe('textarea drafts', () => {
    it.each([123, [], null, 'é'.repeat(16385)])('rejects invalid defaultValue %j', async defaultValue => {
        const emitQuestions = vi.fn();
        const { tool } = createAskUserTool({ emitQuestions, computeTurnIndex: () => 0 });
        await expect(tool.handler({ questions: [{ type: 'textarea', question: 'Draft', defaultValue }] } as any)).rejects.toThrow(/defaultValue/);
        expect(emitQuestions).not.toHaveBeenCalled();
    });

    it('rejects options, including an empty array', async () => {
        const { tool } = createAskUserTool({ emitQuestions: vi.fn(), computeTurnIndex: () => 0 });
        await expect(tool.handler({ questions: [{ type: 'textarea', question: 'Draft', options: [] }] })).rejects.toThrow(/options/);
    });

    it('posts a valid draft', async () => {
        const { tool } = createAskUserTool({ emitQuestions: vi.fn(), computeTurnIndex: () => 0 });
        await expect(tool.handler({ questions: [{ type: 'textarea', question: 'Draft', defaultValue: 'Hi' }] })).resolves.toMatchObject({ status: 'posted' });
    });
});

describe('recommended option', () => {
    const opts = (...labels: string[]) => labels.map((label, i) => ({ value: `v${i}`, label }));
    /** The options and index the card gets for a question asked with these. */
    const cardOf = async (options: ReturnType<typeof opts>, recommended?: unknown) => {
        const emitQuestions = vi.fn();
        const { tool } = createAskUserTool({ emitQuestions, computeTurnIndex: () => 0 });
        await tool.handler({ questions: [{ question: 'Where?', type: 'select', options, recommended: recommended as number }] });
        const [payload] = emitQuestions.mock.calls[0][0] as AskUserSSEPayload[];
        return { options: payload.options, recommended: payload.recommended };
    };

    it('tells the model to set recommended instead of a label marker', () => {
        const { tool } = createAskUserTool({ emitQuestions: vi.fn(), computeTurnIndex: () => 0 });
        const params = tool.parameters as any;
        expect(params.properties.questions.items.properties.recommended.type).toBe('number');
        expect(params.properties.questions.items.properties.recommended.description).toContain('never by writing "(recommended)"');
        expect(tool.description).toContain('set `recommended` to its index');
    });

    it('turns a single label marker into the recommended index and strips it', async () => {
        expect(await cardOf(opts('Open to Ubuntu', 'Slide into the project chat (recommended)'), undefined)).toEqual({
            options: opts('Open to Ubuntu', 'Slide into the project chat'),
            recommended: 1,
        });
    });

    it.each([
        ['Postgres (Recommended)', 'Postgres'],
        ['Postgres [recommended]', 'Postgres'],
        ['Postgres — recommended', 'Postgres'],
        ['Postgres - Recommended', 'Postgres'],
        ['Postgres – recommended', 'Postgres'],
        ['(recommended) Postgres', 'Postgres'],
        ['Postgres ( RECOMMENDED ) for prod', 'Postgres for prod'],
    ])('recognises the marker in %s', async (label, stripped) => {
        expect(await cardOf(opts('SQLite', label), -1)).toEqual({ options: opts('SQLite', stripped), recommended: 1 });
    });

    it('leaves labels that only mention the word alone', async () => {
        const options = opts('Not recommended for prod', 'Use the non-recommended path', 'Recommended defaults');
        expect(await cardOf(options, undefined)).toEqual({ options });
    });

    it('keeps an explicit index and still strips markers from labels', async () => {
        expect(await cardOf(opts('A (recommended)', 'B'), 1)).toEqual({ options: opts('A', 'B'), recommended: 1 });
        expect(await cardOf(opts('A', 'B'), 0)).toEqual({ options: opts('A', 'B'), recommended: 0 });
    });

    it('does not guess when several labels carry the marker', async () => {
        const options = opts('A (recommended)', 'B (recommended)');
        expect(await cardOf(options, undefined)).toEqual({ options });
    });

    it('keeps a label that is only the marker', async () => {
        expect(await cardOf(opts('(recommended)', 'B'), undefined)).toEqual({ options: opts('(recommended)', 'B'), recommended: 0 });
    });

    it('rejects an index that is not an option', async () => {
        for (const bad of [2, -2, 0.5, '0']) {
            await expect(cardOf(opts('A', 'B'), bad)).rejects.toThrow('recommended must be an option index from 0 to 1');
        }
    });

    it('posts the normalised options and index on the card', async () => {
        const emitQuestions = vi.fn();
        const { tool } = createAskUserTool({ emitQuestions, computeTurnIndex: () => 0 });
        await tool.handler({ questions: [
            { question: 'Where?', type: 'select', options: opts('Ubuntu', 'Slide into the project chat (recommended)') },
            { question: 'Which?', type: 'multi-select', options: opts('A', 'B'), recommended: 0 },
            { question: 'Why?', type: 'text' },
        ] });
        const [first, second, third] = emitQuestions.mock.calls[0][0] as AskUserSSEPayload[];
        expect(first).toMatchObject({ options: opts('Ubuntu', 'Slide into the project chat'), recommended: 1 });
        expect(second).toMatchObject({ options: opts('A', 'B'), recommended: 0 });
        expect(third).not.toHaveProperty('recommended');
    });

    it('refuses a bad index as a tool error without posting', async () => {
        const emitQuestions = vi.fn();
        const { tool } = createAskUserTool({ emitQuestions, computeTurnIndex: () => 0 });
        await expect(tool.handler({ questions: [{ question: 'Where?', type: 'select', options: opts('A'), recommended: 3 }] }))
            .rejects.toThrow('recommended must be an option index');
        expect(emitQuestions).not.toHaveBeenCalled();
    });
});
