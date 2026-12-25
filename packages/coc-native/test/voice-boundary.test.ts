/**
 * N-API boundary tests for the dictation AI pass: the golden of
 * `rust/core/tests/voice.rs`, replayed through the wrapper.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { expect, it } from 'vitest';

import { applyDictationEdits, buildDictationFixPrompt, parseDictationEdits } from '../src/voice';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'voice', 'golden.json'), 'utf8'),
);

it('answers the AI pass prompt and edit checks through the wrapper', () => {
    for (const c of golden.buildDictationFixPrompt) {
        expect(buildDictationFixPrompt(c.text, { context: c.context ?? undefined, terms: c.terms })).toBe(c.out);
    }
    for (const c of golden.parseDictationEdits) expect(parseDictationEdits(c.reply)).toEqual(c.out);
    for (const c of golden.applyDictationEdits) expect(applyDictationEdits(c.text, c.edits)).toBe(c.out);
});
