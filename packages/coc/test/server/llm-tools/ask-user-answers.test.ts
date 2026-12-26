import { describe, it, expect, vi } from 'vitest';
import {
    metadataWithAskUserAnswers, noteAskUserAnswers, notesFromAnswerRecord,
} from '../../../src/server/llm-tools/ask-user-answers';

describe('ask_user answers kept on the asking message', () => {
    it('notes a card answer, but not a set dismissed as a whole', () => {
        const notes = notesFromAnswerRecord('b1', [
            { questionId: 'q-os', question: 'Which OS?', answer: 'ubuntu', skipped: false, deferred: false },
            { questionId: 'q-run', question: 'Run setup now?', answer: null, skipped: true, deferred: false },
        ]);
        expect(notes).toEqual([
            { questionId: 'q-os', batchId: 'b1', answer: 'ubuntu' },
            { questionId: 'q-run', batchId: 'b1', answer: null, skipped: true },
        ]);
        expect(notesFromAnswerRecord('b1', [{ questionId: 'q-os', question: 'Which OS?', answer: null, skipped: true, deferred: false }])).toEqual([]);
    });

    it('keeps other metadata and replaces an earlier note for the same question', () => {
        const meta = metadataWithAskUserAnswers({ metadata: { mode: 'ask', askUserAnswers: [{ questionId: 'q-os', answer: 'debian' }] } },
            [{ questionId: 'q-os', answer: 'ubuntu' }]);
        expect(meta.mode).toBe('ask');
        expect(meta.askUserAnswers).toEqual([{ questionId: 'q-os', answer: 'ubuntu' }]);
    });

    it('saves notes on the process read fresh', async () => {
        const store = {
            getProcess: vi.fn(async () => ({ id: 'p1', metadata: { mode: 'autopilot' } })),
            updateProcess: vi.fn(async () => undefined),
        };
        await noteAskUserAnswers(store as never, 'p1', [{ questionId: 'q-os', answer: 'Ubuntu', inChat: true }]);
        expect(store.updateProcess).toHaveBeenCalledWith('p1', { metadata: { mode: 'autopilot', askUserAnswers: [{ questionId: 'q-os', answer: 'Ubuntu', inChat: true }] } }, { mode: 'autopilot' });
    });
});
