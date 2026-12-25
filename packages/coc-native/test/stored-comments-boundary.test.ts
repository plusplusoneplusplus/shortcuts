/**
 * N-API boundary tests for the stored task and diff comments
 * (`src/stored-comments.ts`); `rust/core/tests/task_comments.rs` pins the
 * Rust core. New comments get real ids and times here.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { NativeDatabase } from '../src/sqlite';
import { hashDiffContext, isValidWorkspaceId, StoredCommentStore } from '../src/stored-comments';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'task_comments', 'golden.json'), 'utf8'));

describe('task and diff comments (through the wrapper)', () => {
    let db: NativeDatabase;
    beforeEach(() => { db = new NativeDatabase(':memory:'); });
    afterEach(() => { db.close(); });

    it('checks ids and hashes diffs', () => {
        for (const c of golden.workspaceId) expect(isValidWorkspaceId(c.input), c.input).toBe(c.output);
        for (const c of golden.diffHash) expect(hashDiffContext(c.input)).toBe(c.output);
    });

    it('stores a diff comment under the diff its context names', () => {
        const store = new StoredCommentStore<any>(db, 'diff');
        const context = { repositoryId: 'r', oldRef: 'a', newRef: 'b', filePath: 'x.ts' };
        const added = store.add('ws', '', { context, comment: 'x' });
        expect(store.read('ws', hashDiffContext(context))).toEqual([added]);
        expect(store.read('other', hashDiffContext(context))).toEqual([]);
    });

    it('updates time and keeps the id', () => {
        const store = new StoredCommentStore<any>(db, 'task');
        const added = store.add('ws', 'a.md', { comment: 'x' });
        const updated = store.update('ws', 'a.md', added.id, { comment: 'y', id: 'no' })!;
        expect(updated).toMatchObject({ id: added.id, createdAt: added.createdAt, comment: 'y' });
        expect(store.read('ws', 'a.md')).toEqual([updated]);
        expect(store.update('ws', 'a.md', 'gone', { comment: 'z' })).toBeNull();
    });
});
