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
import { createRouter } from '../../../src/server/shared/router';
import { registerSandboxRoutes } from '../../../src/server/sandboxes/sandbox-routes';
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
        const runner: SandboxGitRunner = async (args, cwd) => execFileSync('git', ['-C', cwd, ...args.map(a => remotes[a] ?? a)], { encoding: 'utf-8' });
        service = new SandboxService({
            dataDir: path.join(tmp, 'data'), store, isEnabled: () => true, maxSandboxes: () => 10,
            git: runner, createPr: createPr as never, now: () => new Date(now).toISOString(),
        });
        const routes: Route[] = [];
        registerSandboxRoutes(routes, service);
        server = http.createServer(createRouter({ routes, spaHtml: '' }));
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
        baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    });

    afterEach(async () => {
        await new Promise<void>(resolve => server.close(() => resolve()));
        fs.rmSync(tmp, { recursive: true, force: true });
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
        expect(createPr).toHaveBeenCalledWith({ repoRoot: app.path, title: 'Fix login', body: 'Details', draft: true });
        expect(updated.repos[0].pullRequest).toEqual({ url: 'https://git.example.test/pr/app', id: 7 });
        expect(docs.pullRequest).toBeUndefined();

        // The base ref goes to the PR; failures are reported per repo.
        git(lib.path, 'checkout', '--', '.');
        fs.rmSync(path.join(lib.path, 'dirty.txt'));
        createPr.mockRejectedValueOnce(new Error('gh: not logged in'));
        const again = (await request(baseUrl, `/api/sandboxes/${sandbox.id}/pr`, 'POST', { title: 'Other' })).json();
        expect(again.results[0]).toEqual({ name: 'app', outcome: 'failed', error: 'gh: not logged in' });
        expect(again.results[1]).toEqual({ name: 'lib', outcome: 'created', url: 'https://git.example.test/pr/lib' });
        // A failed retry keeps the pull request already recorded.
        expect(again.sandbox.repos[0].pullRequest).toEqual({ url: 'https://git.example.test/pr/app', id: 7 });
        expect(createPr).toHaveBeenCalledWith({ repoRoot: lib.path, title: 'Other', base: 'main', draft: false });
    });

    it('refuses unknown and unready sandboxes', async () => {
        expect((await request(baseUrl, '/api/sandboxes/nope/pr', 'POST', {})).status).toBe(404);
        const failed = await createReady([{ url: URL_APP, baseRef: 'no-such-branch' }]);
        expect(failed.status).toBe('failed');
        expect((await request(baseUrl, `/api/sandboxes/${failed.id}/pr`, 'POST', {})).status).toBe(409);
    });

    it('sweeps idle sandboxes but keeps unsaved work and running chats', async () => {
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
        expect(await service.sweepIdle(7)).toEqual([clean.id]);
        expect(fs.existsSync(clean.rootPath)).toBe(false);

        // Commits count as saved once they are in a pull request.
        await request(baseUrl, `/api/sandboxes/${committed.id}/pr`, 'POST', {});
        now += 8 * DAY;
        const second = await service.sweepIdle(7);
        expect(second).toContain(committed.id);
        expect(second).toContain(recent.id);
        expect(second).not.toContain(dirty.id);
        expect(second).not.toContain(busy.id);
    });
});
