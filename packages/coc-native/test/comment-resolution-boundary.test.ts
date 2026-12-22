/**
 * N-API boundary tests for the "Resolve with AI" prompts.
 *
 * `rust/core/tests/comment_resolution.rs` pins the Rust renderer against the
 * TypeScript it replaced (coc's `comments/comment-resolution.ts`). This
 * replays the same golden through the wrapper, so optional fields, sort keys
 * (`Infinity`, ties) and Unicode cross as callers send them.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { buildDiffResolvePrompt, buildDocumentResolvePrompt } from '../src/comment-resolution';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(
    readFileSync(join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'comment_resolution', 'golden.json'), 'utf8'),
    (_key, value) => (value === 'Infinity' ? Infinity : value === '-Infinity' ? -Infinity : value),
);

describe('comment resolution golden (through the wrapper)', () => {
    it('renders document prompts', () => {
        for (const c of golden.document) {
            expect(buildDocumentResolvePrompt(c.input), JSON.stringify(c.input)).toBe(c.prompt);
        }
    });

    it('renders diff prompts', () => {
        for (const c of golden.diff) {
            expect(buildDiffResolvePrompt(c.input), JSON.stringify(c.input)).toBe(c.prompt);
        }
    });

    it('accepts items with null and extra fields as the adapters build them', () => {
        const prompt = buildDocumentResolvePrompt({
            displayPath: 'a.md',
            items: [{ id: 'x', comment: 'c', replies: [{ author: undefined, text: 't' }], order: Number.NaN, extra: 1 } as any],
        });
        expect(prompt).toContain('**Replies:**\n> t\n\n');
    });
});
