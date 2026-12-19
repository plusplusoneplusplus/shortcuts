import { describe, it, expect } from 'vitest';
import type { PendingAskUserQuestion } from '@plusplusoneplusplus/forge';
import { buildOpenQuestionsBlock, closeAskUserQuestions, closableAskUserQuestions } from '../../../src/server/llm-tools/ask-user-close';
import { openAskUserCount } from '../../../src/server/llm-tools/ask-user-resume';

function question(batchId: string, questionId: string, text: string, extra: Partial<PendingAskUserQuestion> = {}): PendingAskUserQuestion {
    return { batchId, questionId, question: text, type: 'text', turnIndex: 1, index: 0, batchSize: 1, detached: true, ...extra };
}

describe('closeAskUserQuestions', () => {
    const os = question('b1', 'q-os', 'Which OS should the sandbox use?');
    const arch = question('b1', 'q-arch', 'Which CPU architecture?', { index: 1, batchSize: 2 });
    const name = question('b2', 'q-name', 'What should the thread be called?');

    it('removes an answered question and records the answer the user typed', () => {
        const { remaining, result } = closeAskUserQuestions([os, name], [{ questionId: 'q-os', answer: ' Ubuntu ' }]);
        expect(remaining).toEqual([name]);
        expect(result).toEqual({
            status: 'closed',
            closed: [{ questionId: 'q-os', question: os.question, answer: 'Ubuntu', reason: 'answered-in-chat' }],
            notFound: [],
        });
    });

    it('clears the open set when the last question closes, so the chat stops needing input', () => {
        const { remaining, result } = closeAskUserQuestions([os], [{ questionId: 'q-os' }]);
        expect(remaining).toBeUndefined();
        expect(result.closed).toEqual([{ questionId: 'q-os', question: os.question, reason: 'no-longer-needed' }]);
        expect(openAskUserCount({ status: 'completed', pendingAskUser: remaining })).toBe(0);
    });

    it('keeps the rest of a batch open when only one of its questions is closed', () => {
        const { remaining } = closeAskUserQuestions([os, arch], [{ questionId: 'q-os', answer: 'Ubuntu' }]);
        expect(remaining).toEqual([arch]);
        expect(openAskUserCount({ status: 'completed', pendingAskUser: remaining })).toBe(1);
    });

    it('reports unknown and repeated ids and never closes a live (non-posted) question', () => {
        const live = question('b3', 'q-secret', 'Paste cookies', { detached: false, type: 'sensitive-input' });
        const { remaining, result } = closeAskUserQuestions([os, live], [
            { questionId: 'q-os', answer: 'Ubuntu' }, { questionId: 'q-os', answer: 'Debian' },
            { questionId: 'q-secret' }, { questionId: 'nope' },
        ]);
        expect(remaining).toEqual([live]);
        expect(result.closed.map(c => c.answer)).toEqual(['Ubuntu']);
        expect(result.notFound).toEqual(['q-secret', 'nope']);
    });

    it('never closes an approval prompt', () => {
        const approval = { ...question('b4', 'q-appr', 'Allow?'), approval: { kind: 'dangerous-command' } } as PendingAskUserQuestion;
        expect(closableAskUserQuestions([approval])).toEqual([]);
    });
});

describe('buildOpenQuestionsBlock', () => {
    it('lists open posted questions with their ids and how to close them', () => {
        const block = buildOpenQuestionsBlock([question('b1', 'q-os', 'Which OS?')])!;
        expect(block.startsWith('<coc-open-questions>')).toBe(true);
        expect(block).toContain('- q-os: "Which OS?"');
        expect(block).toContain('"close"');
        // Answers given before this turn count too: an answer typed while the
        // model was busy, or before the card could be closed, must not leave
        // the chat waiting on the user forever.
        expect(block).toContain('in the message below or in an earlier message');
        expect(block).toContain('keeps this chat marked as waiting on the user');
    });

    it('is omitted when nothing is open', () => {
        expect(buildOpenQuestionsBlock(undefined)).toBeUndefined();
        expect(buildOpenQuestionsBlock([question('b1', 'q', 'Q', { detached: false })])).toBeUndefined();
    });
});
