import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import type { DescService } from '@bufbuild/protobuf';
import { ProjectService, RemoteServerKind, ServerService, createCocClient, createCocTransport, type Project } from '@plusplusoneplusplus/coc-api';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { readRepoGroup } from '../../../src/server/workspaces/repo-group-workspace';
import { rustFrontUnavailable } from '../targets';
import { startFilesServer } from '../without-node';

describe.skipIf(rustFrontUnavailable())('Connect RPC: ProjectService', { timeout: 30_000 }, () => {
    let tmpDir: string;
    let store: SqliteProcessStore;
    let server: Awaited<ReturnType<typeof startFilesServer>>;

    async function addRepo(id: string, name: string, remoteUrl?: string) {
        const rootPath = path.join(tmpDir, 'src', name);
        fs.mkdirSync(rootPath, { recursive: true });
        await store.registerWorkspace({ id, name, rootPath, ...(remoteUrl ? { remoteUrl } : {}) });
    }

    const client = <T extends DescService>(service: T) => createCocClient(service, createCocTransport({ baseUrl: server.url }));
    /** The projects in the user's order. */
    async function listed(includeArchived = false): Promise<Project[]> {
        const reposDir = path.join(tmpDir, 'repos');
        const ids = fs.existsSync(reposDir) ? fs.readdirSync(reposDir).filter(id => readRepoGroup(tmpDir, id)) : [];
        const projects = await Promise.all(ids.map(async id => (await client(ProjectService).getProject({ id })).project!));
        return projects.filter(p => includeArchived || !p.archivedAt).sort((a, b) => a.sortOrder - b.sortOrder);
    }

    beforeEach(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-rpc-projects-'));
        server = await startFilesServer(tmpDir);
        store = new SqliteProcessStore({ dbPath: path.join(tmpDir, 'processes.db') });
        await addRepo('ws-app', 'app', 'https://github.com/o/app');
        await addRepo('ws-docs', 'docs');
    });

    afterEach(async () => {
        store?.close();
        await server?.close();
    });

    it('creates a project from known repos, with icon and color', async () => {
        const { project } = await client(ProjectService).createProject({ name: 'My App', repoIds: ['ws-app', 'ws-docs'], icon: 'code', color: 'blue' });
        expect(project).toMatchObject({ name: 'My App', icon: 'code', color: 'blue', pinned: false });
        expect(project!.id).toMatch(/^group-/);
        expect(project!.repos.map(r => [r.id, r.name, r.remoteUrl, r.missing])).toEqual([
            ['ws-app', 'app', 'https://github.com/o/app', false],
            ['ws-docs', 'docs', '', false],
        ]);
    });

    it('rejects an unknown repo, a bad icon and an empty or overlong name without creating anything', async () => {
        const projects = client(ProjectService);
        const long = await projects.createProject({ name: 'n'.repeat(300), repoIds: ['ws-app'] }).catch(e => ConnectError.from(e));
        expect(long).toMatchObject({ code: Code.InvalidArgument, rawMessage: 'Project name must be at most 100 characters' });
        await expect(projects.createProject({ name: 'X', repoIds: ['nope'] })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(projects.createProject({ name: 'X', repoIds: ['ws-app'], icon: 'Bad Icon' })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(projects.createProject({ name: ' ', repoIds: ['ws-app'] })).rejects.toMatchObject({ code: Code.InvalidArgument });
        expect(await listed()).toEqual([]);
    });

    it('keeps the id short for a long name at the limit', async () => {
        const { project } = await client(ProjectService).createProject({ name: 'Long name '.repeat(10).trim(), repoIds: ['ws-app'] });
        expect(project?.name).toHaveLength(99);
        expect(project?.id.length).toBeLessThanOrEqual('group-'.length + 48);
    });

    it('updates only the masked fields, stores pins in the project, and lists pinned first', async () => {
        const projects = client(ProjectService);
        const a = (await projects.createProject({ name: 'Alpha', repoIds: ['ws-app'] })).project!;
        const b = (await projects.createProject({ name: 'Beta', repoIds: ['ws-docs'] })).project!;
        const { project } = await projects.updateProject({
            project: { id: a.id, name: 'Alpha 2', color: 'red', pinned: true, threadModel: { provider: 'claude', model: 'opus', effort: 'high' } },
            updateMask: { paths: ['name', 'pinned', 'thread_model'] },
        });
        expect(project).toMatchObject({ name: 'Alpha 2', color: '', pinned: true });
        expect(project!.threadModel).toMatchObject({ provider: 'claude', model: 'opus', effort: 'high', auto: false });
        expect(readRepoGroup(tmpDir, a.id)?.pinnedAt).toBeTruthy();
        expect(readRepoGroup(tmpDir, a.id)?.models?.threads).toEqual({ provider: 'claude', model: 'opus', reasoningEffort: 'high' });

        expect((await listed()).map(p => p.id)).toEqual([a.id, b.id]);
    });

    it('saves the user order with UpdateProject sort_order; pins land on top of Pinned; new projects come first', async () => {
        const projects = client(ProjectService);
        const make = async (name: string) => (await projects.createProject({ name })).project!.id;
        const a = await make('Alpha');
        const b = await make('Beta');
        const c = await make('Gamma');
        const ids = async () => (await listed()).map(p => p.id);
        const move = (id: string, sortOrder: number) => projects.updateProject({ project: { id, sortOrder }, updateMask: { paths: ['sort_order'] } });
        // Nothing saved: by name.
        expect(await ids()).toEqual([a, b, c]);

        const res = await move(c, 0);
        expect(res.project!.sortOrder).toBe(0);
        expect((await listed()).map(p => [p.id, p.sortOrder])).toEqual([[c, 0], [a, 1], [b, 2]]);
        expect(JSON.parse(fs.readFileSync(path.join(tmpDir, 'project-order.json'), 'utf-8')).order).toEqual([c, a, b]);

        // Moving down shifts the ones between up; a place past the end moves it last.
        await move(c, 1);
        expect(await ids()).toEqual([a, c, b]);
        await move(a, 99);
        expect(await ids()).toEqual([c, b, a]);

        // Pinning puts the project on top of Pinned; moving doesn't unpin it.
        await projects.updateProject({ project: { id: a, pinned: true }, updateMask: { paths: ['pinned'] } });
        expect(await ids()).toEqual([a, c, b]);
        await move(a, 2);
        expect((await listed()).map(p => [p.id, p.pinned])).toEqual([[a, true], [c, false], [b, false]]);

        // A new project goes first among the unpinned.
        const d = await make('Delta');
        expect(await ids()).toEqual([a, d, c, b]);
        expect((await listed()).map(p => p.sortOrder)).toEqual([0, 1, 2, 3]);

        expect(ConnectError.from(await move(a, -1).catch(e => e)).code).toBe(Code.InvalidArgument);
        expect(ConnectError.from(await move('group-gone', 0).catch(e => e)).code).toBe(Code.NotFound);
    });

    it('serves the settings sheet: repos to add, auto-continue and where chats run', async () => {
        const projects = client(ProjectService);
        await store.registerWorkspace({ id: 'global-workspace-00', name: 'Global', rootPath: tmpDir });
        await store.registerWorkspace({ id: 'my_work', name: 'my_work', rootPath: tmpDir, virtual: true } as Parameters<SqliteProcessStore['registerWorkspace']>[0]);
        const a = (await projects.createProject({ name: 'Alpha', repoIds: ['ws-app'] })).project!;
        expect((await projects.listRepos({})).repos.map(r => [r.id, r.name, r.remoteUrl])).toEqual([
            ['ws-app', 'app', 'https://github.com/o/app'],
            ['ws-docs', 'docs', ''],
        ]);
        expect(a.usageLimitAutoRetry).toBeUndefined();
        expect(a.runServerId).toBe('');

        // Registered, though nothing answers there.
        const box = (await client(ServerService).createRemoteServer({ kind: RemoteServerKind.URL, label: 'Build box', address: 'http://127.0.0.1:9' })).server!.id;
        const { project } = await projects.updateProject({
            project: { id: a.id, usageLimitAutoRetry: false, runServerId: box },
            updateMask: { paths: ['usage_limit_auto_retry', 'run_server_id'] },
        });
        expect(project).toMatchObject({ usageLimitAutoRetry: false, runServerId: box });
        // Every run location is accepted: a sandbox here, or a registered server even while it is down.
        await projects.updateProject({ project: { id: a.id, runServerId: 'local' }, updateMask: { paths: ['run_server_id'] } });
        expect(readRepoGroup(tmpDir, a.id)?.runOn).toEqual({ serverId: 'local' });
        await projects.updateProject({ project: { id: a.id, runServerId: box }, updateMask: { paths: ['run_server_id'] } });
        expect(readRepoGroup(tmpDir, a.id)).toMatchObject({ usageLimitAutoRetry: false, runOn: { serverId: box } });

        const cleared = await projects.updateProject({ project: { id: a.id }, updateMask: { paths: ['usage_limit_auto_retry', 'run_server_id'] } });
        expect(cleared.project?.usageLimitAutoRetry).toBeUndefined();
        expect(cleared.project?.runServerId).toBe('');
        expect(readRepoGroup(tmpDir, a.id)?.runOn).toBeUndefined();
        await expect(projects.updateProject({ project: { id: a.id, runServerId: 'nope' }, updateMask: { paths: ['run_server_id'] } }))
            .rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('archives out of the default list and refuses unknown mask paths', async () => {
        const projects = client(ProjectService);
        const a = (await projects.createProject({ name: 'Old', repoIds: ['ws-app'] })).project!;
        await projects.updateProject({ project: { id: a.id, archivedAt: { seconds: 1n } }, updateMask: { paths: ['archived_at'] } });
        expect(await listed()).toEqual([]);
        expect((await listed(true))[0].archivedAt).toBeDefined();
        await expect(projects.updateProject({ project: { id: a.id }, updateMask: { paths: ['project_chat_id'] } }))
            .rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(projects.updateProject({ project: { id: a.id }, updateMask: { paths: [] } }))
            .rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('answers NotFound for unknown and deleted projects', async () => {
        const projects = client(ProjectService);
        const a = (await projects.createProject({ name: 'Gone', repoIds: ['ws-app'] })).project!;
        await projects.deleteProject({ id: a.id });
        await expect(projects.getProject({ id: a.id })).rejects.toMatchObject({ code: Code.NotFound });
        await expect(projects.getProject({ id: 'ws-app' })).rejects.toMatchObject({ code: Code.NotFound });
        await expect(projects.deleteProject({ id: a.id })).rejects.toMatchObject({ code: Code.NotFound });
        await expect(projects.updateProject({ project: { id: 'group-none', name: 'x' }, updateMask: { paths: ['name'] } }))
            .rejects.toMatchObject({ code: Code.NotFound });
    });
});
