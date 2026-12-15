import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WorkItemService, WorkItemRequestError, createCocClient, createCocTransport, createWorkItemsFacade } from '../src';
import { startMockCocServer, type MockCocServer } from '../src/mock';

describe('createWorkItemsFacade (REST shapes over WorkItemService)', () => {
    let server: MockCocServer;
    beforeAll(async () => { server = await startMockCocServer({ port: 0, replyDelayMs: 0 }); });
    afterAll(async () => { await server.close(); });
    const facade = () => createWorkItemsFacade(createCocClient(WorkItemService, createCocTransport({ baseUrl: server.url })));
    const opts = { workspaceId: 'repo-shortcuts' };

    it('lists, groups and reads items as stored records', async () => {
        const w = facade();
        const page = await w.listForOrigin('repo-shortcuts', { limit: 2 }, opts);
        expect(page.total).toBe(4);
        expect(page.hasMore).toBe(true);
        expect(page.items[0]).toMatchObject({ id: 'wi-4', workItemNumber: 4, status: 'executing', type: 'work-item' });
        const running = await w.listForOrigin('repo-shortcuts', { status: ['executing'] }, opts);
        expect(running.items.map((i: { id: string }) => i.id)).toEqual(['wi-4']);
        const grouped = await w.groupedForOrigin('repo-shortcuts', { limit: 10 }, opts);
        expect(Object.keys(grouped.groups).sort()).toEqual(['created', 'done', 'executing', 'planning']);
        expect(grouped.groups.created).toMatchObject({ total: 1, hasMore: false });
        expect((await w.getForOrigin('repo-shortcuts', 'wi-3', opts)).title).toBe('Windows path join breaks');
    });

    it('creates, updates, pins and deletes', async () => {
        const w = facade();
        const made = await w.createForOrigin('repo-shortcuts', { title: 'From facade', description: 'D' }, opts);
        expect(made).toMatchObject({ title: 'From facade', description: 'D', status: 'created' });
        const renamed = await w.updateForOrigin('repo-shortcuts', made.id, { title: 'Renamed' }, opts);
        expect(renamed.title).toBe('Renamed');
        expect((await w.pinForOrigin('repo-shortcuts', made.id, true, opts)).pinnedAt).toBeTruthy();
        await w.deleteForOrigin('repo-shortcuts', made.id, opts);
        const missing = await w.getForOrigin('repo-shortcuts', made.id, opts).catch((e: unknown) => e);
        expect(missing).toBeInstanceOf(WorkItemRequestError);
        expect(missing).toMatchObject({ status: 404 });
    });

    it('reports a missing chat binding as a 404', async () => {
        await expect(facade().getChatBindingForOrigin('repo-shortcuts', 'wi-3')).rejects.toMatchObject({ status: 404 });
    });
});
