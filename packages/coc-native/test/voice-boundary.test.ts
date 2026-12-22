/**
 * N-API boundary tests for the voice rules.
 *
 * `rust/core/tests/voice.rs` pins the Rust core against the TypeScript it
 * replaced (`packages/coc/src/server/voice`). This replays the same golden
 * through the wrapper, so absent results (`undefined`, not `null`), the
 * learned-fix store's file bytes and the model catalog's shape are checked
 * as callers see them.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
    applyDictationEdits,
    applyDictationFixes,
    buildDictationFixPrompt,
    cleanWhisperOutput,
    diffDictationFixes,
    DictationFixStore,
    extractDictationTerms,
    isCodeLikeTerm,
    isWav,
    parseDictationEdits,
    parseFoundryEndpoint,
    phoneticKey,
    pickFoundryWhisperModel,
    soundsAlike,
    trimVoicePrompt,
    whisperInstaller,
    whisperLanguage,
    whisperModelCatalog,
    whisperPromptWithTerms,
} from '../src/voice';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'voice', 'golden.json'), 'utf8'),
);

const orUndefined = (v: unknown) => (v === null ? undefined : v);

describe('voice golden through the wrapper', () => {
    it('dictation rules', () => {
        for (const c of golden.isCodeLikeTerm) expect(isCodeLikeTerm(c.word), c.word).toBe(c.out);
        for (const c of golden.extractDictationTerms) {
            expect(c.max === null ? extractDictationTerms(c.context) : extractDictationTerms(c.context, c.max)).toEqual(c.out);
        }
        for (const c of golden.phoneticKey) expect(phoneticKey(c.text)).toBe(c.out);
        for (const c of golden.applyDictationFixes) {
            expect(applyDictationFixes(c.text, { terms: c.terms, fixes: c.fixes })).toBe(c.out);
        }
        for (const c of golden.diffDictationFixes) expect(diffDictationFixes(c.dictated, c.sent)).toEqual(c.out);
        for (const c of golden.whisperPromptWithTerms) {
            expect(whisperPromptWithTerms(c.terms, orUndefined(c.prompt) as string | undefined)).toBe(orUndefined(c.out));
        }
    });

    it('learned-fix store, file bytes included', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-voice-boundary-'));
        try {
            const file = path.join(dir, 'voice', 'dictation-fixes.json');
            let now = 0;
            const store = new DictationFixStore(file, () => now);
            for (const step of golden.store.steps) {
                now = step.now;
                expect(store.record(step.dictated, step.sent)).toEqual(step.found);
                expect(store.active()).toEqual(step.active);
            }
            expect(fs.readFileSync(file, 'utf8')).toBe(golden.store.file);
            expect(new DictationFixStore(file).active()).toEqual(golden.store.reloaded);
            expect(DictationFixStore.forDataDir(dir).active()).toEqual(golden.store.reloaded);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('AI pass prompt and edit checks', () => {
        for (const c of golden.buildDictationFixPrompt) {
            expect(buildDictationFixPrompt(c.text, { context: orUndefined(c.context) as string | undefined, terms: c.terms })).toBe(c.out);
        }
        for (const c of golden.parseDictationEdits) expect(parseDictationEdits(c.reply)).toEqual(c.out);
        for (const c of golden.soundsAlike) expect(soundsAlike(c.heard, c.meant), `${c.heard} -> ${c.meant}`).toBe(c.out);
        for (const c of golden.applyDictationEdits) expect(applyDictationEdits(c.text, c.edits)).toBe(c.out);
    });

    it('whisper and Foundry helpers', () => {
        for (const c of golden.cleanWhisperOutput) expect(cleanWhisperOutput(c.text)).toBe(c.out);
        for (const c of golden.whisperLanguage) expect(whisperLanguage(c.model, orUndefined(c.language) as string | undefined)).toBe(c.out);
        expect(whisperModelCatalog()).toEqual(golden.models);
        for (const c of golden.trimVoicePrompt) {
            const prompt = orUndefined(c.prompt) as string | undefined;
            expect(c.max === null ? trimVoicePrompt(prompt) : trimVoicePrompt(prompt, c.max)).toBe(orUndefined(c.out));
        }
        for (const c of golden.isWav) expect(isWav(Buffer.from(c.hex, 'hex'))).toBe(c.out);
        for (const c of golden.parseFoundryEndpoint) expect(parseFoundryEndpoint(c.output)).toBe(orUndefined(c.out));
        for (const c of golden.pickFoundryWhisperModel) expect(pickFoundryWhisperModel(c.ids, c.preferred)).toBe(orUndefined(c.out));
        for (const c of golden.whisperInstaller) expect(whisperInstaller(c.platform)).toBe(c.out);
    });
});
