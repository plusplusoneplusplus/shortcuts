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
import { getProjectRepoClones, resetProjectRepoClonesForTests } from '../../src/server/workspaces/project-repo-clones';
import { clearAdoRepoCache } from '../../src/server/workspaces/remote-repo-listing';
import { getAccountsService, resetAccountsServicesForTests } from '../../src/server/accounts/accounts-service';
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
    let limitDir: string | undefined;

    beforeEach(async () => {
        clearAdoRepoCache();
        resetProjectRepoClonesForTests();
        resetAccountsServicesForTests();
        tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-project-context-')));
        limitDir = process.env.COC_GITHUB_RATE_LIMIT_DIR;
        process.env.COC_GITHUB_RATE_LIMIT_DIR = path.join(tmp, 'github-limits');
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
        if (limitDir === undefined) delete process.env.COC_GITHUB_RATE_LIMIT_DIR;
        else process.env.COC_GITHUB_RATE_LIMIT_DIR = limitDir;
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('adds, updates, clones, pins and deletes a repo', async () => {
        expect((await api.listContextItems({ projectId })).items).toEqual([]);

        const [added] = (await api.createContextItems({ projectId, repos: [{ url: GH, readOnly: true, note: 'Shop app' }] })).items;
        expect(added).toMatchObject({ kind: ContextKind.GITHUB, name: 'acme/app', url: GH, readOnly: true, note: 'Shop app', checkout: CheckoutState.NONE });
        expect(changed).toEqual([projectId]);

        const updated = (await api.updateContextItem({
            projectId, item: { id: added.id, branch: 'release', readOnly: false, note: '' }, updateMask: { paths: ['branch', 'read_only', 'note'] },
        })).items[0];
        expect(updated).toMatchObject({ branch: 'release', readOnly: false, note: '' });

        expect(await code(api.updateContextItem({ projectId, item: { id: added.id, checkout: CheckoutState.MANAGED }, updateMask: { paths: ['checkout'] } }))).toBe(Code.InvalidArgument);
        const cloning = await api.updateContextItem({ projectId, item: { id: added.id, checkout: CheckoutState.CLONING }, updateMask: { paths: ['checkout'] } });
        expect(cloning.items).toHaveLength(1);
        await vi.waitFor(async () => {
            const [item] = (await api.listContextItems({ projectId })).items;
            expect(item.checkout).toBe(CheckoutState.MANAGED);
        });
        const [cloned] = (await api.listContextItems({ projectId })).items;

        const pinned = (await api.updateContextItem({
            projectId, item: { id: cloned.id, pinnedFiles: ['docs/plan.md'] }, updateMask: { paths: ['pinned_files'] },
        })).items[0];
        expect(pinned.pinnedFiles).toEqual(['docs/plan.md']);
        expect(await code(api.updateContextItem({
            projectId, item: { id: cloned.id, pinnedFiles: ['docs/plan.md', 'docs/missing.md'] }, updateMask: { paths: ['pinned_files'] },
        }))).toBe(Code.InvalidArgument);
        expect((await api.updateContextItem({
            projectId, item: { id: cloned.id, pinnedFiles: [] }, updateMask: { paths: ['pinned_files'] },
        })).items[0].pinnedFiles).toEqual([]);
        expect(readRepoGroup(dataDir, projectId)?.repoPins).toBeUndefined();

        expect((await api.deleteContextItem({ projectId, itemId: cloned.id })).items).toEqual([]);
    });

    it('maps errors to codes', async () => {
        expect(await code(api.listContextItems({ projectId: 'group-nope' }))).toBe(Code.NotFound);
        expect(await code(api.deleteContextItem({ projectId, itemId: 'nope' }))).toBe(Code.NotFound);
        expect(await code(api.createContextItems({ projectId, repos: [] }))).toBe(Code.InvalidArgument);
        expect(await code(api.createContextItems({ projectId, repos: [{ url: 'https://me:secret@github.com/acme/app' }] }))).toBe(Code.InvalidArgument);
        expect(await code(api.updateContextItem({ projectId, item: { id: 'x' }, updateMask: { paths: ['name'] } }))).toBe(Code.InvalidArgument);
        expect(await code(api.updateContextItem({ projectId, item: { id: 'x' }, updateMask: { paths: [] } }))).toBe(Code.InvalidArgument);
        expect(await code(api.listRemoteRepos({ source: { case: 'github', value: {} } }))).toBe(Code.FailedPrecondition);
        expect(await code(api.listRemoteRepos({}))).toBe(Code.InvalidArgument);
    });

    it('lists GitHub repos for a connected account, with an exact owner/repo lookup', async () => {
        const { store } = getAccountsService(dataDir);
        await store.tokens.save('github:github.com:octo', 'github.com', 'gh-token');
        await store.change('save', { account: { id: 'github:github.com:octo', provider: 'github', host: 'github.com', login: 'octo', source: 'device', addedAt: '2026-01-01T00:00:00Z' } });
        fetchMock.mockImplementation(async (u: string) => {
            if (u.startsWith('https://api.github.com/user/repos')) {
                return response(200, [
                    { full_name: 'octo/app', clone_url: 'https://github.com/octo/app.git', html_url: 'https://github.com/octo/app', default_branch: 'main', private: true },
                    { full_name: 'octo/site', clone_url: 'https://github.com/octo/site.git' },
                ]);
            }
            if (u === 'https://api.github.com/repos/other/lib') return response(200, { full_name: 'other/lib', clone_url: 'https://github.com/other/lib.git' });
            return response(404, { message: 'Not Found' });
        });
        const github = (query: string) => api.listRemoteRepos({ source: { case: 'github', value: { query } } });
        const all = (await github('')).entries;
        expect(all.map(e => e.name)).toEqual(['octo/app', 'octo/site']);
        expect(all[0]).toMatchObject({ kind: ContextKind.GITHUB, url: 'https://github.com/octo/app.git', webUrl: 'https://github.com/octo/app', defaultBranch: 'main', private: true });
        expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer gh-token');
        expect((await github('site')).entries.map(e => e.name)).toEqual(['octo/site']);
        expect((await github('other/lib')).entries.map(e => e.name)).toEqual(['other/lib']);
    });

    it.each([
        [403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1893456000' }, '2030-01-01 00:00 UTC'],
        [429, { 'retry-after': '120' }, 'UTC'],
    ])('reports and pauses after a GitHub %i limit response', async (status, headers, expectedTime) => {
        const { store } = getAccountsService(dataDir);
        await store.tokens.save('github:github.com:octo', 'github.com', 'gh-token');
        await store.change('save', { account: { id: 'github:github.com:octo', provider: 'github', host: 'github.com', login: 'octo', source: 'device', addedAt: '2026-01-01T00:00:00Z' } });
        fetchMock.mockResolvedValue({
            ...response(status, { message: 'API rate limit exceeded for user ID 12345' }),
            headers: new Headers(headers),
        });
        const getError = () => api.listRemoteRepos({ source: { case: 'github', value: {} } })
            .then(() => { throw new Error('Expected a rate-limit error'); }, (error: ConnectError) => error);
        const error = await getError();
        expect(error.code).toBe(Code.ResourceExhausted);
        expect(error.rawMessage).toContain(expectedTime);
        expect(error.rawMessage).not.toContain('12345');
        expect(await getError()).toMatchObject({ code: Code.ResourceExhausted, rawMessage: error.rawMessage });
        expect(fetchMock).toHaveBeenCalledOnce();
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

    it('pages and searches Azure DevOps repos from one cached listing', async () => {
        const names = Array.from({ length: 250 }, (_, i) => `svc-${String(i).padStart(3, '0')}`).concat(['web', 'web-api', 'old-web']);
        fetchMock.mockImplementation(async (u: string) => {
            if (u.startsWith('https://dev.azure.com/contoso/Platform/_apis/git/repositories')) {
                return response(200, { value: names.map(name => ({ name, remoteUrl: `https://dev.azure.com/contoso/Platform/_git/${name}` })) });
            }
            return response(404, {});
        });
        const ado = (value: { query?: string; pageSize?: number; pageToken?: string }) =>
            api.listRemoteRepos({ source: { case: 'ado', value: { org: 'contoso', project: 'Platform', ...value } } });

        const first = await ado({ pageSize: 100 });
        expect(first.entries).toHaveLength(100);
        expect(first.totalCount).toBe(253);
        expect(first.nextPageToken).toBe('100');
        const last = await ado({ pageSize: 100, pageToken: '200' });
        expect(last.entries).toHaveLength(53);
        expect(last.nextPageToken).toBe('');

        // Exact, then prefix, then substring matches.
        const web = await ado({ query: 'WEB', pageSize: 10 });
        expect(web.entries.map(e => e.name)).toEqual(['web', 'web-api', 'old-web']);
        expect(web.totalCount).toBe(3);

        // Every call above reused one listing.
        expect(fetchMock.mock.calls.filter(([u]) => String(u).includes('/_apis/git/repositories'))).toHaveLength(1);
        expect(await code(ado({ pageToken: 'nope' }))).toBe(Code.InvalidArgument);
    });

    it('never lists with another Azure DevOps account than the named one', async () => {
        const { store } = getAccountsService(dataDir);
        await store.change('save', { account: { id: 'ado:dev.azure.com:ann@contoso.test', provider: 'ado', host: 'dev.azure.com', login: 'ann@contoso.test', source: 'azure-cli', addedAt: '2026-01-01T00:00:00Z' } });
        expect(await code(api.listRemoteRepos({ login: 'ann@contoso.test', source: { case: 'adoOrgs', value: {} } }))).toBe(Code.FailedPrecondition);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('answers a slow Azure DevOps listing with DeadlineExceeded, not cached', async () => {
        fetchMock.mockImplementation(async () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); });
        const ado = () => api.listRemoteRepos({ source: { case: 'ado', value: { org: 'contoso', project: 'Platform' } } });
        expect(await code(ado())).toBe(Code.DeadlineExceeded);
        expect(await code(ado())).toBe(Code.DeadlineExceeded);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });
});
