import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startMockCocServer, type MockCocServer } from '@plusplusoneplusplus/coc-api';
import { CocClient } from '../../../src/react/api/coc-client';
import { repoGroupsApi } from '../../../src/react/api/repoGroups';

// The real module, against the coc-api mock server.
vi.unmock('../../../src/react/api/repoGroups');

describe('repoGroupsApi (projects over ProjectService)', () => {
    let server: MockCocServer;
    const groups = () => repoGroupsApi(new CocClient({ baseUrl: server.url }));

    beforeAll(async () => { server = await startMockCocServer({ port: 0, replyDelayMs: 0 }); });
    afterAll(async () => { await server.close(); });

    it('creates, reads, patches and deletes a group in the old shapes', async () => {
        const created = await groups().create({ name: 'Platform', members: ['repo-shortcuts', 'repo-blog'], descriptions: { 'repo-blog': 'Docs' }, readOnly: { 'repo-blog': true } });
        expect(created.workspace).toMatchObject({ name: 'Platform', virtual: true });
        expect(created.members).toEqual([
            { workspaceId: 'repo-shortcuts', stale: false, name: 'shortcuts', rootPath: '/Users/mock/src/shortcuts', readOnly: false },
            { workspaceId: 'repo-blog', stale: false, name: 'blog', rootPath: '/Users/mock/src/blog', description: 'Docs', readOnly: true },
        ]);
        const id = created.workspace.id;

        // A patch that names only some notes keeps the others.
        const patched = await groups().update(id, { descriptions: { 'repo-shortcuts': 'App' }, runOn: { serverId: 'local' }, icon: 'code', archived: true,
            sandboxSetup: { 'repo-shortcuts': { command: 'npm ci' } }, models: { threads: { provider: 'claude', model: 'sonnet', effortTier: 'deep' } } });
        expect(patched.members.map(m => [m.workspaceId, m.description, m.readOnly])).toEqual([['repo-shortcuts', 'App', false], ['repo-blog', 'Docs', true]]);
        expect(patched).toMatchObject({ runOn: { serverId: 'local' }, projectIcon: 'code', sandboxSetup: { 'repo-shortcuts': { command: 'npm ci' } },
            models: { threads: { provider: 'claude', model: 'sonnet', effortTier: 'deep' } } });
        expect(patched.archivedAt).toMatch(/^\d{4}-/);

        const cleared = await groups().update(id, { runOn: null, sandboxSetup: { 'repo-shortcuts': null }, archived: false });
        expect(cleared.runOn).toBeUndefined();
        expect(cleared.sandboxSetup).toBeUndefined();
        expect(cleared.archivedAt).toBeUndefined();
        expect(await groups().get(id)).toEqual(cleared);

        await groups().delete(id);
        await expect(groups().get(id)).rejects.toMatchObject({ status: 404 });
    });

    it('rejects notes or flags for repos outside the group before saving', async () => {
        await expect(groups().update('proj-coc', { members: ['repo-shortcuts'], readOnly: { 'repo-blog': true } }))
            .rejects.toThrow(/Read-only key "repo-blog" is not a member/);
        await expect(groups().create({ name: 'X', members: ['repo-blog'], descriptions: { 'repo-ios': 'x' } }))
            .rejects.toMatchObject({ status: 400 });
    });

    it('stamps adoption once and marks threads', async () => {
        const adopted = await groups().updateThreads('proj-coc', { adopt: true });
        expect(adopted.adoptedAt).toMatch(/^\d{4}-/);
        const marked = await groups().updateThreads('proj-coc', { threadId: 'chat-1', resolved: true });
        expect(marked.adoptedAt).toBe(adopted.adoptedAt);
        expect(marked.threadMarks?.['chat-1']).toMatchObject({ resolved: true });
    });

    it('answers the access snapshot (off on the mock) and 404s an unknown project', async () => {
        expect(await groups().access()).toEqual({ enabled: false, members: [] });
        await expect(groups().access('proj-missing')).rejects.toMatchObject({ status: 404 });
    });
});
