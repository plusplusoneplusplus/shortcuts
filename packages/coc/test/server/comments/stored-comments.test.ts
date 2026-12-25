/** The task file and diff comments that Node's agent tools read and change. */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'crypto';
import { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { DiffCommentsManager } from '../../../src/server/tasks/comments/diff-comments-manager';
import { TaskCommentsManager } from '../../../src/server/tasks/comments/task-comments-manager';

const onTask = (comment: string) => ({
    filePath: 'task.md', selection: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 5 }, selectedText: 'x', comment, status: 'open' as const,
});

describe('stored comments', () => {
    let db: NativeDatabase;
    let tasks: TaskCommentsManager;
    beforeEach(() => {
        db = new NativeDatabase(':memory:');
        tasks = new TaskCommentsManager(db);
    });
    afterEach(() => { db.close(); });

    it('are in the database, per workspace', async () => {
        await tasks.addComment('ws1', 'task.md', onTask('one'));
        await tasks.addComment('ws2', 'task.md', onTask('two'));
        const comments = await new TaskCommentsManager(db).getComments('ws1', 'task.md');
        expect(comments.map(c => c.comment)).toEqual(['one']);
        const diffs = new DiffCommentsManager(db);
        const context = { repositoryId: 'r', oldRef: 'main', newRef: 'abc', filePath: 'a.ts' };
        const added = await diffs.addComment('ws1', context, { context, selectedText: 'x', comment: 'c', status: 'open' } as never);
        expect(await diffs.getComments('ws1', diffs.hashContext(context))).toEqual([added]);
        expect(await diffs.getComments('ws2', diffs.hashContext(context))).toEqual([]);
        expect(await diffs.updateComment('ws1', diffs.hashContext(context), added.id, { status: 'resolved' })).toMatchObject({ id: added.id, status: 'resolved' });
    });

    it('on a task file are found under its old .vscode/tasks path until one changes', async () => {
        const { id } = await tasks.addComment('ws', '.vscode/tasks/a/plan.md', onTask('old'));
        expect((await tasks.getComments('ws', 'a/plan.md')).map(c => c.comment)).toEqual(['old']);
        await tasks.updateComment('ws', 'a/plan.md', id, { comment: 'new' });
        expect((await tasks.getComments('ws', 'a/plan.md')).map(c => c.comment)).toEqual(['new']);
    });

    it('name a record that is not JSON', async () => {
        db.prepare("INSERT INTO documents (collection, workspace_id, id, json, updated_at) VALUES ('tasks-comments', 'ws', ?, '{{no', 1)")
            .run(createHash('sha256').update('task.md').digest('hex'));
        await expect(tasks.getComments('ws', 'task.md')).rejects.toThrow(/is not valid JSON/);
    });
});
