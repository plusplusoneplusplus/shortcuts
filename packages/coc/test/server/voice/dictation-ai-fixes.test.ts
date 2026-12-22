import { describe, it, expect, vi, afterEach } from 'vitest';
import {
    applyDictationEdits,
    buildDictationFixPrompt,
    DICTATION_AI_TIMEOUT_MS,
    fixDictationWithAI,
    parseDictationEdits,
    soundsAlike,
} from '../../../src/server/voice/dictation-ai-fixes';

afterEach(() => { vi.useRealTimers(); });

describe('soundsAlike', () => {
    it.each([
        ['there', 'their'], ['to', 'two'], ['write', 'right'], ['no', 'know'], ['weight', 'wait'], ['cash', 'cache'],
        ['cock', 'CoC'], ['get hub', 'GitHub'], ['cube control', 'kubectl'], ['Jason', 'JSON'], ['cloud', 'Claude'],
        ['post grass', 'Postgres'], ['sink', 'sync'], ['teh', 'the'], ['a sink', 'async'],
    ])('accepts %s -> %s', (heard, meant) => {
        expect(soundsAlike(heard, meant)).toBe(true);
    });

    it.each([
        ['it', 'is'], ['the', 'a'], ['big', 'large'], ['fix', 'resolve'], ['delete', 'keep'], ['key', 'CoC'], ['um', 'the'], ['...', 'and'],
    ])('rejects %s -> %s', (heard, meant) => {
        expect(soundsAlike(heard, meant)).toBe(false);
    });
});

describe('parseDictationEdits', () => {
    it('reads the JSON list, with or without a code fence', () => {
        const edits = [{ find: 'a', replace: 'b' }];
        expect(parseDictationEdits(JSON.stringify(edits))).toEqual(edits);
        expect(parseDictationEdits('```json\n' + JSON.stringify(edits) + '\n```')).toEqual(edits);
    });

    it('gives nothing for prose, broken JSON or wrong shapes', () => {
        for (const reply of ['', 'Looks fine!', '[{"find":', '{"find":"a","replace":"b"}', '[1, null, {"find":"a"}, {"find":1,"replace":"b"}]']) {
            expect(parseDictationEdits(reply)).toEqual([]);
        }
    });
});

describe('applyDictationEdits', () => {
    it('fixes only the misheard words', () => {
        expect(applyDictationEdits('Restart the cube control proxy, then check there logs.', [
            { find: 'cube control', replace: 'kubectl' },
            { find: 'check there logs', replace: 'check their logs' },
        ])).toBe('Restart the kubectl proxy, then check their logs.');
    });

    it('skips a phrase that is missing or occurs more than once, and parts of words', () => {
        expect(applyDictationEdits('two there and there', [{ find: 'there', replace: 'their' }])).toBe('two there and there');
        expect(applyDictationEdits('open the pool', [{ find: 'poll', replace: 'pull' }])).toBe('open the pool');
        expect(applyDictationEdits('the sinking ship', [{ find: 'sink', replace: 'sync' }])).toBe('the sinking ship');
    });

    it('skips rewording, added words and dropped words', () => {
        const text = 'um please make the big button blue';
        expect(applyDictationEdits(text, [
            { find: 'big button', replace: 'large button' },
            { find: 'um please', replace: 'please' },
            { find: 'button blue', replace: 'button dark blue' },
        ])).toBe(text);
    });

    it('takes the first of two overlapping fixes', () => {
        expect(applyDictationEdits('push to get hub now', [
            { find: 'get hub', replace: 'GitHub' },
            { find: 'hub now', replace: 'hub know' },
        ])).toBe('push to GitHub now');
    });

    it('leaves the text alone when most of it would change', () => {
        const text = 'won too free for five six seven ate';
        expect(applyDictationEdits(text, [
            { find: 'seven', replace: 'sevin' }, { find: 'too', replace: 'two' }, { find: 'for', replace: 'four' },
            { find: 'free', replace: 'three' }, { find: 'five', replace: 'fife' },
        ])).toBe(text);
    });

    it('places fixes in text written without spaces', () => {
        expect(applyDictationEdits('请把这个分之合并到主干', [{ find: '这个分之合并', replace: '这个分支合并' }])).toBe('请把这个分支合并到主干');
    });
});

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
