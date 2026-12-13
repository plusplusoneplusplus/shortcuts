/**
 * ProjectService context RPCs over a real Connect handler: items, add, update
 * (incl. pinned files), clone, delete, and the pickers' remote listings.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { Code, ConnectError } from '@connectrpc/connect';
import { CheckoutState, ContextKind, ProjectService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerProjectService } from '../../src/server/rpc/project-service';
import { createRepoGroup, readRepoGroup } from '../../src/server/workspaces/repo-group-workspace';
import { getProjectRepoClones, resetProjectRepoClonesForTests } from '../../src/server/workspaces/project-context';
import { resetAccountsServicesForTests } from '../../src/server/accounts/accounts-service';
import { createMockProcessStore, type MockProcessStore } from './helpers/mock-process-store';

const GH = 'https://github.com/acme/app.git';

function response(status: number, body: unknown) {
    return { ok: status < 400, status, headers: { get: () => null }, json: async () => body, text: async () => JSON.stringify(body) };
}

const code = (p: Promise<unknown>) => p.then(() => Code.OK, (err: ConnectError) => err.code);

describe('Connect RPC: project context', () => {
    let tmp: string;
    let dataDir: string;
    let store: MockProcessStore;
    let server: http.Server;
    let projectId: string;
    let changed: string[];
    let fetchMock: ReturnType<typeof vi.fn>;
    let api: ReturnType<typeof createCocClient<typeof ProjectService>>;

    beforeEach(async () => {
        resetProjectRepoClonesForTests();
        resetAccountsServicesForTests();
        tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-project-context-')));
        dataDir = path.join(tmp, 'data');
        store = createMockProcessStore();
        projectId = (await createRepoGroup(dataDir, store, { name: 'Shop', members: [] })).id;
        getProjectRepoClones(dataDir, store, {
            clone: async args => {
                const dir = args[args.length - 1];
                fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
                fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
                fs.writeFileSync(path.join(dir, 'docs', 'plan.md'), '# Plan');
            },
            authHeader: async () => undefined,
        });
        changed = [];
        fetchMock = vi.fn();
        const handleRpc = createRpcHandler(router => registerProjectService(router, {
            dataDir, store,
            onProjectChanged: id => changed.push(id),
            listingDeps: { fetch: fetchMock as never, adoToken: async () => 'ado-token' },
        }));
        server = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        api = createCocClient(ProjectService, createCocTransport({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }));
    });

    afterEach(async () => {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        resetProjectRepoClonesForTests();
        resetAccountsServicesForTests();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('adds, updates, clones, pins and deletes a repo', async () => {
        expect((await api.listContextItems({ projectId })).items).toEqual([]);

        const [added] = (await api.createContextItems({ projectId, repos: [{ url: GH, readOnly: true, note: 'Shop app' }] })).items;
        expect(added).toMatchObject({ kind: ContextKind.GITHUB, name: 'acme/app', url: GH, readOnly: true, note: 'Shop app', checkout: CheckoutState.NONE });
        expect(changed).toEqual([projectId]);

        const updated = (await api.updateContextItem({
            projectId, itemId: added.id, item: { branch: 'release', readOnly: false, note: '' }, updateMask: { paths: ['branch', 'read_only', 'note'] },
        })).items[0];
        expect(updated).toMatchObject({ branch: 'release', readOnly: false, note: '' });

        const cloning = await api.cloneContextItem({ projectId, itemId: added.id });
        expect(cloning.items).toHaveLength(1);
        await vi.waitFor(async () => {
            const [item] = (await api.listContextItems({ projectId })).items;
            expect(item.checkout).toBe(CheckoutState.MANAGED);
        });
        const [cloned] = (await api.listContextItems({ projectId })).items;

        const pinned = (await api.updateContextItem({
            projectId, itemId: cloned.id, item: { pinnedFiles: ['docs/plan.md'] }, updateMask: { paths: ['pinned_files'] },
        })).items[0];
        expect(pinned.pinnedFiles).toEqual(['docs/plan.md']);
        expect(await code(api.updateContextItem({
            projectId, itemId: cloned.id, item: { pinnedFiles: ['docs/plan.md', 'docs/missing.md'] }, updateMask: { paths: ['pinned_files'] },
        }))).toBe(Code.InvalidArgument);
        expect((await api.updateContextItem({
            projectId, itemId: cloned.id, item: { pinnedFiles: [] }, updateMask: { paths: ['pinned_files'] },
        })).items[0].pinnedFiles).toEqual([]);
        expect(readRepoGroup(dataDir, projectId)?.repoPins).toBeUndefined();

        expect((await api.deleteContextItem({ projectId, itemId: cloned.id })).items).toEqual([]);
    });

    it('maps errors to codes', async () => {
        expect(await code(api.listContextItems({ projectId: 'group-nope' }))).toBe(Code.NotFound);
        expect(await code(api.deleteContextItem({ projectId, itemId: 'nope' }))).toBe(Code.NotFound);
        expect(await code(api.createContextItems({ projectId, repos: [] }))).toBe(Code.InvalidArgument);
        expect(await code(api.createContextItems({ projectId, repos: [{ url: 'https://me:secret@github.com/acme/app' }] }))).toBe(Code.InvalidArgument);
        expect(await code(api.updateContextItem({ projectId, itemId: 'x', item: {}, updateMask: { paths: ['name'] } }))).toBe(Code.InvalidArgument);
        expect(await code(api.updateContextItem({ projectId, itemId: 'x', item: {}, updateMask: { paths: [] } }))).toBe(Code.InvalidArgument);
        expect(await code(api.listRemoteRepos({ source: { case: 'github', value: {} } }))).toBe(Code.FailedPrecondition);
        expect(await code(api.listRemoteRepos({}))).toBe(Code.InvalidArgument);
    });

    it('lists Azure DevOps organizations, projects and repos', async () => {
        fetchMock.mockImplementation(async (u: string) => {
            if (u.includes('/profile/profiles/me')) return response(200, { id: 'member-1' });
            if (u.includes('/_apis/accounts?memberId=member-1')) return response(200, { value: [{ accountName: 'contoso' }] });
            if (u.startsWith('https://dev.azure.com/contoso/_apis/projects')) return response(200, { value: [{ name: 'Platform' }] });
            if (u.startsWith('https://dev.azure.com/contoso/Platform/_apis/git/repositories')) {
                return response(200, { value: [{ name: 'billing', remoteUrl: 'https://contoso@dev.azure.com/contoso/Platform/_git/billing', defaultBranch: 'refs/heads/develop' }] });
            }
            return response(404, {});
        });
        expect((await api.listRemoteRepos({ source: { case: 'adoOrgs', value: {} } })).entries.map(e => e.name)).toEqual(['contoso']);
        expect((await api.listRemoteRepos({ source: { case: 'adoProjects', value: { org: 'contoso' } } })).entries.map(e => e.name)).toEqual(['Platform']);
        const [repo] = (await api.listRemoteRepos({ source: { case: 'ado', value: { org: 'contoso', project: 'Platform' } } })).entries;
        expect(repo).toMatchObject({ kind: ContextKind.ADO, name: 'billing', url: 'https://dev.azure.com/contoso/Platform/_git/billing', defaultBranch: 'develop' });
        expect(await code(api.listRemoteRepos({ source: { case: 'ado', value: { org: 'contoso' } } }))).toBe(Code.InvalidArgument);
    });
});
