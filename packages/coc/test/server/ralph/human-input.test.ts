import { visiblePromptText } from '@plusplusoneplusplus/coc-shared/chat/visible-prompt-text';
import { describe, expect, it } from 'vitest';
import {
    buildRalphIterationPrompt,
    type RalphHumanInput,
} from '@plusplusoneplusplus/coc-native';

const input: RalphHumanInput = {
    iteration: 3,
    answeredAt: '2026-09-29T10:00:00.000Z',
    answers: [
        { question: 'Which database?', answer: 'sqlite' },
        { question: 'Which platforms?', answer: ['linux', 'macos'] },
    ],
    note: '  keep it small  ',
};

describe('human answers in the iteration prompt', () => {
    it('hides the instructions from the visible prompt text but keeps answers and goal', () => {
        const prompt = buildRalphIterationPrompt({ originalGoal: 'Do the thing', humanInput: input });
        const visible = visiblePromptText(prompt);
        expect(visible).not.toContain('RALPH_NEEDS_INPUT');
        expect(visible.startsWith('<human_answers>')).toBe(true);
        expect(visible.endsWith('<goal>\nDo the thing\n</goal>')).toBe(true);
    });
});
