/**
 * Project context REST routes and the pickers' repo listings (GitHub and
 * Azure DevOps REST answered by a fake fetch).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createRouter } from '../../src/server/shared/router';
import type { Route } from '../../src/server/types';
import { createRepoGroup } from '../../src/server/workspaces/repo-group-workspace';
import { registerProjectContextRoutes } from '../../src/server/workspaces/project-context-handler';
import { getProjectRepoClones, parseContextRepoUrl, resetProjectRepoClonesForTests } from '../../src/server/workspaces/project-context';
import { getAccountsService, resetAccountsServicesForTests } from '../../src/server/accounts/accounts-service';
import { createMockProcessStore, type MockProcessStore } from './helpers/mock-process-store';

const GH = 'https://github.com/acme/app.git';

function response(status: number, body: unknown) {
    return { ok: status < 400, status, headers: { get: () => null }, json: async () => body, text: async () => JSON.stringify(body) };
}

describe('project context routes', () => {
    let tmp: string;
    let dataDir: string;
    let store: MockProcessStore;
    let server: http.Server;
    let url: string;
    let groupId: string;
    let changed: string[];
    let fetchMock: ReturnType<typeof vi.fn>;

    async function call(urlPath: string, method = 'GET', body?: unknown) {
        const res = await fetch(new URL(urlPath, url), {
            method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await res.text();
        return { status: res.status, body: text ? JSON.parse(text) : undefined };
    }

    beforeEach(async () => {
        resetProjectRepoClonesForTests();
        resetAccountsServicesForTests();
        tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'project-context-routes-')));
        dataDir = path.join(tmp, 'data');
        store = createMockProcessStore();
        groupId = (await createRepoGroup(dataDir, store, { name: 'Shop', members: [] })).id;
        getProjectRepoClones(dataDir, store, {
            clone: async args => { fs.mkdirSync(path.join(args[args.length - 1], '.git'), { recursive: true }); },
            authHeader: async () => undefined,
        });
        changed = [];
        fetchMock = vi.fn();
        const routes: Route[] = [];
        registerProjectContextRoutes(routes, store, dataDir, id => changed.push(id), {
            fetch: fetchMock as never,
            adoToken: async () => 'ado-token',
        });
        const router = createRouter({ routes, spaHtml: '' });
        server = http.createServer(router);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
        url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    });

    afterEach(async () => {
        await new Promise<void>(resolve => server.close(() => resolve()));
        resetProjectRepoClonesForTests();
        resetAccountsServicesForTests();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('adds, changes, clones and removes a repo', async () => {
        const added = await call(`/api/repo-groups/${groupId}/context`, 'POST', { repos: [{ url: GH, readOnly: true }] });
        expect(added.status).toBe(200);
        const id = `repo:${parseContextRepoUrl(GH).key}`;
        expect(added.body.items).toEqual([expect.objectContaining({ id, kind: 'github', readOnly: true, checkout: 'none' })]);
        expect(changed).toEqual([groupId]);

        const patched = await call(`/api/repo-groups/${groupId}/context/${encodeURIComponent(id)}`, 'PATCH', { branch: 'release' });
        expect(patched.body.items[0]).toMatchObject({ branch: 'release' });

        const pinned = await call(`/api/repo-groups/${groupId}/context/${encodeURIComponent(id)}/pin`, 'POST', { path: 'docs/plan.md', pinned: true });
        expect(pinned.body.items[0]).toMatchObject({ pinnedFiles: ['docs/plan.md'] });
        expect((await call(`/api/repo-groups/${groupId}/context/${encodeURIComponent(id)}/pin`, 'POST', { path: 'x.md' })).status).toBe(400);
        expect((await call(`/api/repo-groups/${groupId}/context/nope/pin`, 'POST', { path: 'x.md', pinned: true })).status).toBe(404);

        const cloned = await call(`/api/repo-groups/${groupId}/context/${encodeURIComponent(id)}/clone`, 'POST', {});
        expect(cloned.status).toBe(202);
        await vi.waitFor(async () => {
            const items = (await call(`/api/repo-groups/${groupId}/context`)).body.items;
            expect(items[0]).toMatchObject({ checkout: 'managed', kind: 'github' });
        });

        const memberId = (await call(`/api/repo-groups/${groupId}/context`)).body.items[0].id;
        const removed = await call(`/api/repo-groups/${groupId}/context/${encodeURIComponent(memberId)}`, 'DELETE');
        expect(removed.body.items).toEqual([]);
    });

    it('rejects bad input and unknown projects or items', async () => {
        expect((await call(`/api/repo-groups/${groupId}/context`, 'POST', { repos: [] })).status).toBe(400);
        expect((await call(`/api/repo-groups/${groupId}/context`, 'POST', { repos: [{ url: '/local/path' }] })).status).toBe(400);
        expect((await call(`/api/repo-groups/${groupId}/context`, 'POST', { repos: [{ url: GH, branch: '-x' }] })).status).toBe(400);
        expect((await call('/api/repo-groups/group-nope/context')).status).toBe(404);
        expect((await call(`/api/repo-groups/${groupId}/context/nope`, 'DELETE')).status).toBe(404);
        expect((await call(`/api/repo-groups/${groupId}/context/nope`, 'PATCH', { readOnly: 'yes' })).status).toBe(400);
    });

    it('lists GitHub repos for a connected account, filtered, with an exact owner/repo lookup', async () => {
        await getAccountsService(dataDir).store.update((file, secrets) => {
            file.accounts.push({ id: 'github:github.com:octo', provider: 'github', host: 'github.com', login: 'octo', source: 'device', addedAt: '2026-01-01T00:00:00Z' } as never);
            file.defaults['github.com'] = 'octo';
            secrets['github:github.com:octo'] = 'gh-token';
        });
        fetchMock.mockImplementation(async (u: string) => {
            if (u.startsWith('https://api.github.com/user/repos')) {
                return response(200, [
                    { full_name: 'octo/app', clone_url: 'https://github.com/octo/app.git', html_url: 'https://github.com/octo/app', default_branch: 'main', private: true, pushed_at: '2026-12-01T00:00:00Z' },
                    { full_name: 'octo/site', clone_url: 'https://github.com/octo/site.git' },
                ]);
            }
            if (u === 'https://api.github.com/repos/other/lib') {
                return response(200, { full_name: 'other/lib', clone_url: 'https://github.com/other/lib.git' });
            }
            return response(404, { message: 'Not Found' });
        });
        const all = await call('/api/context-repos/github');
        expect(all.body.repos.map((r: { name: string }) => r.name)).toEqual(['octo/app', 'octo/site']);
        expect(all.body.repos[0]).toMatchObject({ url: 'https://github.com/octo/app.git', defaultBranch: 'main', private: true });
        expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer gh-token');
        expect((await call('/api/context-repos/github?q=site')).body.repos.map((r: { name: string }) => r.name)).toEqual(['octo/site']);
        expect((await call('/api/context-repos/github?q=other/lib')).body.repos.map((r: { name: string }) => r.name)).toEqual(['other/lib']);
        expect((await call('/api/context-repos/github?q=other/missing')).body.repos).toEqual([]);
    });

    it('says when no GitHub account is connected', async () => {
        const res = await call('/api/context-repos/github');
        expect(res.status).toBe(409);
        expect(res.body.error).toMatch(/Connect a github.com account/);
    });

    it('lists Azure DevOps organizations, projects and repos with the Azure CLI token', async () => {
        fetchMock.mockImplementation(async (u: string) => {
            if (u.includes('/profile/profiles/me')) return response(200, { id: 'member-1' });
            if (u.includes('/_apis/accounts?memberId=member-1')) return response(200, { value: [{ accountName: 'zeta' }, { accountName: 'contoso' }] });
            if (u.startsWith('https://dev.azure.com/contoso/_apis/projects')) return response(200, { value: [{ name: 'Platform' }] });
            if (u.startsWith('https://dev.azure.com/contoso/Platform/_apis/git/repositories')) {
                return response(200, { value: [
                    { name: 'billing-api', remoteUrl: 'https://contoso@dev.azure.com/contoso/Platform/_git/billing-api', webUrl: 'https://dev.azure.com/contoso/Platform/_git/billing-api', defaultBranch: 'refs/heads/develop' },
                    { name: 'old', remoteUrl: 'https://contoso@dev.azure.com/contoso/Platform/_git/old', isDisabled: true },
                ] });
            }
            return response(404, {});
        });
        expect((await call('/api/context-repos/ado/orgs')).body.organizations).toEqual(['contoso', 'zeta']);
        expect((await call('/api/context-repos/ado/projects?org=contoso')).body.projects).toEqual(['Platform']);
        const repos = (await call('/api/context-repos/ado/repos?org=contoso&project=Platform')).body.repos;
        expect(repos).toEqual([{
            name: 'billing-api', url: 'https://dev.azure.com/contoso/Platform/_git/billing-api',
            webUrl: 'https://dev.azure.com/contoso/Platform/_git/billing-api', defaultBranch: 'develop',
        }]);
        expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer ado-token');
        expect((await call('/api/context-repos/ado/repos?org=contoso')).status).toBe(400);
    });
});
