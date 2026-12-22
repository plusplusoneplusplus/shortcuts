import { ContextKind } from '@plusplusoneplusplus/coc-api';
import { PROJECT_ACCESS_OPTIONS } from '../../../src/server/workspaces/project-access';
import { describe, it, expect, vi } from 'vitest';
import type { ConversationTurn } from '@plusplusoneplusplus/forge';
import {
    answeredQuestionsOf, askUserAnswersOf, metadataWithAskUserAnswers, noteAskUserAnswers, notesFromAnswerRecord, withAskUserAnswers,
} from '../../../src/server/llm-tools/ask-user-answers';
import { turnToMessage } from '../../../src/server/rpc/chat-service';

const ASK_ARGS = {
    questions: [
        { question: 'Which OS?', type: 'select', options: [{ label: 'Ubuntu', value: 'ubuntu' }, { label: 'Debian', value: 'debian' }] },
        { question: 'Run setup now?', type: 'confirm' },
    ],
};
const POSTED = JSON.stringify({ status: 'posted', batchId: 'b1', questionIds: ['q-os', 'q-run'] });

function askingTurn(): ConversationTurn {
    const call = { id: 'call-1', name: 'ask_user', status: 'completed', startTime: new Date(0), args: ASK_ARGS, result: POSTED };
    return {
        role: 'assistant', content: 'I asked you two questions.', timestamp: new Date(0), turnIndex: 3,
        timeline: [
            { type: 'tool-complete', timestamp: new Date(0), toolCall: call },
            { type: 'content', timestamp: new Date(0), content: 'I asked you two questions.' },
        ],
    } as unknown as ConversationTurn;
}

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
        expect(askUserAnswersOf({ metadata: meta })).toEqual([{ questionId: 'q-os', answer: 'ubuntu' }]);
    });

    it('saves notes on the process read fresh', async () => {
        const store = {
            getProcess: vi.fn(async () => ({ id: 'p1', metadata: { mode: 'autopilot' } })),
            updateProcess: vi.fn(async () => undefined),
        };
        await noteAskUserAnswers(store as never, 'p1', [{ questionId: 'q-os', answer: 'Ubuntu', inChat: true }]);
        expect(store.updateProcess).toHaveBeenCalledWith('p1', { metadata: { mode: 'autopilot', askUserAnswers: [{ questionId: 'q-os', answer: 'Ubuntu', inChat: true }] } });
    });

    it('turns the posted result into an answered one the history card reads', () => {
        const turn = withAskUserAnswers(askingTurn(), [{ questionId: 'q-os', answer: 'ubuntu' }, { questionId: 'q-run', answer: 'true' }]);
        const call = turn.timeline![0].toolCall!;
        expect(JSON.parse(call.result!)).toEqual({
            status: 'answered', batchId: 'b1', questionIds: ['q-os', 'q-run'],
            answers: [{ questionId: 'q-os', answer: 'ubuntu' }, { questionId: 'q-run', answer: 'true' }],
        });
        expect(answeredQuestionsOf(call)).toEqual([
            { questionId: 'q-os', question: 'Which OS?', type: 'select', options: ['Ubuntu', 'Debian'], multiple: false, answer: 'Ubuntu' },
            { questionId: 'q-run', question: 'Run setup now?', type: 'confirm', options: ['Yes', 'No'], multiple: false, answer: 'Yes' },
        ]);
        // Unanswered turns come back as they were.
        const plain = askingTurn();
        expect(withAskUserAnswers(plain, [{ questionId: 'other', answer: 'x' }])).toBe(plain);
    });

    it('keeps the answered card on the asking message, with the pick, once the question is no longer open', () => {
        const message = turnToMessage('chat-1', askingTurn(), [], undefined, [
            { questionId: 'q-os', answer: 'ubuntu' }, { questionId: 'q-run', answer: 'No', inChat: true },
        ]);
        const questions = message.parts.flatMap(p => p.kind.case === 'question' ? [p.kind.value] : []);
        expect(questions.map(q => ({ id: q.id, answer: q.answer, options: q.options }))).toEqual([
            { id: 'q-os', answer: 'Ubuntu', options: ['Ubuntu', 'Debian'] },
            { id: 'q-run', answer: 'No', options: ['Yes', 'No'] },
        ]);
        const tool = message.parts.find(p => p.kind.case === 'toolCall');
        expect(tool?.kind.case === 'toolCall' && JSON.parse(tool.kind.value.output).status).toBe('answered');
    });

    it('shows nothing extra when no answer is noted', () => {
        const message = turnToMessage('chat-1', askingTurn());
        expect(message.parts.some(p => p.kind.case === 'question')).toBe(false);
    });

    it('keeps an answered project access card on its message, with what it asked to add', () => {
        const approval = {
            kind: 'project-access' as const, projectId: 'group-p', projectName: 'Main', item: 'github' as const,
            name: 'acme/app', location: 'https://github.com/acme/app', readOnly: true,
        };
        const turn = askingTurn();
        const item = turn.timeline![0];
        item.toolCall = {
            ...item.toolCall!, name: 'mcp__coc_llm_tools__add_project_repo', args: { url: approval.location },
            result: JSON.stringify({ status: 'posted', batchId: 'b1', questionIds: ['q-add'], approval }),
        };
        const access = { name: 'acme/app', location: approval.location, readOnly: true, projectName: 'Main', kind: ContextKind.GITHUB };
        const questionIn = (message: ReturnType<typeof turnToMessage>) =>
            message.parts.flatMap(p => p.kind.case === 'question' ? [p.kind.value] : []);

        const open = questionIn(turnToMessage('chat-1', turn, [{
            batchId: 'b1', questionId: 'q-add', question: 'Add it?', type: 'select', turnIndex: turn.turnIndex, index: 0, batchSize: 1,
            options: PROJECT_ACCESS_OPTIONS, detached: true, ...{ approval },
        }]));
        expect(open).toEqual([expect.objectContaining({ answer: '', options: ['Allow', "Don't Allow"], allowText: false, projectAccess: expect.objectContaining(access) })]);

        const answered = questionIn(turnToMessage('chat-1', turn, [], undefined, [{ questionId: 'q-add', answer: 'deny' }]));
        expect(answered).toEqual([expect.objectContaining({ answer: "Don't Allow", projectAccess: expect.objectContaining(access) })]);
    });

    it.each([['with', ASK_ARGS], ['without', {}]])('keeps the answered card once when the call has a start row and a finished row %s its args', (_, args) => {
        const turn = askingTurn();
        const [finished, content] = turn.timeline!;
        turn.timeline = [
            { ...finished, type: 'tool-start', toolCall: { ...finished.toolCall!, status: 'running', result: undefined } },
            { ...finished, toolCall: { ...finished.toolCall!, args } },
            { ...finished, toolCall: { ...finished.toolCall!, args } },
            content,
        ];
        const message = turnToMessage('chat-1', turn, [], undefined, [
            { questionId: 'q-os', answer: 'ubuntu' }, { questionId: 'q-run', answer: 'true' },
        ]);
        expect(message.parts.flatMap(p => p.kind.case === 'question' ? [[p.kind.value.id, p.kind.value.answer]] : []))
            .toEqual([['q-os', 'Ubuntu'], ['q-run', 'Yes']]);
    });
});
