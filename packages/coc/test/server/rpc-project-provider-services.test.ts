import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import type { DescService } from '@bufbuild/protobuf';
import { EventService, ExtensionKind, ExtensionService, ProjectService, createCocClient, createCocTransport, createEventService, type Project } from '@plusplusoneplusplus/coc-api';
import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { RuntimeConfigService } from '../../src/config/runtime-config-service';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerProjectService, type ProjectServiceDeps } from '../../src/server/rpc/project-service';
import { createProviderExtensions } from '../../src/server/rpc/provider-extensions';
import type { ServiceImpl } from '@connectrpc/connect';
import { readRepoGroup } from '../../src/server/workspaces/repo-group-workspace';
import { watchOne } from '../helpers/rpc-watch';

/** The workspace registry slice repo groups use, in memory. */
function memoryStore(): ProcessStore {
    const workspaces = new Map<string, WorkspaceInfo>();
    return {
        getWorkspaces: async () => [...workspaces.values()],
        registerWorkspace: async (ws: WorkspaceInfo) => { workspaces.set(ws.id, ws); },
        updateWorkspace: async (id: string, patch: Partial<WorkspaceInfo>) => {
            const ws = workspaces.get(id);
            if (ws) {
                workspaces.set(id, { ...ws, ...patch });
            }
            return ws ? workspaces.get(id) : undefined;
        },
        removeWorkspace: async (id: string) => workspaces.delete(id),
    } as unknown as ProcessStore;
}

describe('Connect RPC: ProjectService and ExtensionService providers', () => {
    let tmpDir: string;
    let store: ProcessStore;
    let server: http.Server;
    let baseUrl: string;
    let deps: ProjectServiceDeps;
    let codexChecks = 0;

    async function addRepo(id: string, name: string, remoteUrl?: string) {
        const rootPath = path.join(tmpDir, 'src', name);
        fs.mkdirSync(rootPath, { recursive: true });
        await store.registerWorkspace({ id, name, rootPath, ...(remoteUrl ? { remoteUrl } : {}) });
    }

    const client = <T extends DescService>(service: T) => createCocClient(service, createCocTransport({ baseUrl }));
    /** The projects watch's first snapshot, in the order it lists them. */
    async function listed(includeArchived = false): Promise<Project[]> {
        const controller = new AbortController();
        const out: Project[] = [];
        try {
            for await (const { event } of watchOne(baseUrl, { case: 'projects', value: { includeArchived } }, controller.signal)) {
                if (event.case === 'project') {out.push(event.value);}
                if (event.case === 'synced') {break;}
            }
        } finally {
            controller.abort();
        }
        return out;
    }

    beforeEach(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-rpc-projects-'));
        store = memoryStore();
        await addRepo('ws-app', 'app', 'https://github.com/o/app');
        await addRepo('ws-docs', 'docs');
        deps = {
            dataDir: tmpDir, store,
            onProjectCreated: vi.fn(), onProjectChanged: vi.fn(),
            watchIntervalMs: 10, heartbeatMs: 300,
            remoteServers: { list: () => [
                { id: 'srv-box', label: 'Build box', status: 'online' },
                { id: 'srv-down', label: '', status: 'failed' },
            ] as unknown as ReturnType<NonNullable<ProjectServiceDeps['remoteServers']>['list']> },
        };
        codexChecks = 0;
        const runtimeConfigService = new RuntimeConfigService({ fileConfig: { codex: { enabled: true }, claude: { enabled: false } } });
        const handleRpc = createRpcHandler(router => {
            const projectRpc = registerProjectService(router, deps);
            router.service(EventService, createEventService({ watchProjects: projectRpc.watchProjects, heartbeatMs: deps.heartbeatMs }));
            const providerExtensions = createProviderExtensions({
                agentProviders: {
                    runtimeConfigService,
                    getCodexAvailability: async () => { codexChecks++; return { available: false, error: 'Codex SDK is not installed.' }; },
                    getClaudeAvailability: async () => ({ available: false }),
                    getOpenCodeAvailability: async () => ({ available: false }),
                    loadConfigFile: () => undefined, writeConfigFile: () => undefined, getConfigFilePath: () => '',
                },
                getDefaultProvider: () => 'copilot',
                checkSdks: async () => ({ copilot: { available: true }, claude: { available: false, error: 'Claude SDK is not installed.' } }),
            });
            router.service(ExtensionService, { listExtensions: req => providerExtensions.list(req) } as Partial<ServiceImpl<typeof ExtensionService>>);
        });
        server = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('lists picked repos with their cached git summary', async () => {
        const reads: Array<[string, boolean]> = [];
        deps.gitInfo = {
            async getOrFetchWithOutcome(id, refresh = false) {
                reads.push([id, refresh]);
                if (id === 'ws-docs') {throw new Error('git failed');}
                return { data: { isGitRepo: true, branch: 'main', dirty: true, ahead: 2, behind: 1, upstream: 'origin/main', remoteUrl: 'https://github.com/o/app' }, outcome: 'hit', gitProcessCount: 0, gitDurationMs: 0 };
            },
        };
        const projects = client(ProjectService);
        expect((await projects.listRepos({})).repos.every(r => r.git === undefined)).toBe(true);
        expect(reads).toEqual([]);
        const { repos } = await projects.listRepos({ ids: ['ws-docs', 'nope', 'ws-app'], git: true, refresh: true, trigger: 'manual-refresh' });
        expect(repos.map(r => r.id)).toEqual(['ws-docs', 'ws-app']);
        expect(repos[0].git).toMatchObject({ error: true, isGitRepo: false });
        expect(repos[1].git).toMatchObject({ isGitRepo: true, branch: 'main', dirty: true, ahead: 2, behind: 1, upstream: 'origin/main', remoteUrl: 'https://github.com/o/app', error: false });
        expect(reads).toEqual([['ws-docs', true], ['ws-app', true]]);
    });

    it('creates a project from known repos, with icon and color', async () => {
        const { project } = await client(ProjectService).createProject({ name: 'My App', repoIds: ['ws-app', 'ws-docs'], icon: 'code', color: 'blue' });
        expect(project).toMatchObject({ name: 'My App', icon: 'code', color: 'blue', pinned: false });
        expect(project!.id).toMatch(/^group-/);
        expect(project!.repos.map(r => [r.id, r.name, r.remoteUrl, r.missing])).toEqual([
            ['ws-app', 'app', 'https://github.com/o/app', false],
            ['ws-docs', 'docs', '', false],
        ]);
        expect(deps.onProjectCreated).toHaveBeenCalledTimes(1);
        expect(deps.onProjectChanged).toHaveBeenCalledWith(project!.id, 'added');
    });

    it('rejects an unknown repo, a bad icon and an empty name without creating anything', async () => {
        const projects = client(ProjectService);
        await expect(projects.createProject({ name: 'X', repoIds: ['nope'] })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(projects.createProject({ name: 'X', repoIds: ['ws-app'], icon: 'Bad Icon' })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(projects.createProject({ name: ' ', repoIds: ['ws-app'] })).rejects.toMatchObject({ code: Code.InvalidArgument });
        expect(await listed()).toEqual([]);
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

    it('saves the user order with ReorderProjects; pins land on top of Pinned; new projects come first', async () => {
        const projects = client(ProjectService);
        deps.onProjectsReordered = vi.fn();
        const make = async (name: string) => (await projects.createProject({ name })).project!.id;
        const a = await make('Alpha');
        const b = await make('Beta');
        const c = await make('Gamma');
        const ids = async () => (await listed()).map(p => p.id);
        // Nothing saved: by name.
        expect(await ids()).toEqual([a, b, c]);

        const res = await projects.reorderProjects({ projectIds: [c, a, b] });
        expect(res.projects.map(p => [p.id, p.sortOrder])).toEqual([[c, 0], [a, 1], [b, 2]]);
        expect(await ids()).toEqual([c, a, b]);
        expect(deps.onProjectsReordered).toHaveBeenCalledTimes(1);
        expect(JSON.parse(fs.readFileSync(path.join(tmpDir, 'project-order.json'), 'utf-8')).order).toEqual([c, a, b]);

        // Moving a subset keeps the others in place; unknown ids are skipped.
        await projects.reorderProjects({ projectIds: [b, 'group-gone', c] });
        expect(await ids()).toEqual([b, a, c]);

        // Pinning puts the project on top of Pinned; reordering doesn't unpin it.
        await projects.updateProject({ project: { id: c, pinned: true }, updateMask: { paths: ['pinned'] } });
        await projects.updateProject({ project: { id: a, pinned: true }, updateMask: { paths: ['pinned'] } });
        expect(await ids()).toEqual([a, c, b]);
        // A list mixing sections swaps their places, but pinned projects still list first.
        await projects.reorderProjects({ projectIds: [b, a] });
        expect((await listed()).map(p => [p.id, p.pinned])).toEqual([[c, true], [a, true], [b, false]]);
        expect((await projects.getProject({ id: c })).project!.sortOrder).toBe(0);
        await projects.reorderProjects({ projectIds: [a, c] });

        // A new project goes first among the unpinned.
        const d = await make('Delta');
        expect(await ids()).toEqual([a, c, d, b]);
        expect((await listed()).map(p => p.sortOrder)).toEqual([0, 1, 2, 3]);

        const err = await projects.reorderProjects({ projectIds: [a, a] }).catch(e => e);
        expect(ConnectError.from(err).code).toBe(Code.InvalidArgument);
    });

    it('serves the settings sheet: repos to add, environments, auto-continue and where chats run', async () => {
        const projects = client(ProjectService);
        await store.registerWorkspace({ id: 'global-workspace-00', name: 'Global', rootPath: tmpDir });
        await store.registerWorkspace({ id: 'my_work', name: 'my_work', rootPath: tmpDir, virtual: true } as Parameters<ProcessStore['registerWorkspace']>[0]);
        const a = (await projects.createProject({ name: 'Alpha', repoIds: ['ws-app'] })).project!;
        expect((await projects.listRepos({})).repos.map(r => [r.id, r.name, r.remoteUrl])).toEqual([
            ['ws-app', 'app', 'https://github.com/o/app'],
            ['ws-docs', 'docs', ''],
        ]);
        expect((await projects.listEnvironments({})).environments.map(e => [e.id, e.name, e.available])).toEqual([
            ['', 'This computer', true],
            ['local', 'Sandbox on this computer', true],
            ['srv-box', 'Build box', true],
            ['srv-down', 'srv-down', false],
        ]);
        expect(a.usageLimitAutoRetry).toBeUndefined();
        expect(a.environmentId).toBe('');

        const { project } = await projects.updateProject({
            project: { id: a.id, usageLimitAutoRetry: false, environmentId: 'srv-box' },
            updateMask: { paths: ['usage_limit_auto_retry', 'environment_id'] },
        });
        expect(project).toMatchObject({ usageLimitAutoRetry: false, environmentId: 'srv-box' });
        expect(readRepoGroup(tmpDir, a.id)).toMatchObject({ usageLimitAutoRetry: false, runOn: { serverId: 'srv-box' } });

        const cleared = await projects.updateProject({ project: { id: a.id }, updateMask: { paths: ['usage_limit_auto_retry', 'environment_id'] } });
        expect(cleared.project?.usageLimitAutoRetry).toBeUndefined();
        expect(cleared.project?.environmentId).toBe('');
        expect(readRepoGroup(tmpDir, a.id)?.runOn).toBeUndefined();
        await expect(projects.updateProject({ project: { id: a.id, environmentId: 'nope' }, updateMask: { paths: ['environment_id'] } }))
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

    it('pauses and resumes through UpdateProject "paused_at" and restarts the project chat', async () => {
        const projects = client(ProjectService);
        const a = (await projects.createProject({ name: 'Busy', repoIds: ['ws-app'] })).project!;
        await expect(projects.updateProject({ project: { id: a.id, pausedAt: { seconds: 1n } }, updateMask: { paths: ['paused_at'] } }))
            .rejects.toMatchObject({ code: Code.Unimplemented });
        const pause = {
            pause: vi.fn(async (id: string) => {
                const { setRepoGroupPaused } = await import('../../src/server/workspaces/repo-group-workspace');
                await setRepoGroupPaused(tmpDir, id, { pausedAt: '2026-12-15T07:00:00.000Z', pausedChats: ['c1'] });
            }),
            resume: vi.fn(async (id: string) => {
                const { setRepoGroupPaused } = await import('../../src/server/workspaces/repo-group-workspace');
                await setRepoGroupPaused(tmpDir, id, null);
            }),
            restartProjectChat: vi.fn(async () => undefined),
            reapply: vi.fn(async () => undefined),
        };
        deps.pause = pause;
        const paused = (await projects.updateProject({ project: { id: a.id, pausedAt: { seconds: 1n } }, updateMask: { paths: ['paused_at'] } })).project!;
        expect(pause.pause).toHaveBeenCalledWith(a.id);
        expect(paused.pausedAt).toBeDefined();
        expect(paused.pausedChatIds).toEqual(['c1']);
        const resumed = (await projects.updateProject({ project: { id: a.id }, updateMask: { paths: ['paused_at'] } })).project!;
        expect(pause.resume).toHaveBeenCalledWith(a.id);
        expect(resumed.pausedAt).toBeUndefined();
        await projects.restartProjectChat({ projectId: a.id });
        expect(pause.restartProjectChat).toHaveBeenCalledWith(a.id);
        await expect(projects.restartProjectChat({ projectId: 'group-none' })).rejects.toMatchObject({ code: Code.NotFound });
    });

    it('answers NotFound for unknown and deleted projects', async () => {
        const projects = client(ProjectService);
        const a = (await projects.createProject({ name: 'Gone', repoIds: ['ws-app'] })).project!;
        await projects.deleteProject({ id: a.id });
        expect(deps.onProjectChanged).toHaveBeenCalledWith(a.id, 'removed');
        await expect(projects.getProject({ id: a.id })).rejects.toMatchObject({ code: Code.NotFound });
        await expect(projects.getProject({ id: 'ws-app' })).rejects.toMatchObject({ code: Code.NotFound });
        await expect(projects.deleteProject({ id: a.id })).rejects.toMatchObject({ code: Code.NotFound });
        await expect(projects.updateProject({ project: { id: 'group-none', name: 'x' }, updateMask: { paths: ['name'] } }))
            .rejects.toMatchObject({ code: Code.NotFound });
    });

    it('a projects subscription streams the list, synced, changes, removals and heartbeats', async () => {
        const projects = client(ProjectService);
        const a = (await projects.createProject({ name: 'Alpha', repoIds: ['ws-app'] })).project!;
        const controller = new AbortController();
        const events: string[] = [];
        const reading = (async () => {
            try {
                for await (const res of watchOne(baseUrl, { case: 'projects', value: {} }, controller.signal)) {
                    // The stream opens with a heartbeat.
                    if (res.event.case === 'heartbeat' && events.length === 0) {continue;}
                    events.push(res.event.case === 'project' ? `project:${res.event.value.name}` : String(res.event.case));
                    if (res.event.case === 'heartbeat' && events.includes('removedProjectId')) {
                        controller.abort();
                    }
                }
            } catch (err) {
                if (!(err instanceof ConnectError && err.code === Code.Canceled)) {
                    throw err;
                }
            }
        })();
        await expect.poll(() => events.includes('synced')).toBe(true);
        await projects.updateProject({ project: { id: a.id, name: 'Alpha 2' }, updateMask: { paths: ['name'] } });
        await expect.poll(() => events.includes('project:Alpha 2')).toBe(true);
        await projects.deleteProject({ id: a.id });
        await reading;
        expect(events).toEqual(['project:Alpha', 'synced', 'project:Alpha 2', 'removedProjectId', 'heartbeat']);
    });

    const listProviders = (flags: { providerModels?: boolean; checkSdk?: boolean } = {}) =>
        client(ExtensionService).listExtensions({ kinds: [ExtensionKind.PROVIDER], ...flags });
    const idOf = (id: string) => id.replace(/^provider:/, '');

    it('answers provider lists with models from the last build instead of re-reading every provider', async () => {
        const first = await listProviders({ providerModels: true });
        const checks = codexChecks;
        const again = await listProviders({ providerModels: true });
        expect(codexChecks).toBe(checks);
        expect(again.extensions.map(p => p.id)).toEqual(first.extensions.map(p => p.id));
    });

    it('lists providers with their models and enabled flag, and the default provider', async () => {
        const { extensions, defaultProvider } = await listProviders({ providerModels: true });
        expect(defaultProvider).toBe('copilot');
        expect(extensions.filter(p => p.enabled).map(p => idOf(p.id))).toEqual(['copilot', 'codex']);
        const copilot = extensions[0].agentProvider!;
        expect(copilot.available).toBe(true);
        expect(copilot.models.length).toBeGreaterThan(0);
        expect(copilot.models.every(m => m.id && m.name)).toBe(true);
        expect(extensions[1].agentProvider).toMatchObject({ available: false, unavailableReason: 'Codex SDK is not installed.', models: [] });
    });

    it('checks every SDK, turned-off providers too, only when asked', async () => {
        const plain = await listProviders();
        expect(plain.extensions.every(p => !p.agentProvider?.sdkAvailable && !p.agentProvider?.sdkError)).toBe(true);
        const { extensions } = await listProviders({ checkSdk: true });
        const byId = Object.fromEntries(extensions.map(p => [idOf(p.id), p]));
        expect(byId.copilot.agentProvider).toMatchObject({ sdkAvailable: true, sdkError: '' });
        expect(byId.claude).toMatchObject({ enabled: false, agentProvider: { sdkAvailable: false, sdkError: 'Claude SDK is not installed.' } });
        expect(byId.codex.agentProvider).toMatchObject({ sdkAvailable: false, sdkError: '' });
    });
});
