import { expect, it } from 'vitest';
import { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { DiffCommentsManager } from '../../src/server/tasks/comments/diff-comments-manager';
import { diffCommentsFrontRegistration } from '../../src/server/tasks/comments/front-registration';

it('a diff comment changed by coc-server reaches the open pages', async () => {
    const database = new NativeDatabase(':memory:');
    try {
        const manager = new DiffCommentsManager(database);
        const context = { repositoryId: 'r', filePath: 'a.ts', oldRef: 'main', newRef: 'abc' };
        const comment = await manager.addComment('ws', context, { selectedText: 'x', comment: 'hi', status: 'open' } as any);
        const sent: unknown[] = [];
        const { handle } = diffCommentsFrontRegistration({
            store: { getDatabase: () => database },
            getWsServer: () => ({ broadcastProcessEvent: message => { sent.push(message); }, broadcastFileEvent: () => {} }),
        }).events!['diff-comment-changed'];
        const at = { workspaceId: 'ws', storageKey: manager.hashContext(context) };
        await handle({ ...at, action: 'added', commentId: comment.id });
        await handle({ ...at, action: 'updated', commentId: 'gone' });
        await handle({ ...at, action: 'deleted', commentId: 'gone' });
        expect(sent).toEqual([
            { type: 'diff-comment-updated', action: 'added', ...at, comment },
            { type: 'diff-comment-updated', action: 'deleted', ...at, commentId: 'gone' },
        ]);
    } finally {
        database.close();
    }
});

it('a comment on a task file that coc-server resolved reaches the open pages', () => {
    const sent: unknown[] = [];
    const { handle } = diffCommentsFrontRegistration({
        store: {} as never,
        getWsServer: () => ({ broadcastProcessEvent: () => {}, broadcastFileEvent: (...event) => { sent.push(event); } }),
    }).events!['file-comment-resolved'];
    void handle({ filePath: 'plan.md', commentId: 'c' });
    expect(sent).toEqual([['plan.md', { type: 'comment-resolved', filePath: 'plan.md', commentId: 'c' }]]);
});
