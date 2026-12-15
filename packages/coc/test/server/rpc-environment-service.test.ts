import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import type { DescService } from '@bufbuild/protobuf';
import { EnvironmentService, ProjectService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerEnvironmentService } from '../../src/server/rpc/environment-service';
import { registerProjectService } from '../../src/server/rpc/project-service';
import { EnvironmentStore } from '../../src/server/environments/environment-store';
import { readRepoGroup } from '../../src/server/workspaces/repo-group-workspace';

function memoryStore(): ProcessStore {
    const workspaces = new Map<string, WorkspaceInfo>();
    return {
        getWorkspaces: async () => [...workspaces.values()],
        registerWorkspace: async (ws: WorkspaceInfo) => { workspaces.set(ws.id, ws); },
        updateWorkspace: async (id: string, patch: Partial<WorkspaceInfo>) => {
            const ws = workspaces.get(id);
            if (ws) workspaces.set(id, { ...ws, ...patch });
            return workspaces.get(id);
        },
        removeWorkspace: async (id: string) => workspaces.delete(id),
    } as unknown as ProcessStore;
}

describe('Connect RPC: EnvironmentService', () => {
    let tmpDir: string;
    let store: ProcessStore;
    let server: http.Server;
    let baseUrl: string;
    const onProjectChanged = vi.fn();

    const client = <T extends DescService>(service: T) => createCocClient(service, createCocTransport({ baseUrl }));

    beforeEach(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-rpc-env-'));
        store = memoryStore();
        const root = path.join(tmpDir, 'src', 'app');
        fs.mkdirSync(root, { recursive: true });
        await store.registerWorkspace({ id: 'ws-app', name: 'app', rootPath: root, remoteUrl: 'https://github.com/o/app' });
        const handleRpc = createRpcHandler(router => {
            registerProjectService(router, { dataDir: tmpDir, store, onProjectChanged });
            registerEnvironmentService(router, { dataDir: tmpDir, store, onProjectChanged });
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

    it('creates, updates and lists environments without ever returning secret values', async () => {
        const environments = client(EnvironmentService);
        const { environment } = await environments.createSavedEnvironment({
            environment: { name: 'Web', repos: [{ repoUrl: 'https://github.com/o/app.git', command: 'npm ci' }], variables: { STAGE: 'dev' } },
            secrets: { TOKEN: 'secret-value' },
        });
        expect(environment).toMatchObject({ name: 'Web', secretNames: ['TOKEN'], variables: { STAGE: 'dev' } });
        expect(environment!.repos).toEqual([expect.objectContaining({ repoUrl: 'github.com/o/app', command: 'npm ci' })]);
        expect(JSON.stringify(environment, (_k, v) => typeof v === 'bigint' ? String(v) : v)).not.toContain('secret-value');

        const { environment: updated } = await environments.updateSavedEnvironment({
            environment: { id: environment!.id, name: 'Web app', variables: { MODE: 'ci' } },
            updateMask: { paths: ['name', 'variables'] },
            setSecrets: { KEY: 'k' },
            removeSecrets: ['TOKEN'],
        });
        expect(updated).toMatchObject({ name: 'Web app', variables: { MODE: 'ci' }, secretNames: ['KEY'] });
        expect(updated!.repos).toHaveLength(1);
        expect(await new EnvironmentStore(tmpDir).processEnv(environment!.id)).toEqual({ MODE: 'ci', KEY: 'k' });

        const listed = await environments.listSavedEnvironments({});
        expect(listed.environments.map(e => e.name)).toEqual(['Web app']);
    });

    it('rejects bad input and unknown ids with Connect codes', async () => {
        const environments = client(EnvironmentService);
        await expect(environments.createSavedEnvironment({ environment: { name: '' } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(environments.deleteSavedEnvironment({ id: 'env_000000' })).rejects.toMatchObject({ code: Code.NotFound });
        const { environment } = await environments.createSavedEnvironment({ environment: { name: 'E' } });
        await expect(environments.updateSavedEnvironment({ environment: { id: environment!.id }, updateMask: { paths: ['secret_names'] } }))
            .rejects.toBeInstanceOf(ConnectError);
    });

    it('attaches an environment to a project and detaches it when the environment is deleted', async () => {
        const environments = client(EnvironmentService);
        const projects = client(ProjectService);
        const { environment } = await environments.createSavedEnvironment({ environment: { name: 'Shared' } });
        const { project } = await projects.createProject({ name: 'Shop', repoIds: ['ws-app'] });

        await expect(projects.updateProject({ project: { id: project!.id, savedEnvironmentId: 'env_ffffff' }, updateMask: { paths: ['saved_environment_id'] } }))
            .rejects.toMatchObject({ code: Code.InvalidArgument });
        const { project: attached } = await projects.updateProject({ project: { id: project!.id, savedEnvironmentId: environment!.id }, updateMask: { paths: ['saved_environment_id'] } });
        expect(attached!.savedEnvironmentId).toBe(environment!.id);
        expect((await environments.listSavedEnvironments({})).environments.find(e => e.id === environment!.id)?.projectIds).toEqual([project!.id]);

        onProjectChanged.mockClear();
        await environments.deleteSavedEnvironment({ id: environment!.id });
        expect(readRepoGroup(tmpDir, project!.id)?.environmentId).toBeUndefined();
        expect(onProjectChanged).toHaveBeenCalledWith(project!.id, 'updated');
        await expect(environments.deleteSavedEnvironment({ id: environment!.id })).rejects.toMatchObject({ code: Code.NotFound });
    });
});
