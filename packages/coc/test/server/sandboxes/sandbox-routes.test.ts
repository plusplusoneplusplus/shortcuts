/**
 * Repo sandbox host: routes + service against real Git.
 *
 * The "remote" repos are local bare repos; an injected git runner rewrites the
 * test URLs (https://git.example.test/...) to their paths at clone time, so the
 * URL check still sees network URLs while no network is used.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { createRouter } from '../../../src/server/shared/router';
import { registerSandboxRoutes } from '../../../src/server/sandboxes/sandbox-routes';
import { SandboxService, type SandboxGitRunner } from '../../../src/server/sandboxes/sandbox-service';
import type { Route } from '../../../src/server/types';
import { EnvironmentStore } from '../../../src/server/environments/environment-store';
import { createMockProcessStore, type MockProcessStore } from '../helpers/mock-process-store';

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf-8' }).replace(/\r?\n$/, '');
}

function makeRemote(root: string, name: string, branch = 'main'): string {
    const work = path.join(root, `${name}-work`);
    fs.mkdirSync(work, { recursive: true });
    git(work, 'init', '-q', '-b', branch);
    git(work, 'config', 'user.email', 'test@test.com');
    git(work, 'config', 'user.name', 'Test');
    git(work, 'config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(work, 'README.md'), `${name}\n`);
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '-m', 'init');
    git(work, 'tag', 'v1');
    fs.writeFileSync(path.join(work, 'CHANGES.md'), 'second\n');
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '-m', 'second');
    const bare = path.join(root, `${name}.git`);
    execFileSync('git', ['clone', '-q', '--bare', work, bare]);
    return bare;
}

async function request(baseUrl: string, urlPath: string, method = 'GET', body?: unknown) {
    const res = await fetch(new URL(urlPath, baseUrl), {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: () => JSON.parse(text) };
}

describe('repo sandbox host', () => {
    let tmp: string;
    let dataDir: string;
    let remotes: Record<string, string>;
    let store: MockProcessStore;
    let service: SandboxService;
    let enabled: boolean;
    let max: number;
    let server: http.Server;
    let baseUrl: string;
    let gitCalls: string[][];
    let location: string | undefined;

    const URL_APP = 'https://git.example.test/acme/app.git';
    const URL_LIB = 'git@git.example.test:acme/lib.git';

    beforeEach(async () => {
        tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-host-')));
        dataDir = path.join(tmp, 'data');
        remotes = { [URL_APP]: makeRemote(tmp, 'app'), [URL_LIB]: makeRemote(tmp, 'lib', 'trunk') };
        store = createMockProcessStore();
        enabled = true;
        max = 10;
        gitCalls = [];
        location = undefined;
        const runner: SandboxGitRunner = async (args, cwd) => {
            gitCalls.push(args);
            const mapped = args.map(arg => remotes[arg] ?? arg);
            return execFileSync('git', ['-C', cwd, ...mapped], { encoding: 'utf-8' });
        };
        service = new SandboxService({ dataDir, store, isEnabled: () => enabled, maxSandboxes: () => max, location: () => location, git: runner });
        const routes: Route[] = [];
        registerSandboxRoutes(routes, service);
        server = http.createServer(createRouter({ routes, spaHtml: '' }));
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
        baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    });

    afterEach(async () => {
        await new Promise<void>(resolve => server.close(() => resolve()));
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    async function createReady(body: unknown) {
        const created = await request(baseUrl, '/api/sandboxes', 'POST', body);
        expect(created.status).toBe(202);
        const sandbox = created.json().sandbox;
        expect(sandbox.status).toBe('preparing');
        await service.waitForPrepared(sandbox.id);
        return (await request(baseUrl, `/api/sandboxes/${sandbox.id}`)).json().sandbox;
    }

    it('lists every sandbox with who uses it and its chats, even with hosting off', async () => {
        const sandbox = await createReady({ repos: [{ url: URL_APP }], available: [{ url: URL_LIB }], title: 'Fix login', origin: { server: 'laptop-id', project: 'group-shop' } });
        await store.addProcess({ id: 'queue_1', title: 'Fix it', status: 'running', metadata: { workspaceId: sandbox.workspaceId } } as never);
        enabled = false;
        const res = await request(baseUrl, '/api/sandboxes/overview');
        expect(res.status).toBe(200);
        const [row] = res.json().sandboxes;
        expect(row).toMatchObject({
            id: sandbox.id, title: 'Fix login', status: 'ready', branch: sandbox.branch, repos: ['app'], availableRepos: ['lib'],
            usedBy: { local: false, server: 'laptop-id', projectId: 'group-shop' },
        });
        expect(row.chats).toEqual([expect.objectContaining({ processId: 'queue_1', status: 'running' })]);
        expect(typeof row.activityAt).toBe('string');
    });

    it('prepares a sandbox from a saved environment: its setup commands with its variables and secrets', async () => {
        const environments = new EnvironmentStore(dataDir);
        const env = await environments.create({
            name: 'Shop',
            repos: { [URL_APP]: { command: 'npm ci' } },
            variables: { STAGE: 'test' },
            secrets: { API_KEY: 'k' },
        });
        const runs: Array<{ command: string; env?: Record<string, string> }> = [];
        const withEnv = new SandboxService({
            dataDir, store, isEnabled: () => true, maxSandboxes: () => 10,
            git: async (args, cwd) => execFileSync('git', ['-C', cwd, ...args.map(arg => remotes[arg] ?? arg)], { encoding: 'utf-8' }),
            runSetup: async (command, _cwd, setupEnv) => { runs.push({ command, env: setupEnv }); return { ok: true, output: '' }; },
            environments,
        });
        const sandbox = await withEnv.create({ repos: [{ url: URL_APP }], available: [{ url: URL_LIB }], environmentId: env.id });
        await withEnv.waitForPrepared(sandbox.id);
        expect((await withEnv.get(sandbox.id))?.environmentId).toBe(env.id);
        expect(runs).toEqual([{ command: 'npm ci', env: { STAGE: 'test', API_KEY: 'k' } }]);

        await expect(withEnv.create({ repos: [{ url: URL_APP }], environmentId: 'env_000000' })).rejects.toMatchObject({ status: 400 });
    });

    it('adds an available repo on demand through POST /:id/repos', async () => {
        const sandbox = await createReady({ repos: [{ url: URL_APP }], available: [{ url: URL_LIB }] });
        expect(sandbox.repos.map((r: { name: string }) => r.name)).toEqual(['app']);
        expect(sandbox.available).toEqual([{ url: URL_LIB, name: 'lib', readOnly: false }]);

        expect((await request(baseUrl, `/api/sandboxes/${sandbox.id}/repos`, 'POST', { repo: 'other' })).status).toBe(404);
        const added = await request(baseUrl, `/api/sandboxes/${sandbox.id}/repos`, 'POST', { repo: 'lib' });
        expect(added.status).toBe(201);
        expect(added.json().repo).toMatchObject({ name: 'lib', readOnly: false });
        expect(added.json().sandbox.repos.map((r: { name: string }) => r.name)).toEqual(['app', 'lib']);
        expect(execFileSync('git', ['-C', added.json().repo.path, 'branch', '--show-current'], { encoding: 'utf-8' }).trim()).toBe(sandbox.branch);
        expect((await request(baseUrl, `/api/sandboxes/${sandbox.id}/repos`, 'POST', { repo: 'lib' })).status).toBe(200);
        expect((await request(baseUrl, `/api/sandboxes/${sandbox.id}/repos`, 'POST', {})).status).toBe(400);
        enabled = false;
        expect((await request(baseUrl, `/api/sandboxes/${sandbox.id}/repos`, 'POST', { repo: 'lib' })).status).toBe(403);
    });

    it('reports capabilities whether or not hosting is on', async () => {
        enabled = false;
        const caps = (await request(baseUrl, '/api/sandboxes/capabilities')).json();
        expect(caps).toMatchObject({ enabled: false, maxSandboxes: 10, activeSandboxes: 0, maxPerRepo: 5, minFreeBytes: 0, location: path.join(dataDir, 'sandboxes') });
        expect(caps.freeBytes).toBeGreaterThan(0);
        expect((await request(baseUrl, '/api/sandboxes', 'POST', { repos: [{ url: URL_APP }] })).status).toBe(403);
        expect((await request(baseUrl, '/api/sandboxes')).status).toBe(403);
    });

    it('reports manager status, with the cache once a repo is cloned', async () => {
        enabled = false;
        expect((await request(baseUrl, '/api/sandboxes/status')).json()).toMatchObject({ version: 1, state: 'hosting-off', enabled: false, cachedRepos: [] });
        // Hosting off doesn't block this server's own projects.
        expect(await service.status({ forThisServer: true })).toMatchObject({ state: 'ok', enabled: true });
        enabled = true;
        await createReady({ repos: [{ url: URL_APP }] });
        const status = (await request(baseUrl, '/api/sandboxes/status')).json();
        expect(status).toMatchObject({ state: 'ok', capacity: { max: 10, active: 1, parked: 0 } });
        expect(status.cachedRepos.map((entry: { repo: string }) => entry.repo)).toHaveLength(1);
    });

    it('clones each URL once and makes a worktree set on one branch', async () => {
        const sandbox = await createReady({
            title: 'Fix login',
            repos: [{ url: URL_APP }, { url: URL_LIB, readOnly: true }],
            origin: { server: 'srv-1', project: 'group-a' },
        });

        expect(sandbox.status).toBe('ready');
        expect(sandbox.branch).toMatch(/^coc\/fix-login-[0-9a-f]{8}$/);
        expect(sandbox.workspaceId).toBe(`sandbox-${sandbox.id}`);
        expect(sandbox.rootPath).toBe(path.join(dataDir, 'sandboxes', sandbox.id));
        const [app, lib] = sandbox.repos;
        expect(app).toMatchObject({ name: 'app', path: path.join(sandbox.rootPath, 'app'), readOnly: false });
        expect(lib).toMatchObject({ name: 'lib', path: path.join(sandbox.rootPath, 'lib'), readOnly: true });

        // Writable repo: on the sandbox branch, at the default branch's tip.
        expect(git(app.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(sandbox.branch);
        expect(app.baseSha).toBe(git(remotes[URL_APP], 'rev-parse', 'main'));
        expect(fs.existsSync(path.join(app.path, 'CHANGES.md'))).toBe(true);
        // Read-only repo: detached at its own default branch (trunk).
        expect(git(lib.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD');
        expect(lib.baseSha).toBe(git(remotes[URL_LIB], 'rev-parse', 'trunk'));

        // Hidden workspace registered for the queue.
        expect(store.registerWorkspace).toHaveBeenCalledWith({
            id: sandbox.workspaceId, name: 'Fix login', rootPath: sandbox.rootPath, virtual: true,
        });

        // Shared bare clones live under sandboxes/repos/<host>/<owner>/<repo>.git.
        expect(fs.existsSync(path.join(dataDir, 'sandboxes', 'repos', 'git.example.test', 'acme', 'app.git', 'HEAD'))).toBe(true);

        // A second sandbox fetches instead of cloning again.
        const clonesBefore = gitCalls.filter(args => args[0] === 'clone').length;
        const second = await createReady({ repos: [{ url: URL_APP, baseRef: 'v1' }] });
        expect(gitCalls.filter(args => args[0] === 'clone').length).toBe(clonesBefore);
        expect(second.title).toBe('app');
        expect(second.repos[0].baseSha).toBe(git(remotes[URL_APP], 'rev-parse', 'v1^{commit}'));
        expect(fs.existsSync(path.join(second.repos[0].path, 'CHANGES.md'))).toBe(false);

        // Listing by origin.
        const listed = (await request(baseUrl, '/api/sandboxes?origin=srv-1:group-a')).json().sandboxes;
        expect(listed.map((s: { id: string }) => s.id)).toEqual([sandbox.id]);
        expect((await request(baseUrl, '/api/sandboxes')).json().sandboxes).toHaveLength(2);
    });

    it('lists the chats queued into a sandbox', async () => {
        const sandbox = await createReady({ repos: [{ url: URL_APP }] });
        await store.addProcess({ id: 'p1', title: 'Fix it', status: 'completed', metadata: { workspaceId: sandbox.workspaceId } } as any);
        await store.addProcess({ id: 'p2', status: 'completed', metadata: { workspaceId: 'other' } } as any);
        const got = (await request(baseUrl, `/api/sandboxes/${sandbox.id}`)).json().sandbox;
        expect(got.chats).toEqual([{ processId: 'p1', title: 'Fix it', status: 'completed' }]);
    });

    it('marks the sandbox failed when a base ref does not resolve', async () => {
        const sandbox = await createReady({ repos: [{ url: URL_APP, baseRef: 'no-such-branch' }] });
        expect(sandbox.status).toBe('failed');
        expect(sandbox.error).toContain('no-such-branch');
        expect(store.registerWorkspace).not.toHaveBeenCalled();
    });

    it.each([
        [{}, 'at least one repo'],
        [{ repos: [{ url: '/srv/repos/app' }] }, 'local paths'],
        [{ repos: [{ url: 'file:///srv/app' }] }, 'not allowed'],
        [{ repos: [{ url: URL_APP, baseRef: '--upload-pack=x' }] }, 'must not start with "-"'],
        [{ repos: [{ url: URL_APP }], origin: { project: 'p' } }, 'origin.server'],
    ])('refuses a bad request %#', async (body, message) => {
        const res = await request(baseUrl, '/api/sandboxes', 'POST', body);
        expect(res.status).toBe(400);
        expect(res.json().error).toContain(message);
        expect(fs.existsSync(path.join(dataDir, 'sandboxes'))).toBe(false);
    });

    it('names repos with the same last segment apart', async () => {
        remotes['https://other.example.test/x/app'] = remotes[URL_APP];
        const sandbox = await createReady({ repos: [{ url: URL_APP }, { url: 'https://other.example.test/x/app' }] });
        expect(sandbox.repos.map((r: { name: string }) => r.name)).toEqual(['app', 'app-2']);
    });

    it('refuses new sandboxes past the cap', async () => {
        max = 1;
        await createReady({ repos: [{ url: URL_APP }] });
        const res = await request(baseUrl, '/api/sandboxes', 'POST', { repos: [{ url: URL_APP }] });
        expect(res.status).toBe(429);
    });

    it('closes (parks) a sandbox keeping its branch and work, and a chat turn brings it back', async () => {
        const sandbox = await createReady({ repos: [{ url: URL_APP }] });
        const clone = path.join(dataDir, 'sandboxes', 'repos', 'git.example.test', 'acme', 'app.git');
        fs.writeFileSync(path.join(sandbox.repos[0].path, 'wip.txt'), 'wip\n');
        await store.addProcess({ id: 'chat1', status: 'failed', startTime: new Date('2026-12-01'), metadata: { workspaceId: sandbox.workspaceId } } as never);

        const parked = await request(baseUrl, `/api/sandboxes/${sandbox.id}/park`, 'POST');
        expect(parked.status).toBe(200);
        expect(parked.json().sandbox.status).toBe('parked');
        expect(fs.existsSync(sandbox.rootPath)).toBe(false);
        expect(git(clone, 'branch', '--list', sandbox.branch)).toContain(sandbox.branch);
        // Its chats leave the Inbox: they are marked resolved.
        expect((await store.getProcess('chat1'))?.metadata).toMatchObject({ threadResolution: { resolved: true } });
        // Closing again is a no-op.
        expect((await request(baseUrl, `/api/sandboxes/${sandbox.id}/park`, 'POST')).json().sandbox.status).toBe('parked');

        await service.ensureReadyForWorkspace('not-a-sandbox');
        await service.ensureReadyForWorkspace(sandbox.workspaceId);
        expect((await request(baseUrl, `/api/sandboxes/${sandbox.id}`)).json().sandbox.status).toBe('ready');
        expect(fs.readFileSync(path.join(sandbox.repos[0].path, 'wip.txt'), 'utf-8')).toBe('wip\n');
    });

    it('refuses to bring back a removed sandbox whose branch was never pushed', async () => {
        const sandbox = await createReady({ repos: [{ url: URL_APP }] });
        await store.addProcess({ id: 'chat2', status: 'completed', startTime: new Date('2026-12-01'), metadata: { workspaceId: sandbox.workspaceId } } as never);
        expect((await request(baseUrl, `/api/sandboxes/${sandbox.id}?force=true`, 'DELETE')).status).toBe(200);
        expect((await store.getProcess('chat2'))?.metadata).toMatchObject({ threadResolution: { resolved: true } });
        await expect(service.ensureReadyForWorkspace(sandbox.workspaceId)).rejects.toMatchObject({ status: 410 });
    });

    it('removes a sandbox, refusing while running or dirty unless forced', async () => {
        const sandbox = await createReady({ repos: [{ url: URL_APP }] });
        const clone = path.join(dataDir, 'sandboxes', 'repos', 'git.example.test', 'acme', 'app.git');

        await store.addProcess({ id: 'run', status: 'running', metadata: { workspaceId: sandbox.workspaceId } } as any);
        expect((await request(baseUrl, `/api/sandboxes/${sandbox.id}`, 'DELETE')).status).toBe(409);
        await store.updateProcess('run', { status: 'completed' } as any);

        fs.writeFileSync(path.join(sandbox.repos[0].path, 'wip.txt'), 'wip\n');
        const dirty = await request(baseUrl, `/api/sandboxes/${sandbox.id}`, 'DELETE');
        expect(dirty.status).toBe(409);
        expect(dirty.json().error).toContain('uncommitted');

        const removed = await request(baseUrl, `/api/sandboxes/${sandbox.id}?force=true`, 'DELETE');
        expect(removed.status).toBe(200);
        expect(removed.json().sandbox.status).toBe('removed');
        expect(fs.existsSync(sandbox.rootPath)).toBe(false);
        expect(git(clone, 'branch', '--list', sandbox.branch)).toBe('');
        expect(store.removeWorkspace).toHaveBeenCalledWith(sandbox.workspaceId);
        expect((await request(baseUrl, `/api/sandboxes/${sandbox.id}`)).status).toBe(404);
        expect((await request(baseUrl, '/api/sandboxes/capabilities')).json().activeSandboxes).toBe(0);
    });

    it('makes sandboxes in the configured location and removes them after it changes', async () => {
        location = path.join(tmp, 'custom');
        const sandbox = await createReady({ repos: [{ url: URL_APP }] });
        expect(sandbox.rootPath).toBe(path.join(tmp, 'custom', sandbox.id));
        expect(fs.existsSync(path.join(tmp, 'custom', 'repos', 'git.example.test', 'acme', 'app.git', 'HEAD'))).toBe(true);

        location = path.join(tmp, 'elsewhere');
        const removed = await request(baseUrl, `/api/sandboxes/${sandbox.id}`, 'DELETE');
        expect(removed.status).toBe(200);
        expect(fs.existsSync(sandbox.rootPath)).toBe(false);
        expect(git(path.join(tmp, 'custom', 'repos', 'git.example.test', 'acme', 'app.git'), 'worktree', 'list', '--porcelain')).not.toContain(sandbox.id);
    });
});
