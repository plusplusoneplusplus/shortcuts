/**
 * ProjectService.ReportActiveRepo: which repos dashboard clients have open
 * (the old POST /api/workspaces/active).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as http from 'http';
import * as os from 'os';
import { Code, ConnectError } from '@connectrpc/connect';
import { ProjectService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { projectRpcListener } from './helpers/project-rpc-server';
import { createMockProcessStore } from './helpers/mock-process-store';
import { ActiveWorkspaceTracker } from '../../src/server/dashboard/active-workspace-tracker';
import type { ProjectServiceDeps } from '../../src/server/rpc/project-service';

async function serve(deps: ProjectServiceDeps): Promise<{ server: http.Server; client: ReturnType<typeof createCocClient<typeof ProjectService>> }> {
    const server = http.createServer(projectRpcListener(deps));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    return { server, client: createCocClient(ProjectService, createCocTransport({ baseUrl })) };
}

async function codeOf(p: Promise<unknown>): Promise<Code | undefined> {
    try { await p; return undefined; } catch (e) { return ConnectError.from(e).code; }
}

describe('ProjectService.ReportActiveRepo', () => {
    let server: http.Server;
    let client: Awaited<ReturnType<typeof serve>>['client'];
    let tracker: ActiveWorkspaceTracker;

    beforeEach(async () => {
        tracker = new ActiveWorkspaceTracker();
        const store = createMockProcessStore({
            initialWorkspaces: [
                { id: 'ws-one', name: 'One', rootPath: '/repo/one' },
                { id: 'ws-two', name: 'Two', rootPath: '/repo/two' },
            ],
        });
        ({ server, client } = await serve({ dataDir: os.tmpdir(), store, activeRepos: tracker }));
    });

    afterEach(async () => {
        await new Promise<void>(resolve => server.close(() => resolve()));
    });

    it('tracks the latest active repo per dashboard client', async () => {
        await client.reportActiveRepo({ clientId: 'tab-a', repoId: 'ws-one' });
        expect((await client.reportActiveRepo({ clientId: 'tab-a', repoId: 'ws-two' })).activeRepoIds).toEqual(['ws-two']);
        expect((await client.reportActiveRepo({ clientId: 'tab-b', repoId: 'ws-one' })).activeRepoIds).toEqual(['ws-one', 'ws-two']);
        expect(tracker.getSnapshot().clients.map(c => c.clientId)).toEqual(['tab-a', 'tab-b']);
    });

    it('clears one client without clearing the others', async () => {
        await client.reportActiveRepo({ clientId: 'tab-a', repoId: 'ws-one' });
        await client.reportActiveRepo({ clientId: 'tab-b', repoId: 'ws-two' });
        expect((await client.reportActiveRepo({ clientId: 'tab-a', repoId: '' })).activeRepoIds).toEqual(['ws-two']);
    });

    it('rejects an unknown repo and keeps the earlier state', async () => {
        await client.reportActiveRepo({ clientId: 'tab-a', repoId: 'ws-one' });
        expect(await codeOf(client.reportActiveRepo({ clientId: 'tab-a', repoId: 'missing' }))).toBe(Code.NotFound);
        expect(tracker.getSnapshot().activeWorkspaceIds).toEqual(['ws-one']);
    });

    it('requires a client id', async () => {
        expect(await codeOf(client.reportActiveRepo({ clientId: ' ', repoId: 'ws-one' }))).toBe(Code.InvalidArgument);
    });

    it('answers unimplemented when the server tracks no active repos', async () => {
        await new Promise<void>(resolve => server.close(() => resolve()));
        ({ server, client } = await serve({ dataDir: os.tmpdir(), store: createMockProcessStore() }));
        expect(await codeOf(client.reportActiveRepo({ clientId: 'tab-a', repoId: '' }))).toBe(Code.Unimplemented);
    });
});
