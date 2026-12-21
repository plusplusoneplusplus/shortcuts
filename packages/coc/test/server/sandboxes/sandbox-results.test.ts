/**
 * Repo sandbox results: pull requests from a sandbox and the idle sweep,
 * against real Git (local bare repos behind test URLs) with a fake PR opener.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { sandboxClonePath as clonePath } from '@plusplusoneplusplus/coc-native';
import { createRouter } from '../../../src/server/shared/router';
import { registerSandboxRoutes } from '../helpers/sandbox-rest-routes';
import { SandboxService, type SandboxGitRunner } from '../../../src/server/sandboxes/sandbox-service';
import type { Route } from '../../../src/server/types';
import { createMockProcessStore, type MockProcessStore } from '../helpers/mock-process-store';

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf-8' }).replace(/\r?\n$/, '');
}

function makeRemote(root: string, name: string): string {
    const work = path.join(root, `${name}-work`);
    fs.mkdirSync(work, { recursive: true });
    git(work, 'init', '-q', '-b', 'main');
    git(work, 'config', 'user.email', 'test@test.com');
    git(work, 'config', 'user.name', 'Test');
    git(work, 'config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(work, 'README.md'), `${name}\n`);
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '-m', 'init');
    const bare = path.join(root, `${name}.git`);
    execFileSync('git', ['clone', '-q', '--bare', work, bare]);
    return bare;
}

function commitIn(repoPath: string, file: string): void {
    git(repoPath, 'config', 'user.email', 'test@test.com');
    git(repoPath, 'config', 'user.name', 'Test');
    git(repoPath, 'config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(repoPath, file), 'change\n');
    git(repoPath, 'add', '-A');
    git(repoPath, 'commit', '-q', '-m', `add ${file}`);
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

const DAY = 24 * 60 * 60 * 1000;

describe('repo sandbox results', () => {
    let tmp: string;
    let remotes: Record<string, string>;
    let store: MockProcessStore;
    let service: SandboxService;
    let server: http.Server;
    let baseUrl: string;
    let now: number;
    let createPr: ReturnType<typeof vi.fn>;
    let writePrText: ReturnType<typeof vi.fn>;

    const URL_APP = 'https://git.example.test/acme/app.git';
    const URL_LIB = 'https://git.example.test/acme/lib.git';
    const URL_DOCS = 'https://git.example.test/acme/docs.git';

    beforeEach(async () => {
        tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-results-')));
        remotes = { [URL_APP]: makeRemote(tmp, 'app'), [URL_LIB]: makeRemote(tmp, 'lib'), [URL_DOCS]: makeRemote(tmp, 'docs') };
        store = createMockProcessStore();
        now = Date.parse('2026-12-01T00:00:00Z');
        createPr = vi.fn(async (input: { repoRoot: string }) => ({
            url: `https://git.example.test/pr/${path.basename(input.repoRoot)}`, id: 7, provider: 'github', branch: 'b', base: 'main', existing: false,
            autoMerge: { requested: false, enabled: false },
        }));
        writePrText = vi.fn(async (repo: { name: string }) => ({ title: `Add ${repo.name} change`, body: `About ${repo.name}` }));
        const runner: SandboxGitRunner = async (args, cwd) => execFileSync('git', ['-C', cwd, ...args.map(a => remotes[a] ?? a)], { encoding: 'utf-8' });
        service = new SandboxService({
            dataDir: path.join(tmp, 'data'), store, isEnabled: () => true, maxSandboxes: () => 10,
            git: runner, createPr: createPr as never, writePrText: writePrText as never, now: () => new Date(now).toISOString(),
        });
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

    async function createReady(repos: unknown[]) {
        const created = await request(baseUrl, '/api/sandboxes', 'POST', { title: 'Fix login', repos });
        const id = created.json().sandbox.id;
        await service.waitForPrepared(id);
        return (await request(baseUrl, `/api/sandboxes/${id}`)).json().sandbox;
    }

    it('opens a pull request for each writable repo with commits and reports the rest', async () => {
        const sandbox = await createReady([
            { url: URL_APP }, { url: URL_LIB, baseRef: 'main' }, { url: URL_DOCS }, { url: 'https://git.example.test/acme/app.git', readOnly: true },
        ]);
        const [app, lib, docs] = sandbox.repos;
        commitIn(app.path, 'a.txt');
        commitIn(lib.path, 'b.txt');
        fs.writeFileSync(path.join(lib.path, 'dirty.txt'), 'x');

        const res = await request(baseUrl, `/api/sandboxes/${sandbox.id}/pr`, 'POST', { body: 'Details', draft: true });
        expect(res.status).toBe(200);
        const { results, sandbox: updated } = res.json();
        expect(results).toEqual([
            { name: 'app', outcome: 'created', url: 'https://git.example.test/pr/app' },
            { name: 'lib', outcome: 'uncommitted' },
            { name: 'docs', outcome: 'no-changes' },
        ]);
        expect(createPr).toHaveBeenCalledTimes(1);
        expect(createPr).toHaveBeenCalledWith({ repoRoot: app.path, title: 'Add app change', body: 'Details', draft: true });
        expect(updated.repos[0].pullRequest).toEqual({ url: 'https://git.example.test/pr/app', id: 7, state: 'draft', stateAt: '2026-12-01T00:00:00.000Z' });
        expect(docs.pullRequest).toBeUndefined();

        // The base ref goes to the PR; failures are reported per repo.
        git(lib.path, 'checkout', '--', '.');
        fs.rmSync(path.join(lib.path, 'dirty.txt'));
        createPr.mockRejectedValueOnce(new Error('gh: not logged in'));
        const again = (await request(baseUrl, `/api/sandboxes/${sandbox.id}/pr`, 'POST', { title: 'Other' })).json();
        expect(again.results[0]).toEqual({ name: 'app', outcome: 'failed', error: 'gh: not logged in' });
        expect(again.results[1]).toEqual({ name: 'lib', outcome: 'created', url: 'https://git.example.test/pr/lib' });
        // A failed retry keeps the pull request already recorded.
        expect(again.sandbox.repos[0].pullRequest).toEqual({ url: 'https://git.example.test/pr/app', id: 7, state: 'draft', stateAt: '2026-12-01T00:00:00.000Z' });
        expect(createPr).toHaveBeenCalledWith({ repoRoot: lib.path, title: 'Other', base: 'main', draft: false });
    });

    it('has AI write each new PR from its branch and the first request; an open PR keeps its text', async () => {
        const sandbox = await createReady([{ url: URL_APP }, { url: URL_LIB }]);
        await store.addProcess({ id: 'q2', status: 'completed', startTime: new Date('2026-12-02'), fullPrompt: 'later ask', metadata: { workspaceId: sandbox.workspaceId } } as never);
        await store.addProcess({ id: 'q1', status: 'completed', startTime: new Date('2026-12-01'), fullPrompt: 'Make login faster', metadata: { workspaceId: sandbox.workspaceId } } as never);
        commitIn(sandbox.repos[0].path, 'a.txt');
        commitIn(sandbox.repos[1].path, 'b.txt');

        await request(baseUrl, `/api/sandboxes/${sandbox.id}/pr`, 'POST', {});
        expect(createPr).toHaveBeenCalledWith({ repoRoot: sandbox.repos[0].path, title: 'Add app change', body: 'About app', draft: false });
        expect(createPr).toHaveBeenCalledWith({ repoRoot: sandbox.repos[1].path, title: 'Add lib change', body: 'About lib', draft: false });
        expect(writePrText).toHaveBeenCalledWith(expect.objectContaining({ name: 'app' }), { sandboxTitle: 'Fix login', request: 'Make login faster' });

        // Update PRs: the open PRs are only pushed again; no new text is written.
        writePrText.mockClear();
        createPr.mockClear();
        await request(baseUrl, `/api/sandboxes/${sandbox.id}/pr`, 'POST', {});
        expect(writePrText).not.toHaveBeenCalled();
        expect(createPr).toHaveBeenCalledWith({ repoRoot: sandbox.repos[0].path, title: 'Fix login', draft: false });
    });

    it('refreshes open sandbox PR states and stops reading merged or closed ones', async () => {
        const sandbox = await createReady([{ url: URL_APP }, { url: URL_LIB }]);
        commitIn(sandbox.repos[0].path, 'a.txt');
        commitIn(sandbox.repos[1].path, 'b.txt');
        await request(baseUrl, `/api/sandboxes/${sandbox.id}/pr`, 'POST', {});

        // Without a reader nothing is read.
        expect(await service.refreshPullRequestStates()).toBe(0);

        const states: Record<string, string> = { 'https://git.example.test/pr/app': 'merged', 'https://git.example.test/pr/lib': 'open' };
        const read = vi.fn(async (url: string) => {
            if (states[url] === 'error') {throw new Error('offline');}
            return states[url] as 'open' | 'merged';
        });
        const reader = new SandboxService({
            dataDir: path.join(tmp, 'data'), store, isEnabled: () => true, maxSandboxes: () => 10,
            pullRequestState: read, now: () => '2026-12-01T01:00:00.000Z',
        });
        expect(await reader.refreshPullRequestStates()).toBe(1);
        let repos = (await reader.get(sandbox.id))!.repos;
        expect(repos[0].pullRequest).toEqual({ url: 'https://git.example.test/pr/app', id: 7, state: 'merged', stateAt: '2026-12-01T01:00:00.000Z' });
        expect(repos[1].pullRequest).toMatchObject({ state: 'open', stateAt: '2026-12-01T00:00:00.000Z' });

        // Merged PRs are settled; a read failure leaves the PR as it was.
        read.mockClear();
        states['https://git.example.test/pr/lib'] = 'error';
        expect(await reader.refreshPullRequestStates()).toBe(0);
        expect(read).toHaveBeenCalledTimes(1);
        expect(read).toHaveBeenCalledWith('https://git.example.test/pr/lib');

        states['https://git.example.test/pr/lib'] = 'closed';
        expect(await reader.refreshPullRequestStates()).toBe(1);
        repos = (await reader.get(sandbox.id))!.repos;
        expect(repos[1].pullRequest?.state).toBe('closed');
        read.mockClear();
        expect(await reader.refreshPullRequestStates()).toBe(0);
        expect(read).not.toHaveBeenCalled();
    });

    it('refuses unknown and unready sandboxes', async () => {
        expect((await request(baseUrl, '/api/sandboxes/nope/pr', 'POST', {})).status).toBe(404);
        const failed = await createReady([{ url: URL_APP, baseRef: 'no-such-branch' }]);
        expect(failed.status).toBe('failed');
        expect((await request(baseUrl, `/api/sandboxes/${failed.id}/pr`, 'POST', {})).status).toBe(409);
    });

    it('sweeps idle sandboxes: parks unsaved work, skips running and recent chats', async () => {
        const clean = await createReady([{ url: URL_APP }]);
        const committed = await createReady([{ url: URL_LIB }]);
        commitIn(committed.repos[0].path, 'c.txt');
        const dirty = await createReady([{ url: URL_DOCS }]);
        fs.writeFileSync(path.join(dirty.repos[0].path, 'wip.txt'), 'x');
        const busy = await createReady([{ url: URL_APP }]);
        await store.addProcess({ id: 'run', status: 'running', startTime: new Date(now), metadata: { workspaceId: busy.workspaceId } } as any);
        const recent = await createReady([{ url: URL_APP }]);

        now += 8 * DAY;
        await store.addProcess({ id: 'fresh', status: 'completed', startTime: new Date(now - DAY), metadata: { workspaceId: recent.workspaceId } } as any);

        expect(await service.sweepIdle(0)).toEqual([]);
        expect((await service.sweepIdle(7)).sort()).toEqual([clean.id, committed.id, dirty.id].sort());
        expect((await service.get(clean.id))?.status).toBe('removed');
        for (const kept of [committed, dirty]) {
            const record = await service.get(kept.id);
            expect(record?.status).toBe('parked');
            expect(fs.existsSync(kept.rootPath)).toBe(false);
        }
        const docsClone = clonePath(service.sandboxesDir, URL_DOCS);
        expect(git(docsClone, 'log', '-1', '--format=%s', dirty.branch).trim()).toBe('coc: snapshot before cleanup');

        // A parked sandbox comes back with its work, then idles again.
        const restored = await service.restore(dirty.id);
        expect(restored.status).toBe('ready');
        expect(fs.readFileSync(path.join(dirty.repos[0].path, 'wip.txt'), 'utf-8')).toBe('x');

        // Parked sandboxes are removed for good after 30 days.
        now += 31 * DAY;
        const second = await service.sweepIdle(7);
        expect(second).toContain(committed.id);
        expect(second).toContain(recent.id);
        expect(second).not.toContain(busy.id);
        expect((await service.get(committed.id))?.status).toBe('removed');
    });

    it('parks a sandbox once every chat in it is resolved', async () => {
        const sandbox = await createReady([{ url: URL_APP }]);
        commitIn(sandbox.repos[0].path, 'r.txt');
        await store.addProcess({ id: 'done', status: 'completed', startTime: new Date(now - 1000), metadata: { workspaceId: sandbox.workspaceId } } as any);
        expect(await service.sweepIdle(7)).toEqual([]);
        await store.updateProcess('done', { metadata: { workspaceId: sandbox.workspaceId, threadResolution: { resolved: true, at: new Date(now).toISOString() } } } as any);
        expect(await service.sweepIdle(7)).toEqual([sandbox.id]);
        expect((await service.get(sandbox.id))?.status).toBe('parked');
    });
});
