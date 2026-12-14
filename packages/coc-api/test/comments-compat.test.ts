import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CommentService, createCocClient, createCocTransport, createCommentsFacade } from '../src';
import { startMockCocServer, type MockCocServer } from '../src/mock';

describe('createCommentsFacade (REST shapes over CommentService)', () => {
    let server: MockCocServer;
    beforeAll(async () => { server = await startMockCocServer({ port: 0, replyDelayMs: 0 }); });
    afterAll(async () => { await server.close(); });
    const facade = () => createCommentsFacade(createCocClient(CommentService, createCocTransport({ baseUrl: server.url })));

    it('round-trips raw ids, replies and updates', async () => {
        const c = facade();
        const made = await c.create('repo-shortcuts', 'file', 'plan.md', { comment: 'Hi', author: 'Me' });
        expect(made).toMatchObject({ comment: 'Hi', status: 'open', replies: [] });
        expect(typeof made.id).toBe('string');
        expect(made.id).toMatch(/^c\d+$/);
        expect(typeof made.createdAt).toBe('string');

        const reply = await c.addReply('repo-shortcuts', 'file', 'plan.md', made.id as string, { text: 'Yes', author: 'You' });
        expect(reply).toMatchObject({ text: 'Yes', author: 'You' });
        expect(reply.id).toMatch(/^c\d+$/);
        expect(await c.updateReply('repo-shortcuts', 'file', 'plan.md', made.id as string, reply.id as string, 'Yes!')).toMatchObject({ text: 'Yes!' });

        const updated = await c.update('repo-shortcuts', 'file', 'plan.md', made.id as string, { status: 'resolved', id: 'ignored' });
        expect(updated).toMatchObject({ id: made.id, status: 'resolved', comment: 'Hi' });
        expect((updated.replies as unknown[]).length).toBe(1);
        // camelCase fields (a field mask can't name them over JSON) and clearing.
        const camel = await c.update('repo-shortcuts', 'file', 'plan.md', made.id as string, { resolvedAt: '2026-01-01T00:00:00.000Z', selectedText: 'x' });
        expect(camel).toMatchObject({ resolvedAt: '2026-01-01T00:00:00.000Z', selectedText: 'x', status: 'resolved' });
        const cleared = await c.update('repo-shortcuts', 'file', 'plan.md', made.id as string, { resolvedAt: null });
        expect(cleared.resolvedAt ?? null).toBeNull();

        const asked = await c.askAI('repo-shortcuts', 'file', 'plan.md', made.id as string, { question: 'why' });
        expect(asked.aiResponse).toContain('why');
        expect(asked.reply).toMatchObject({ isAI: true });

        expect(await c.counts('repo-shortcuts', 'file')).toEqual({ 'plan.md': 1 });
        expect((await c.list('repo-shortcuts', 'file', 'plan.md')).map(x => x.id)).toEqual([made.id]);
        expect((await c.get('repo-shortcuts', 'file', 'plan.md', made.id as string)).id).toBe(made.id);

        await c.deleteReply('repo-shortcuts', 'file', 'plan.md', made.id as string, reply.id as string);
        await c.delete('repo-shortcuts', 'file', 'plan.md', made.id as string);
        expect(await c.list('repo-shortcuts', 'file', 'plan.md')).toEqual([]);
    });

    it('keeps a note root in the target', async () => {
        const c = facade();
        const made = await c.create('repo-shortcuts', 'note', { key: 'a.md', root: 'r1' }, { comment: 'x' });
        expect((await c.list('repo-shortcuts', 'note', { key: 'a.md', root: 'r1' })).map(x => x.id)).toEqual([made.id]);
        expect(await c.list('repo-shortcuts', 'note', { key: 'a.md' })).toEqual([]);
        expect((await c.get('repo-shortcuts', 'note', { key: 'a.md', root: 'r1' }, made.id as string)).comment).toBe('x');
    });
});
