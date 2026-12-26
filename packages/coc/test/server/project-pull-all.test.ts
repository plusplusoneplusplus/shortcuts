/**
 * A project's Pull all (GitService.Run `pull_all`) over real git repositories.
 * The members are clones of one bare remote.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Code, ConnectError, createClient } from '@connectrpc/connect';
import { createCocTransport, GitService } from '@plusplusoneplusplus/coc-api';
import { createRepoGroup } from '../../src/server/workspaces/repo-group-workspace';
import { createExecutionServer, type RustServer } from '../helpers/rust-server';
import { safeRm } from '../helpers/safe-rm';

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
}

/** The member pulls, in member order. */
async function pullAll(server: RustServer, projectId: string) {
    const git = createClient(GitService, createCocTransport({ baseUrl: server.url }));
    return (await git.run({ repoId: projectId, op: { case: 'pullAll', value: {} } })).memberPulls;
}

describe('project Pull all (GitService.Run pull_all)', { timeout: 120_000 }, () => {
    let tmpDir: string;
    let dataDir: string;
    let server: RustServer;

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
        server = await createExecutionServer({ dataDir });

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
            await server.store.registerWorkspace({ id, name: id.toUpperCase(), rootPath });
        }
        await createRepoGroup(dataDir, server.store, { name: 'Pulled', members: ['gone', 'behind', 'dirty', 'current'] });
        fs.rmSync(gone, { recursive: true, force: true });
    });

    afterEach(async () => {
        await server.close();
        await safeRm(tmpDir);
    });

    it('pulls clean members, skips dirty and stale ones, and reports in member order', async () => {
        const behindHeadBefore = git(path.join(tmpDir, 'behind'), 'rev-parse', 'HEAD');

        const results = await pullAll(server, 'group-pulled');

        expect(results.map(r => [r.repoId, r.outcome])).toEqual([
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
    });

    it('answers NOT_FOUND for an unknown project', async () => {
        const failure = await pullAll(server, 'group-nope').catch(err => ConnectError.from(err));
        expect(failure).toBeInstanceOf(ConnectError);
        expect((failure as ConnectError).code).toBe(Code.NotFound);
    });
});
