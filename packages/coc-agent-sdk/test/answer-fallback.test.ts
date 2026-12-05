import { describe, expect, it } from 'vitest';
import { createAnswerFallback } from '../src/answer-fallback';

describe('createAnswerFallback', () => {
    it('returns the latest non-empty thinking, trimmed, only once', () => {
        const fallback = createAnswerFallback();
        fallback.onThinking('Earlier answer.');
        fallback.onThinking('  Final answer. \n');
        fallback.onThinking(' \n ');

        expect(fallback.onToolUse('suggest_follow_ups')).toBe('Final answer.');
        expect(fallback.onToolUse('suggest_follow_ups')).toBeUndefined();
    });

    it('keeps thinking hidden if text was written since the previous tool', () => {
        const fallback = createAnswerFallback();
        fallback.onText();
        fallback.onThinking('Private reasoning.');

        expect(fallback.onToolUse('suggest_follow_ups')).toBeUndefined();
    });

    it('resets both text and thinking at every tool boundary', () => {
        const fallback = createAnswerFallback();
        fallback.onText();
        fallback.onThinking('Before inspection.');
        expect(fallback.onToolUse('view')).toBeUndefined();
        expect(fallback.onToolUse('suggest_follow_ups')).toBeUndefined();

        fallback.onThinking('After inspection.');
        expect(fallback.onToolUse('suggest_follow_ups')).toBe('After inspection.');
    });

    it('requires a normalized, exact follow-up tool name', () => {
        const fallback = createAnswerFallback();
        fallback.onThinking('Private reasoning.');
        expect(fallback.onToolUse('other_suggest_follow_ups')).toBeUndefined();
    });

    it('does not share state between requests', () => {
        const first = createAnswerFallback();
        const second = createAnswerFallback();
        first.onThinking('First answer.');

        expect(second.onToolUse('suggest_follow_ups')).toBeUndefined();
        expect(first.onToolUse('suggest_follow_ups')).toBe('First answer.');
    });

    it('tracks a pending recovery until visible text or another tool clears it', () => {
        const fallback = createAnswerFallback();
        fallback.onThinking('Recovered answer.');

        expect(fallback.onToolUse('suggest_follow_ups')).toBe('Recovered answer.');
        expect(fallback.hasPending()).toBe(true);

        fallback.onThinking('Trailing empty-turn reasoning.');
        expect(fallback.hasPending()).toBe(true);

        expect(fallback.takePending()).toBe('Recovered answer.');
        expect(fallback.hasPending()).toBe(false);
        expect(fallback.takePending()).toBeUndefined();

        fallback.onThinking('Cleared by text.');
        fallback.onToolUse('suggest_follow_ups');
        fallback.onText();
        expect(fallback.hasPending()).toBe(false);

        fallback.onThinking('Cleared by another tool.');
        fallback.onToolUse('suggest_follow_ups');
        fallback.onToolUse('task_complete');
        expect(fallback.hasPending()).toBe(false);
    });

    it.each(['', ' \n '])('ignores empty thinking (%j)', thinking => {
        const fallback = createAnswerFallback();
        fallback.onThinking(thinking);
        expect(fallback.onToolUse('suggest_follow_ups')).toBeUndefined();
    });
});
