import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    applyDictationFixes,
    diffDictationFixes,
    DictationFixStore,
    extractDictationTerms,
    isCodeLikeTerm,
    phoneticKey,
    whisperPromptWithTerms,
} from '../../../src/server/voice/dictation-fixes';

describe('extractDictationTerms', () => {
    it('keeps names and code-like words, most frequent first', () => {
        const context = 'Open the PR in GitHub. Then ask Yiheng to check coc-ios and GitHub again. The build uses TypeScript and voice_ops.ts.';
        const terms = extractDictationTerms(context);
        expect(terms[0]).toBe('GitHub');
        expect(terms).toEqual(expect.arrayContaining(['Yiheng', 'coc-ios', 'TypeScript', 'voice_ops.ts']));
        // Sentence-start words and plain words are not terms.
        expect(terms).not.toContain('Open');
        expect(terms).not.toContain('Then');
        expect(terms).not.toContain('build');
    });

    it('keeps the casing seen most often and caps the list', () => {
        expect(extractDictationTerms('use GitHub, GitHub and github')).toEqual(['GitHub']);
        const many = Array.from({ length: 100 }, (_, i) => `term${i}x`).join(' ');
        expect(extractDictationTerms(many, 10)).toHaveLength(10);
    });

    it('skips URLs and numbers', () => {
        expect(extractDictationTerms('see https://example.com/GitHub and 3.5.2 or gpt4')).toEqual(['gpt4']);
    });
});

describe('isCodeLikeTerm', () => {
    it('spots mixed case, joined and alphanumeric words', () => {
        expect(['GitHub', 'iOS', 'coc-ios', 'voice_ops', 'gpt4'].map(isCodeLikeTerm)).toEqual([true, true, true, true, true]);
        expect(['hello', 'Hello', 'PR', 'a-b'].map(isCodeLikeTerm)).toEqual([false, false, false, true]);
    });
});

describe('phoneticKey', () => {
    it('gives split words and the joined term the same key', () => {
        expect(phoneticKey('get hub')).toBe(phoneticKey('GitHub'));
        expect(phoneticKey('type script')).toBe(phoneticKey('TypeScript'));
        expect(phoneticKey('kubernetes')).not.toBe(phoneticKey('GitHub'));
    });
});

describe('applyDictationFixes', () => {
    const terms = ['GitHub', 'TypeScript', 'coc-ios', 'Yiheng'];

    it('joins a code-like term heard as separate words', () => {
        expect(applyDictationFixes('open the get hub page', { terms })).toBe('open the GitHub page');
        expect(applyDictationFixes('fix the type script build', { terms })).toBe('fix the TypeScript build');
    });

    it('fixes the casing of code-like terms only', () => {
        expect(applyDictationFixes('push to github and ask yiheng', { terms })).toBe('push to GitHub and ask yiheng');
    });

    it('does not join words across punctuation or inside other words', () => {
        expect(applyDictationFixes('get, hub', { terms })).toBe('get, hub');
        expect(applyDictationFixes('githubber', { terms })).toBe('githubber');
    });

    it('applies learned fixes as whole words, case-insensitively', () => {
        const fixes = [{ heard: 'cock', meant: 'CoC' }, { heard: 'sand box', meant: 'sandbox' }];
        expect(applyDictationFixes('Cock runs in a sand box, not a cocktail', { fixes })).toBe('CoC runs in a sandbox, not a cocktail');
    });

    it('leaves text alone with nothing to apply', () => {
        expect(applyDictationFixes('hello world', {})).toBe('hello world');
    });
});

describe('diffDictationFixes', () => {
    it('finds the words the user replaced', () => {
        expect(diffDictationFixes('open the cock dashboard and run tests', 'Open the CoC dashboard and run tests.'))
            .toEqual([{ heard: 'cock', meant: 'CoC' }]);
        expect(diffDictationFixes('push it to get hub now', 'push it to GitHub now')).toEqual([{ heard: 'get hub', meant: 'GitHub' }]);
    });

    it('ignores case at sentence starts but keeps code-like case fixes', () => {
        expect(diffDictationFixes('the build failed', 'The build failed')).toEqual([]);
        expect(diffDictationFixes('push to github now', 'push to GitHub now')).toEqual([{ heard: 'github', meant: 'GitHub' }]);
    });

    it('ignores additions, deletions and rewrites', () => {
        expect(diffDictationFixes('run the tests', 'please run the tests again')).toEqual([]);
        expect(diffDictationFixes('run the tests', 'something entirely different was sent')).toEqual([]);
        expect(diffDictationFixes('a b c d e f', 'a x y z w f')).toEqual([]);
    });
});

describe('DictationFixStore', () => {
    const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-fixes-')), 'voice', 'fixes.json');

    it('applies a fix from the second time it is made, and persists it', () => {
        const file = tmp();
        const store = new DictationFixStore(file);
        store.record('open the cock dashboard', 'open the CoC dashboard');
        expect(store.active()).toEqual([]);
        store.record('the cock server', 'the CoC server');
        expect(store.active()).toEqual([{ heard: 'cock', meant: 'CoC' }]);
        expect(new DictationFixStore(file).active()).toEqual([{ heard: 'cock', meant: 'CoC' }]);
    });

    it('starts empty when the file is missing or broken', () => {
        const file = tmp();
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, '{oops');
        expect(new DictationFixStore(file).active()).toEqual([]);
    });
});

describe('whisperPromptWithTerms', () => {
    it('puts a glossary before the text', () => {
        expect(whisperPromptWithTerms(['GitHub', 'CoC'], 'Fix the')).toBe('Glossary: GitHub, CoC. Fix the');
        expect(whisperPromptWithTerms([], 'Fix the')).toBe('Fix the');
        expect(whisperPromptWithTerms([], undefined)).toBeUndefined();
    });
});
