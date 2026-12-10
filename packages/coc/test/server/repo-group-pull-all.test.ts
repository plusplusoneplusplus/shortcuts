/**
 * POST /api/repo-groups/:id/git/pull-all over real git repositories.
 *
 * Wires the production `createSafePullDepsFactory` to clones of one bare
 * remote, so the dirty pre-check, the runner job, and `git pull --rebase` are
 * the real thing. A second suite stubs the factory to pin the concurrency bound.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import {
    registerRepoGroupRoutes,
    REPO_GROUP_PULL_ALL_CONCURRENCY,
    type RepoGroupPullAllResult,
} from '../../src/server/workspaces/repo-group-handler';
import { createRequestHandler } from '../../src/server/router';
import { createSafePullDepsFactory, type SafePullDepsFactory } from '../../src/server/git/safe-pull';
import { createRepoGroup } from '../../src/server/workspaces/repo-group-workspace';
import type { Route } from '../../src/server/types';
import { safeRmSync } from '../helpers/safe-rm';

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
}

async function post(url: string): Promise<{ status: number; body: any }> {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    return { status: res.status, body: await res.json() };
}

async function startServer(routes: Route[]): Promise<{ server: http.Server; baseUrl: string }> {
    const server = http.createServer(createRequestHandler({ routes, spaHtml: () => '<html></html>' }));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    return { server, baseUrl: `http://127.0.0.1:${port}` };
}

describe('POST /api/repo-groups/:id/git/pull-all', { timeout: 120_000 }, () => {
    let tmpDir: string;
    let dataDir: string;
    let store: SqliteProcessStore;
    let server: http.Server;
    let baseUrl: string;
    let broadcasts: string[];

    function clone(remote: string, name: string): string {
        const root = path.join(tmpDir, name);
        git(tmpDir, 'clone', '--quiet', remote, root);
        git(root, 'config', 'user.email', 'pull-all@example.com');
        git(root, 'config', 'user.name', 'Pull All');
        return root;
    }

    beforeEach(async () => {
        tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'repo-group-pull-all-')));
        dataDir = path.join(tmpDir, 'data');
        fs.mkdirSync(dataDir);
        store = new SqliteProcessStore({ dbPath: ':memory:' });

        const pusher = path.join(tmpDir, 'pusher');
        const remote = path.join(tmpDir, 'remote.git');
        fs.mkdirSync(pusher);
        git(pusher, 'init', '--quiet');
        git(pusher, 'config', 'user.email', 'pull-all@example.com');
        git(pusher, 'config', 'user.name', 'Pull All');
        fs.writeFileSync(path.join(pusher, 'tracked.txt'), 'first\n');
        git(pusher, 'add', '.');
        git(pusher, 'commit', '--quiet', '-m', 'initial');
        git(tmpDir, 'init', '--bare', '--quiet', remote);
        git(pusher, 'remote', 'add', 'origin', remote);
        git(pusher, 'push', '--quiet', '-u', 'origin', 'HEAD');

        const behind = clone(remote, 'behind');
        const dirty = clone(remote, 'dirty');
        fs.writeFileSync(path.join(dirty, 'tracked.txt'), 'local edit\n');
        fs.writeFileSync(path.join(pusher, 'tracked.txt'), 'second\n');
        git(pusher, 'commit', '--quiet', '-am', 'second');
        git(pusher, 'push', '--quiet');
        const current = clone(remote, 'current');
        const gone = path.join(tmpDir, 'gone');
        fs.mkdirSync(gone);

        for (const [id, rootPath] of [['behind', behind], ['dirty', dirty], ['current', current], ['gone', gone]]) {
            await store.registerWorkspace({ id, name: id.toUpperCase(), rootPath });
        }
        await createRepoGroup(dataDir, store, { name: 'Pulled', members: ['gone', 'behind', 'dirty', 'current'] });
        fs.rmSync(gone, { recursive: true, force: true });

        broadcasts = [];
        const routes: Route[] = [];
        registerRepoGroupRoutes(routes, store, dataDir, {
            safePullDeps: createSafePullDepsFactory({
                dataDir,
                getWsServer: () => ({ broadcastGitChanged: (workspaceId: string) => { broadcasts.push(workspaceId); } }),
            }),
        });
        ({ server, baseUrl } = await startServer(routes));
    });

    afterEach(async () => {
        await new Promise<void>(resolve => server.close(() => resolve()));
        safeRmSync(tmpDir);
    });

    it('pulls clean members, skips dirty and stale ones, and reports in member order', async () => {
        const behindHeadBefore = git(path.join(tmpDir, 'behind'), 'rev-parse', 'HEAD');

        const res = await post(`${baseUrl}/api/repo-groups/group-pulled/git/pull-all`);

        expect(res.status).toBe(200);
        const results = res.body.results as RepoGroupPullAllResult[];
        expect(results.map(r => [r.workspaceId, r.outcome])).toEqual([
            ['gone', 'skipped-stale'],
            ['behind', 'success'],
            ['dirty', 'skipped-dirty'],
            ['current', 'success'],
        ]);
        expect(results[0].message).toBe('path-missing');
        expect(results[1]).toMatchObject({ name: 'BEHIND', updated: true });
        expect(results[3]).toMatchObject({ updated: false });

        const behind = path.join(tmpDir, 'behind');
        expect(git(behind, 'rev-parse', 'HEAD')).not.toBe(behindHeadBefore);
        expect(fs.readFileSync(path.join(behind, 'tracked.txt'), 'utf-8')).toBe('second\n');
        // The dirty tree was left alone.
        expect(fs.readFileSync(path.join(tmpDir, 'dirty', 'tracked.txt'), 'utf-8')).toBe('local edit\n');
        // Pulls run through the runner, so each one broadcasts git-changed.
        await expect.poll(() => [...broadcasts].sort()).toEqual(['behind', 'current']);
    });

    it('returns 404 for an unknown group', async () => {
        const res = await post(`${baseUrl}/api/repo-groups/group-nope/git/pull-all`);
        expect(res.status).toBe(404);
    });
});

describe('pull-all concurrency', () => {
    let dataDir: string;
    let server: http.Server;

    afterEach(async () => {
        await new Promise<void>(resolve => server.close(() => resolve()));
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it(`pulls at most ${REPO_GROUP_PULL_ALL_CONCURRENCY} members at once`, async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-group-pull-all-limit-'));
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        const ids = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'];
        for (const id of ids) {
            const rootPath = path.join(dataDir, 'checkouts', id);
            fs.mkdirSync(rootPath, { recursive: true });
            await store.registerWorkspace({ id, name: id, rootPath });
        }
        await createRepoGroup(dataDir, store, { name: 'Many', members: ids });

        let active = 0;
        let peak = 0;
        const factory: SafePullDepsFactory = (workspaceId, repoRoot) => ({
            workspaceId,
            repoRoot,
            isPullRunning: async () => {
                active++;
                peak = Math.max(peak, active);
                await new Promise(resolve => setTimeout(resolve, 20));
                active--;
                return true; // skip; only the fan-out is under test
            },
            getChanges: async () => [],
            getRepoOperation: async () => 'none',
            abortRebase: async () => ({ success: true }),
            pull: async () => ({ success: true }),
            runner: undefined as never,
        });
        const routes: Route[] = [];
        registerRepoGroupRoutes(routes, store, dataDir, { safePullDeps: factory });
        let baseUrl: string;
        ({ server, baseUrl } = await startServer(routes));

        const res = await post(`${baseUrl}/api/repo-groups/group-many/git/pull-all`);

        expect(res.status).toBe(200);
        expect(res.body.results.map((r: RepoGroupPullAllResult) => r.outcome))
            .toEqual(ids.map(() => 'skipped-in-flight'));
        expect(peak).toBe(REPO_GROUP_PULL_ALL_CONCURRENCY);
    });
});
