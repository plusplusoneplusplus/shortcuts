/**
 * N-API boundary tests for task and diff comments (`src/stored-comments.ts`).
 *
 * `rust/core/tests/task_comments.rs` pins the Rust core against the
 * TypeScript it replaced (coc's `server/tasks/comments/*.ts`). This replays
 * the same golden through the wrapper. New comments get real ids and times
 * here, so those are compared by shape.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildCommentResolutionTask } from '../src/comments';
import { NativeDatabase } from '../src/sqlite';
import {
    buildCommentAskAIPrompt, hashDiffContext, isValidDiffCommentKey, isValidWorkspaceId, StoredCommentStore,
} from '../src/stored-comments';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'task_comments', 'golden.json'), 'utf8'));

/** Ids and times minted by a run become placeholders. */
const scrub = (value: unknown) => JSON.parse(JSON.stringify(value ?? null)
    .replace(/"(?:uuid-\d+|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12})"/g, '"<id>"')
    .replace(/"20\d\d-\d\d-\d\dT[\d:.]+Z"/g, '"<time>"'));

const list = (value: string | undefined) => (value ?? '').split(',').map(v => v.trim()).filter(Boolean);

describe('task and diff comments golden (through the wrapper)', () => {
    let db: NativeDatabase;
    beforeEach(() => { db = new NativeDatabase(':memory:'); });
    afterEach(() => { db.close(); });

    it('checks ids and hashes diffs', () => {
        for (const c of golden.workspaceId) expect(isValidWorkspaceId(c.input), c.input).toBe(c.output);
        for (const c of golden.diffKey) expect(isValidDiffCommentKey(c.input), c.input).toBe(c.output);
        for (const c of golden.diffHash) expect(hashDiffContext(c.input)).toBe(c.output);
    });

    it('writes Ask AI prompts', () => {
        for (const c of golden.ask) expect(buildCommentAskAIPrompt(c.diff ? 'diff' : 'document', c.comment, c.body)).toBe(c.output);
    });

    it('moves comments with their text', () => {
        const store = new StoredCommentStore<any>(db, 'task');
        for (const [i, c] of golden.relocate.entries()) {
            store.write('ws', `${i}.md`, c.comments);
            const now = c.output ?? c.comments;
            expect(store.relocated('ws', `${i}.md`, c.content), c.content).toEqual(now);
            expect(store.read('ws', `${i}.md`), c.content).toEqual(now);
        }
    });

    it('edits one stored comment', () => {
        const store = new StoredCommentStore<any>(db, 'task');
        const { id } = store.add('ws', 'a.md', { comment: 'x' });
        const replied = store.mutate('ws', 'a.md', id, { op: 'addReply', replyId: 'r1', body: { text: 'why?', author: 'You' } });
        expect(replied).toMatchObject({ comment: { id, comment: 'x', replies: [{ id: 'r1', text: 'why?' }] }, reply: { id: 'r1', author: 'You' } });
        expect(store.read('ws', 'a.md')).toEqual([(replied as any).comment]);
        expect(store.mutate('ws', 'a.md', 'gone', { op: 'delete' })).toEqual({ error: 'Comment not found', status: 404 });
        expect(store.mutate('ws', 'a.md', id, { op: 'delete' })).toEqual({});
        expect(store.read('ws', 'a.md')).toEqual([]);
    });

    for (const scenario of golden.stores) {
        it(`stores: ${scenario.name}`, () => {
            const store = new StoredCommentStore<any>(db, scenario.diff ? 'diff' : 'task');
            const insert = db.prepare('INSERT INTO documents (collection, workspace_id, id, json, updated_at) VALUES (?, ?, ?, ?, 1)');
            for (const row of scenario.rows) insert.run(scenario.diff ? 'diff-comments' : 'tasks-comments', ...row);
            const ids = new Map<string, string>();
            const run = (step: any): unknown => {
                const ws = step.ws ?? 'ws';
                const q = step.query ?? {};
                switch (step.op) {
                    case 'read': return store.read(ws, step.key);
                    case 'write': return store.write(ws, step.key, step.comments);
                    case 'create': {
                        const made = store.create(ws, step.key, step.body);
                        if ('comment' in made) ids.set(step.output.comment.id, made.comment.id);
                        return made;
                    }
                    case 'add': return store.add(ws, '', step.fields);
                    case 'update': return store.update(ws, step.key, ids.get(step.id) ?? step.id, step.updates);
                    case 'listAll': return store.listAll(ws, q.oldRef, q.newRef);
                    case 'counts': return store.counts(ws, { oldRef: q.oldRef, newRef: q.newRef, statuses: list(q.status) });
                    case 'totals': return store.totals(ws, list(q.commits), list(q.status));
                    default: {
                        const prepared = store.prepareResolve(ws, step.key, step.body, step.key && `${scenario.taskRoot}/${step.key}`);
                        if ('error' in prepared) return { answer: prepared };
                        return {
                            answer: { taskId: 'task-1', ...(scenario.diff ? { totalCount: prepared.total } : {}) },
                            input: buildCommentResolutionTask({ ...prepared.run, workspaceId: ws, rootPath: '/repo' }, 'linux', '/'),
                        };
                    }
                }
            };
            for (const step of scenario.steps) expect(scrub(run(step)), JSON.stringify(step)).toEqual(scrub(step.output));
        });
    }

    it('updates time and keeps the id', () => {
        const store = new StoredCommentStore<any>(db, 'task');
        const added = store.add('ws', 'a.md', { comment: 'x' });
        const updated = store.update('ws', 'a.md', added.id, { comment: 'y', id: 'no' })!;
        expect(updated).toMatchObject({ id: added.id, createdAt: added.createdAt, comment: 'y' });
        expect(store.read('ws', 'a.md')).toEqual([updated]);
    });
});
