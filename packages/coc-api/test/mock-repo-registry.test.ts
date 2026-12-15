import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProjectService, createCocClient, createCocTransport, startMockCocServer, type MockCocServer } from '../src';

describe('mock ProjectService repo registry', () => {
    let server: MockCocServer;
    const rpc = () => createCocClient(ProjectService, createCocTransport({ baseUrl: server.url }));
    const ids = async () => (await rpc().listRepos({ all: true })).repos.map(r => r.id);
    beforeAll(async () => { server = await startMockCocServer({ port: 0, replyDelayMs: 0 }); });
    afterAll(async () => { await server.close(); });

    it('creates, lists, updates and deletes a repo', async () => {
        const { repo } = await rpc().createRepo({ id: 'compat-ws', name: 'Compat', rootPath: '/tmp/compat-ws', color: '#123456' });
        expect(repo).toMatchObject({ id: 'compat-ws', name: 'Compat', rootPath: '/tmp/compat-ws', color: '#123456' });
        expect(await ids()).toContain('compat-ws');

        const { repo: renamed } = await rpc().updateRepo({
            repo: { id: 'compat-ws', name: 'Renamed', description: 'notes' }, updateMask: { paths: ['name', 'description'] },
        });
        expect(renamed).toMatchObject({ id: 'compat-ws', name: 'Renamed', description: 'notes', color: '#123456' });

        await rpc().deleteRepo({ id: 'compat-ws' });
        expect(await ids()).not.toContain('compat-ws');
    });

    it('discovers repos and tracks the active repo per client', async () => {
        expect((await rpc().listRepos({ discoverPath: '/tmp/somewhere' })).repos.map(r => [r.rootPath, r.name])).toEqual([['/tmp/somewhere/new-repo', 'new-repo']]);
        const [first] = await ids();
        expect((await rpc().reportActiveRepo({ clientId: 'tab-1', repoId: first })).activeRepoIds).toContain(first);
        expect((await rpc().reportActiveRepo({ clientId: 'tab-1', repoId: '' })).activeRepoIds).not.toContain(first);
    });
});
