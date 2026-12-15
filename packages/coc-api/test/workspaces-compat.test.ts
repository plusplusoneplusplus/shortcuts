import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { ProjectService, RepoSchema, RepoWslSchema, createCocClient, createCocTransport, createWorkspacesFacade, startMockCocServer, workspaceJson, type MockCocServer } from '../src';

describe('workspaceJson', () => {
    it('leaves out empty fields and falls back to rootPath for copyPath', () => {
        expect(workspaceJson(create(RepoSchema, { id: 'a', name: 'A', rootPath: '/a' }))).toEqual({
            id: 'a', name: 'A', rootPath: '/a', isGitRepo: false, copyPath: '/a',
        });
    });

    it('maps every full-row field', () => {
        const at = new Date('2026-12-01T00:00:00.000Z');
        expect(workspaceJson(create(RepoSchema, {
            id: 'b', name: 'B', rootPath: '/b', color: '#fff', remoteUrl: 'https://x/y.git', description: 'about',
            isGitRepo: true, copyPath: '\\\\wsl$\\Ubuntu\\b', wsl: create(RepoWslSchema, { distro: '' }), virtual: true,
            projectIcon: 'rocket', projectColor: 'blue', archivedAt: timestampFromDate(at), projectPinned: false, projectSortOrder: 0,
        }))).toEqual({
            id: 'b', name: 'B', rootPath: '/b', color: '#fff', remoteUrl: 'https://x/y.git', description: 'about',
            isGitRepo: true, copyPath: '\\\\wsl$\\Ubuntu\\b', wsl: { distro: null }, virtual: true,
            projectIcon: 'rocket', projectColor: 'blue', archivedAt: at.toISOString(), projectPinned: false, projectSortOrder: 0,
        });
    });
});

describe('createWorkspacesFacade (mock server)', () => {
    let server: MockCocServer;
    const facade = () => createWorkspacesFacade(createCocClient(ProjectService, createCocTransport({ baseUrl: server.url })));

    beforeAll(async () => { server = await startMockCocServer({ port: 0, replyDelayMs: 0 }); });
    afterAll(async () => { await server.close(); });

    it('registers, lists, updates and deletes a workspace in the old shapes', async () => {
        const ws = await facade().register({ id: 'compat-ws', name: 'Compat', rootPath: '/tmp/compat-ws', color: '#123456' });
        expect(ws).toMatchObject({ id: 'compat-ws', name: 'Compat', rootPath: '/tmp/compat-ws', color: '#123456', copyPath: '/tmp/compat-ws' });
        expect((await facade().list()).workspaces.map(w => w.id)).toContain('compat-ws');

        const { workspace } = await facade().update('compat-ws', { name: 'Renamed', description: 'notes' });
        expect(workspace).toMatchObject({ id: 'compat-ws', name: 'Renamed', description: 'notes', color: '#123456' });

        await facade().delete('compat-ws');
        expect((await facade().list()).workspaces.map(w => w.id)).not.toContain('compat-ws');
    });

    it('discovers repos and tracks the active workspace per client', async () => {
        expect((await facade().discover('/tmp/somewhere')).repos).toEqual([{ path: '/tmp/somewhere/new-repo', name: 'new-repo' }]);
        const [first] = (await facade().list()).workspaces;
        expect((await facade().reportActiveWorkspace({ clientId: 'tab-1', workspaceId: first.id })).activeWorkspaceIds).toContain(first.id);
        expect((await facade().reportActiveWorkspace({ clientId: 'tab-1', workspaceId: null })).activeWorkspaceIds).not.toContain(first.id);
    });

    it('passes an abort signal through to the list call', async () => {
        const controller = new AbortController();
        controller.abort();
        await expect(facade().list({ signal: controller.signal })).rejects.toThrow();
    });
});
