import { describe, it, expect, vi, afterEach } from 'vitest';
import { buildDictationFixPrompt } from '@plusplusoneplusplus/coc-native';
import { DICTATION_AI_TIMEOUT_MS, fixDictationWithAI } from '../../../src/server/voice/dictation-ai-fixes';

// The prompt and edit rules are tested in coc-native (voice-rules.test.ts);
// this is the AI call around them.
afterEach(() => { vi.useRealTimers(); });

describe('fixDictationWithAI', () => {
    it('sends the dictation with the terms and the end of the chat', async () => {
        const ask = vi.fn(async () => '[{"find":"sink","replace":"sync"}]');
        const out = await fixDictationWithAI('sink the repo', { context: `${'x'.repeat(5000)} latest message`, terms: ['CoC'], ask });
        expect(out).toBe('sync the repo');
        const prompt = ask.mock.calls[0][0] as unknown as string;
        expect(prompt).toContain('<terms>CoC</terms>');
        expect(prompt).toContain('latest message\n</chat>');
        expect(prompt).toContain('<dictation>\nsink the repo\n</dictation>');
        expect(prompt.length).toBeLessThan(4000);
        expect(buildDictationFixPrompt('hi', {})).toContain('<chat>\n\n</chat>');
    });

    it('keeps the text when the model fails or has no answer', async () => {
        expect(await fixDictationWithAI('hello', { ask: async () => undefined })).toBe('hello');
        expect(await fixDictationWithAI('hello', { ask: async () => { throw new Error('offline'); } })).toBe('hello');
    });

    it('keeps the text when the model is too slow', async () => {
        vi.useFakeTimers();
        const result = fixDictationWithAI('hello', { ask: () => new Promise(() => {}) });
        await vi.advanceTimersByTimeAsync(DICTATION_AI_TIMEOUT_MS);
        expect(await result).toBe('hello');
    });

    it('does not ask about very long text', async () => {
        const ask = vi.fn(async () => '[]');
        const text = 'word '.repeat(2000);
        expect(await fixDictationWithAI(text, { ask })).toBe(text);
        expect(ask).not.toHaveBeenCalled();
    });
});
