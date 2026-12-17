import { describe, it, expect } from 'vitest';
import type { PendingAskUserQuestion } from '@plusplusoneplusplus/forge';
import {
    ASK_USER_RESUME_FAILED_MESSAGE,
    buildAskUserResumeMessage,
    buildPendingAskUserAnswerRecord,
} from '../../../src/server/llm-tools/ask-user-resume';
import { buildPromptPreview, visiblePromptText } from '@plusplusoneplusplus/coc-shared/chat/visible-prompt-text';
import {
    createAskUserTool, type AskUserAnswerInput, type AskUserSSEPayload,
} from '../../../src/server/llm-tools/ask-user-tool';

function question(overrides: Partial<PendingAskUserQuestion> & { questionId: string }): PendingAskUserQuestion {
    return {
        batchId: 'batch-1',
        questionId: overrides.questionId,
        question: overrides.question ?? `Question ${overrides.questionId}?`,
        type: overrides.type ?? 'text',
        turnIndex: 1,
        index: overrides.index ?? 0,
        batchSize: overrides.batchSize ?? 1,
        ...overrides,
    };
}

describe('buildPendingAskUserAnswerRecord', () => {
    it('builds a durable record carrying every Q/A pair with question snapshots', () => {
        const pending = [
            question({ questionId: 'q1', question: 'Which DB?', index: 0, batchSize: 3 }),
            question({ questionId: 'q2', question: 'Confirm?', type: 'confirm', index: 1, batchSize: 3 }),
            question({ questionId: 'q3', question: 'Tags?', type: 'multi-select', index: 2, batchSize: 3 }),
        ];
        const answers: AskUserAnswerInput[] = [
            { questionId: 'q1', answer: 'postgres' },
            { questionId: 'q2', answer: true },
            { questionId: 'q3', answer: ['a', 'b'] },
        ];

        const record = buildPendingAskUserAnswerRecord(pending, 'batch-1', answers, '2026-06-24T00:00:00.000Z');

        expect(record).not.toBeNull();
        expect(record!.batchId).toBe('batch-1');
        expect(record!.submittedAt).toBe('2026-06-24T00:00:00.000Z');
        expect(record!.answers).toEqual([
            { questionId: 'q1', question: 'Which DB?', answer: 'postgres', skipped: false, deferred: false },
            // boolean coerced to a readable string for the synthesized prose
            { questionId: 'q2', question: 'Confirm?', answer: 'Yes', skipped: false, deferred: false },
            { questionId: 'q3', question: 'Tags?', answer: ['a', 'b'], skipped: false, deferred: false },
        ]);
    });

    describe('live and resumed batch answer contract', () => {
        async function batch() {
            let questions: AskUserSSEPayload[] = [];
            const live = createAskUserTool({
                emitQuestions: payload => { questions = payload; },
                computeTurnIndex: () => 1,
                isSensitiveInputEnabled: () => true,
            });
            const result = live.tool.handler({ questions: [
                { question: 'Choose', type: 'multi-select', options: [{ value: 'a', label: 'Option A' }] },
                { question: 'Draft', type: 'textarea', defaultValue: 'draft' },
                { question: 'Cookies', type: 'sensitive-input', sink: 'browser.cookies', sinkArgs: { domain: 'example.com' } },
            ] });
            const answers: AskUserAnswerInput[] = [
                { questionId: questions[0].questionId, answer: ['a'] },
                { questionId: questions[1].questionId, answer: '  final\n' },
                { questionId: questions[2].questionId, receipt: { ok: true, count: 2 } },
            ];
            return { live, result, questions, answers };
        }

        it.each([
            'partial', 'duplicate', 'foreign', 'missing', 'skip-and-defer',
            'ordinary-receipt', 'sensitive-value', 'sensitive-extra-receipt', 'empty-textarea',
        ])('rejects %s without partially settling the live batch', async kind => {
            const { live, result, questions, answers } = await batch();
            switch (kind) {
                case 'partial': answers.pop(); break;
                case 'duplicate': answers[1] = answers[0]; break;
                case 'foreign': answers[1] = { questionId: 'other', answer: 'x' }; break;
                case 'missing': answers[1] = { questionId: questions[1].questionId }; break;
                case 'skip-and-defer': answers[1] = { questionId: questions[1].questionId, skipped: true, reason: 'needs-context' }; break;
                case 'ordinary-receipt': answers[0] = { questionId: questions[0].questionId, receipt: { ok: true, count: 0 } }; break;
                case 'sensitive-value': answers[2] = { questionId: questions[2].questionId, answer: 'not-a-receipt' }; break;
                case 'sensitive-extra-receipt': {
                    const receipt = { ok: true as const, count: 2, extra: 'not-allowed' };
                    answers[2] = { questionId: questions[2].questionId, receipt };
                    break;
                }
                case 'empty-textarea': answers[1].answer = ''; break;
            }
            try {
                expect(buildPendingAskUserAnswerRecord(questions, questions[0].batchId, answers, 'ts')).toBeNull();
                expect(live.answerQuestions(answers)).toBe(false);
                expect(live.hasPending()).toBe(true);
                // A rejected submission must leave every resolver available for a valid retry.
                expect(live.answerQuestions([
                    { questionId: questions[0].questionId, answer: ['a'] },
                    { questionId: questions[1].questionId, answer: '  final\n' },
                    { questionId: questions[2].questionId, receipt: { ok: true, count: 2 } },
                ])).toBe(true);
                expect((await result).map(answer => answer.skipped)).toEqual([false, false, false]);
            } finally {
                live.cancelAll();
                await result;
            }
        });

        it.each(['answered', 'skipped', 'deferred', 'unavailable'])('preserves %s values in both formats', async kind => {
            const { live, result, questions, answers } = await batch();
            if (kind === 'skipped') answers[2] = { questionId: questions[2].questionId, skipped: true };
            if (kind === 'deferred') answers[2] = { questionId: questions[2].questionId, deferred: true, reason: 'needs-context', note: ' more context ' };
            if (kind === 'unavailable') answers[2] = { questionId: questions[2].questionId, skipped: true, reason: 'unavailable' };
            try {
                const durable = buildPendingAskUserAnswerRecord(questions, questions[0].batchId, answers, 'ts');
                expect(durable).not.toBeNull();
                expect(live.answerQuestions(answers)).toBe(true);
                const resolved = await result;
                expect(resolved[0].answer).toEqual(['a']);
                expect(durable!.answers[0]).toMatchObject({ answer: ['a'], answerLabel: ['Option A'] });
                expect(resolved[1]).toMatchObject({ answer: '  final\n', edited: true });
                expect(durable!.answers[1]).toMatchObject({ answer: '  final\n', edited: true });
                if (kind === 'answered') {
                    expect(durable!.answers[2].answer).toBe(JSON.stringify(resolved[2].answer));
                    expect(resolved[2].answer).toEqual({ ok: true, count: 2, sink: 'browser.cookies', domain: 'example.com' });
                } else {
                    expect(durable!.answers[2].answer).toBeNull();
                    expect(resolved[2].answer).toBeNull();
                    expect(durable!.answers[2].skipped).toBe(resolved[2].skipped);
                    if (kind === 'deferred') {
                        expect(durable!.answers[2]).toMatchObject({ deferred: true, note: 'more context' });
                        expect(resolved[2]).toMatchObject({ deferred: true, note: 'more context' });
                    }
                }
            } finally {
                live.cancelAll();
                await result;
            }
        });
    });

    it('preserves skipped and deferred (needs-context) semantics', () => {
        const pending = [
            question({ questionId: 'q1', question: 'Skip me', index: 0, batchSize: 2 }),
            question({ questionId: 'q2', question: 'Defer me', index: 1, batchSize: 2 }),
        ];
        const answers: AskUserAnswerInput[] = [
            { questionId: 'q1', skipped: true },
            { questionId: 'q2', deferred: true, reason: 'needs-context', note: '  more info  ' },
        ];

        const record = buildPendingAskUserAnswerRecord(pending, 'batch-1', answers, 'ts');

        expect(record!.answers).toEqual([
            { questionId: 'q1', question: 'Skip me', answer: null, skipped: true, deferred: false },
            { questionId: 'q2', question: 'Defer me', answer: null, skipped: false, deferred: true, reason: 'needs-context', note: 'more info' },
        ]);
    });

    it('returns null on count mismatch, unknown id, duplicate id, or missing answer', () => {
        const pending = [
            question({ questionId: 'q1', index: 0, batchSize: 2 }),
            question({ questionId: 'q2', index: 1, batchSize: 2 }),
        ];

        // count mismatch (only one answer for a two-question batch)
        expect(buildPendingAskUserAnswerRecord(pending, 'batch-1', [{ questionId: 'q1', answer: 'x' }], 'ts')).toBeNull();
        // unknown questionId
        expect(buildPendingAskUserAnswerRecord(pending, 'batch-1', [
            { questionId: 'q1', answer: 'x' },
            { questionId: 'qX', answer: 'y' },
        ], 'ts')).toBeNull();
        // duplicate questionId
        expect(buildPendingAskUserAnswerRecord(pending, 'batch-1', [
            { questionId: 'q1', answer: 'x' },
            { questionId: 'q1', answer: 'y' },
        ], 'ts')).toBeNull();
        // missing answer (not skipped, not deferred)
        expect(buildPendingAskUserAnswerRecord(pending, 'batch-1', [
            { questionId: 'q1', answer: 'x' },
            { questionId: 'q2' },
        ], 'ts')).toBeNull();
        // empty answers
        expect(buildPendingAskUserAnswerRecord(pending, 'batch-1', [], 'ts')).toBeNull();
    });

    it('returns null when no persisted question belongs to the requested batch', () => {
        const pending = [question({ questionId: 'q1', batchId: 'other-batch' })];
        expect(buildPendingAskUserAnswerRecord(pending, 'batch-1', [{ questionId: 'q1', answer: 'x' }], 'ts')).toBeNull();
    });
});

describe('buildAskUserResumeMessage', () => {
    const record = {
        batchId: 'batch-1',
        submittedAt: 'ts',
        answers: [
            { questionId: 'q1', question: 'Which DB?', answer: 'postgres', skipped: false, deferred: false },
            { questionId: 'q2', question: 'Skip me', answer: null, skipped: true, deferred: false },
            { questionId: 'q3', question: 'Defer me', answer: null, skipped: false, deferred: true, reason: 'needs-context' as const, note: 'context please' },
            { questionId: 'q4', question: 'Tags?', answer: ['a', 'b'], skipped: false, deferred: false },
        ],
    };

    it('puts the instructions in a leading <coc-ask-user-resume> block and the answers after it', () => {
        const message = buildAskUserResumeMessage(record);
        expect(message).toBe([
            '<coc-ask-user-resume>',
            'Your earlier turn ended (or the server restarted) before the user answered the questions you asked via the ask_user tool. ' +
            'Their answers follow this block. Continue your turn as if these answers had been returned to ask_user normally — ' +
            'do not call ask_user again for these same questions.',
            'For a question marked "not answered yet, needs more context": the user needs more context before they can answer; ' +
            'provide the missing context and ask a revised version of that question again if the answer is still needed.',
            '</coc-ask-user-resume>',
            '',
            '1. Question: "Which DB?"',
            '   Answer: postgres',
            '2. Question: "Skip me"',
            '   Answer: (skipped, no answer given)',
            '3. Question: "Defer me"',
            '   Answer: (not answered yet, needs more context)',
            '   Note: "context please"',
            '4. Question: "Tags?"',
            '   Answer: a; b',
        ].join('\n'));
    });

    it('shows the user only the questions and answers', () => {
        const visible = visiblePromptText(buildAskUserResumeMessage(record));
        expect(visible.startsWith('1. Question: "Which DB?"')).toBe(true);
        expect(visible).not.toContain('Your earlier turn ended');
        expect(visible).not.toContain('ask_user');
        expect(visible).not.toContain('provide the missing context');
        expect(buildPromptPreview(buildAskUserResumeMessage(record))).toMatch(/^1\. Question: "Which DB\?"/);
    });

    it('matches the fixture the dashboard transcript test parses', () => {
        // Keep equal to RESUME_MESSAGE in coc-dashboard test/react/injectedBlocks.test.ts.
        const message = buildAskUserResumeMessage({
            batchId: 'batch-1',
            submittedAt: 'ts',
            answers: [
                record.answers[0],
                { questionId: 'q2', question: 'Deploy now?', answer: null, skipped: false, deferred: true, reason: 'needs-context', note: 'which env?' },
            ],
        });
        expect(message.split('\n').slice(-5)).toEqual([
            '1. Question: "Which DB?"',
            '   Answer: postgres',
            '2. Question: "Deploy now?"',
            '   Answer: (not answered yet, needs more context)',
            '   Note: "which env?"',
        ]);
        expect(message.startsWith(buildAskUserResumeMessage(record).split('\n\n')[0])).toBe(true);
    });

    it('leaves out the needs-context guidance when no question was deferred', () => {
        const message = buildAskUserResumeMessage({ ...record, answers: [record.answers[0]] });
        expect(message).not.toContain('needs more context');
        expect(visiblePromptText(message)).toBe('1. Question: "Which DB?"\n   Answer: postgres');
    });
});

describe('late answers to select questions', () => {
    const questions = [
        question({
            questionId: 'q1', question: 'Which PR?', type: 'select', index: 0, batchSize: 2,
            options: [{ value: 'close1659', label: 'Close #1659' }, { value: 'keep', label: 'keep' }],
        }),
        question({
            questionId: 'q2', question: 'Which repos?', type: 'multi-select', index: 1, batchSize: 2,
            options: [{ value: 'r1', label: 'Repo one' }, { value: 'r2', label: 'Repo two' }],
        }),
    ];

    it('shows the chosen option labels and gives the agent the values out of sight', () => {
        const record = buildPendingAskUserAnswerRecord(questions, 'batch-1', [
            { questionId: 'q1', answer: 'close1659' },
            { questionId: 'q2', answer: ['r1', 'r2'] },
        ], 'ts');
        expect(record?.answers.map(a => [a.answer, a.answerLabel])).toEqual([
            ['close1659', 'Close #1659'],
            [['r1', 'r2'], ['Repo one', 'Repo two']],
        ]);
        const message = buildAskUserResumeMessage(record!);
        const visible = visiblePromptText(message);
        expect(visible).toContain('   Answer: Close #1659');
        expect(visible).toContain('   Answer: Repo one; Repo two');
        expect(visible).not.toContain('close1659');
        expect(message).toContain('Answer 1 shows the chosen option label; its option value is: close1659');
        expect(message).toContain('Answer 2 shows the chosen option label; its option value is: r1; r2');
    });

    it('adds no label when the chosen value is its own label', () => {
        const record = buildPendingAskUserAnswerRecord(questions, 'batch-1', [
            { questionId: 'q1', answer: 'keep' },
            { questionId: 'q2', skipped: true },
        ], 'ts');
        expect(record?.answers[0].answerLabel).toBeUndefined();
        expect(buildAskUserResumeMessage(record!)).not.toContain('option value');
    });
});

describe('ASK_USER_RESUME_FAILED_MESSAGE', () => {
    it('is a clear, user-visible resume-failure message', () => {
        expect(ASK_USER_RESUME_FAILED_MESSAGE.toLowerCase()).toContain('resume');
        expect(ASK_USER_RESUME_FAILED_MESSAGE.toLowerCase()).toContain('answer');
    });
});

describe('buildPendingAskUserAnswerRecord sensitive-input', () => {
    const sensitive = question({
        questionId: 'q1',
        question: 'Paste cookies',
        type: 'sensitive-input',
        sink: 'browser.cookies',
        sinkArgs: { domain: 'example.com' },
    });

    it('stores only the redacted receipt as the durable answer', () => {
        const record = buildPendingAskUserAnswerRecord(
            [sensitive], 'batch-1', [{ questionId: 'q1', receipt: { ok: true, count: 2 } }], '2026-10-14T00:00:00.000Z',
        );
        expect(JSON.parse(record!.answers[0].answer as string)).toEqual({
            ok: true, sink: 'browser.cookies', domain: 'example.com', count: 2,
        });
    });

    it.each([
        ['a plain answer', { answer: 'a=1; b=2' }],
        ['no receipt', {}],
        ['a malformed receipt', { receipt: { ok: true, count: 1, value: 'a=1' } as any }],
    ])('rejects %s', (_label, input) => {
        expect(buildPendingAskUserAnswerRecord([sensitive], 'batch-1', [{ questionId: 'q1', ...input }], 'now')).toBeNull();
    });

    it('rejects a receipt on an ordinary question', () => {
        expect(buildPendingAskUserAnswerRecord(
            [question({ questionId: 'q1' })], 'batch-1', [{ questionId: 'q1', answer: 'x', receipt: { ok: true, count: 1 } }], 'now',
        )).toBeNull();
    });

    it('accepts an unavailable skip only on a sensitive question', () => {
        const record = buildPendingAskUserAnswerRecord([sensitive], 'batch-1', [{ questionId: 'q1', skipped: true, reason: 'unavailable' }], 'now');
        expect(record!.answers[0]).toMatchObject({ skipped: true, answer: null });
        expect(buildPendingAskUserAnswerRecord(
            [question({ questionId: 'q1' })], 'batch-1', [{ questionId: 'q1', skipped: true, reason: 'unavailable' }], 'now',
        )).toBeNull();
    });

    it('still accepts a skip', () => {
        const record = buildPendingAskUserAnswerRecord([sensitive], 'batch-1', [{ questionId: 'q1', skipped: true }], 'now');
        expect(record!.answers[0]).toMatchObject({ skipped: true, answer: null });
    });
});


describe('textarea answers after restart', () => {
    it('validates text and computes edited while preserving the final text', () => {
        const pending = [question({ questionId: 'q', type: 'textarea', defaultValue: 'Hi\r\nAlex' })];
        const record = buildPendingAskUserAnswerRecord(pending, 'batch-1', [{ questionId: 'q', answer: 'Hi\nAlex' }], 'ts');
        expect(record?.answers[0]).toMatchObject({ answer: 'Hi\nAlex', edited: false });
        expect(buildAskUserResumeMessage(record!)).toContain('Answer: Hi\nAlex');
        expect(buildPendingAskUserAnswerRecord(pending, 'batch-1', [{ questionId: 'q', answer: ' Hi\nAlex ' }], 'ts')?.answers[0]).toMatchObject({ edited: true });
        for (const answer of ['', true, [], 'é'.repeat(16385)]) {
            expect(buildPendingAskUserAnswerRecord(pending, 'batch-1', [{ questionId: 'q', answer }], 'ts')).toBeNull();
        }
    });
});
