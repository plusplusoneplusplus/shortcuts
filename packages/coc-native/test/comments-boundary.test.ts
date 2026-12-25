/**
 * N-API boundary tests for the comment logic (`src/comments.ts`):
 * `rust/core/tests/comments.rs` pins the Rust core, this replays its golden
 * through the wrapper, so both `path` flavours cross as callers send them.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { describe, expect, it } from 'vitest';

import { buildCommentResolutionTask, enqueueCommentResolution, PageCommentStore } from '../src/comments';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'comments', 'golden.json'), 'utf8'));

describe('comments (through the wrapper)', () => {
    it('builds the resolve chat task in both path flavours', () => {
        for (const c of golden.taskInput) {
            expect(buildCommentResolutionTask(c.run, c.flavour === 'win32' ? 'win32' : 'linux', '/cwd'), c.flavour).toEqual(c.output);
        }
        let enqueued: any;
        const queues = { getOrCreateBridge: () => undefined, registry: { getQueueForRepo: () => ({ enqueue: (input: any) => { enqueued = input; return 't1'; } }) } };
        const run = golden.taskInput[0].run;
        expect(enqueueCommentResolution(queues, run)).toBe('t1');
        expect(enqueued).toEqual(buildCommentResolutionTask(run));
    });

    it('has no page comments of its own without coc-server', async () => {
        const store = new PageCommentStore('/data');
        for (const call of [store.open(), store.deleteChat('ws', 'chat'), store.agentReply('ws', 'chat', {})]) {
            await expect(call).rejects.toMatchObject({ code: 'unavailable' });
        }
    });
});
