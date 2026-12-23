/**
 * N-API boundary tests for the queue task helpers.
 *
 * `rust/core/tests/queue_support.rs` pins the Rust core against the
 * TypeScript it replaced. This replays the same golden through the wrapper,
 * so the crossing (absent result keys, V8's `Malformed JSON` wording and
 * number reading, payload values, files on disk, the async image read) is
 * checked as callers see it, with exact key order.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
    buildImplementPlanPrSubmitPrompt,
    getImplementPlanReference,
    ImageBlobStore,
    parseImplementPlanPrSubmitResult,
    resolveTaskPrompt,
} from '../src/queue-support';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'queue_support', 'golden.json'), 'utf8'),
);

function tempDir(): string {
    return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'queue-support-')));
}

function substitute(value: any, dir: string): any {
    if (typeof value === 'string') return value.split('<dir>').join(dir);
    if (Array.isArray(value)) return value.map(item => substitute(item, dir));
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v, dir)]));
    }
    return value;
}

describe('queue support boundary', () => {
    it('builds the PR-submit prompt', () => {
        for (const c of golden.buildPrompt) {
            expect(buildImplementPlanPrSubmitPrompt(c.input)).toBe(c.output);
        }
    });

    it('parses PR_SUBMIT_RESULT blocks', () => {
        for (const c of golden.parseResult) {
            expect(JSON.stringify(parseImplementPlanPrSubmitResult(c.response)), c.response).toBe(JSON.stringify(c.output));
        }
    });

    it('derives the plan reference', () => {
        for (const c of golden.planReference) {
            expect(getImplementPlanReference({ payload: c.payload }), JSON.stringify(c.payload)).toBe(c.output);
        }
        expect(getImplementPlanReference({ payload: { context: { files: [undefined] }, prompt: undefined } }))
            .toBe('Review the listed commits to understand the implemented plan.');
    });

    it('resolves task prompts from files on disk', () => {
        for (const c of golden.resolveTaskPrompt) {
            const dir = tempDir();
            try {
                for (const sub of c.dirs) fs.mkdirSync(path.join(dir, sub));
                for (const [name, content] of Object.entries(c.files)) {
                    fs.writeFileSync(path.join(dir, name), Buffer.from(content as string, 'base64'));
                }
                const row = resolveTaskPrompt(c.taskId, substitute(c.task, dir));
                const scrubbed = JSON.stringify(row).split(JSON.stringify(dir).slice(1, -1)).join('<dir>');
                expect(scrubbed, c.taskId).toBe(JSON.stringify(c.output));
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        }
    });

    it('keeps win32 paths verbatim', () => {
        expect(resolveTaskPrompt('t', { type: 'chat', payload: { planFilePath: 'Z:\\no-such\\plan.md', prompt: 'x' } })).toEqual({
            taskId: 't',
            type: 'chat',
            planFilePath: 'Z:\\no-such\\plan.md',
            resolvedPrompt: '=== Prompt ===\nx',
        });
    });

    it('loads externalized images', async () => {
        for (const c of golden.loadImages) {
            const dir = tempDir();
            try {
                let file = path.join(dir, 'missing.images.json');
                if (c.content === 'dir') file = dir;
                else if (c.content !== null) {
                    file = path.join(dir, 'x.images.json');
                    fs.writeFileSync(file, Buffer.from(c.content, 'base64'));
                }
                expect(await ImageBlobStore.loadImages(file)).toEqual(c.output);
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        }
    });
});
