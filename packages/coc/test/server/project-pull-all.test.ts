/**
 * A project's Pull all (GitService.Run `pull_all`) over real git repositories.
 *
 * Wires the production `createSafePullDepsFactory` to clones of one bare
 * remote, so the dirty pre-check, the runner job, and `git pull --rebase` are
 * the real thing. A second suite stubs the factory to pin the concurrency bound.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { Code, ConnectError, createClient, createRouterTransport } from '@connectrpc/connect';
import { ChatService, GitService } from '@plusplusoneplusplus/coc-api';
import { createProjectActivityFacade } from '../helpers/project-activity-facade';
import {
    createProjectActivityOps,
    PROJECT_PULL_ALL_CONCURRENCY,
    type ProjectPullResult,
} from '../../src/server/workspaces/project-activity-ops';
import { registerGitService } from '../../src/server/rpc/git-service';
import { createSafePullDepsFactory, type SafePullDepsFactory } from '../../src/server/git/safe-pull';
import { createRepoGroup } from '../../src/server/workspaces/repo-group-workspace';
import { safeRmSync } from '../helpers/safe-rm';

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
}

/** Pull all over an in-process GitService, answered in the old route's `{ status, body }` shape. */
async function pullAll(store: SqliteProcessStore, dataDir: string, safePullDeps: SafePullDepsFactory, projectId: string): Promise<{ status: number; body: any }> {
    const transport = createRouterTransport(router => registerGitService(router, {
        store,
        projectActivity: createProjectActivityOps({ store, dataDir, safePullDeps }),
    }));
    const facade = createProjectActivityFacade({ chats: createClient(ChatService, transport), git: createClient(GitService, transport) });
    try {
        return { status: 200, body: await facade.pullAll(projectId) };
    } catch (err) {
        if (err instanceof ConnectError && err.code === Code.NotFound) {return { status: 404, body: { error: err.rawMessage } };}
        throw err;
    }
}

describe('project Pull all (GitService.Run pull_all)', { timeout: 120_000 }, () => {
    let tmpDir: string;
    let dataDir: string;
    let store: SqliteProcessStore;
    let broadcasts: string[];
    let factory: SafePullDepsFactory;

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
        factory = createSafePullDepsFactory({
            dataDir,
            getWsServer: () => ({ broadcastGitChanged: (workspaceId: string) => { broadcasts.push(workspaceId); } }),
        });
    });

    afterEach(async () => {
        safeRmSync(tmpDir);
    });

    it('pulls clean members, skips dirty and stale ones, and reports in member order', async () => {
        const behindHeadBefore = git(path.join(tmpDir, 'behind'), 'rev-parse', 'HEAD');

        const res = await pullAll(store, dataDir, factory, 'group-pulled');

        expect(res.status).toBe(200);
        const results = res.body.results as ProjectPullResult[];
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

    it('answers NOT_FOUND for an unknown project', async () => {
        const res = await pullAll(store, dataDir, factory, 'group-nope');
        expect(res.status).toBe(404);
    });
});

describe('project Pull all concurrency', () => {
    let dataDir: string;

    afterEach(async () => {
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it(`pulls at most ${PROJECT_PULL_ALL_CONCURRENCY} members at once`, async () => {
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
        const res = await pullAll(store, dataDir, factory, 'group-many');

        expect(res.status).toBe(200);
        expect(res.body.results.map((r: ProjectPullResult) => r.outcome))
            .toEqual(ids.map(() => 'skipped-in-flight'));
        expect(peak).toBe(PROJECT_PULL_ALL_CONCURRENCY);
    });
});
