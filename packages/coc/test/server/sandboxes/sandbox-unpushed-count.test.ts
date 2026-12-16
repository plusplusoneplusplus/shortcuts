/**
 * The commits a sandbox's branches have that no remote branch has are counted
 * and saved on the record (at park, after a turn, after a push, never for a
 * merged PR), so listing threads runs no git. Real Git behind test URLs.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import type { SandboxInfo } from '@plusplusoneplusplus/coc-shared/coc';
import { SandboxService, SandboxError, type SandboxGitRunner } from '../../../src/server/sandboxes/sandbox-service';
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

const URL_APP = 'https://github.com/acme/app.git';

describe('sandbox unpushed commit count', () => {
    let tmp: string;
    let remotes: Record<string, string>;
    let store: MockProcessStore;
    let service: SandboxService;
    let gitCalls: number;

    beforeEach(() => {
        tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-unpushed-')));
        remotes = { [URL_APP]: makeRemote(tmp, 'app') };
        store = createMockProcessStore();
        gitCalls = 0;
        const runner: SandboxGitRunner = async (args, cwd) => {
            gitCalls++;
            return execFileSync('git', ['-C', cwd, ...args.map(a => remotes[a] ?? a)], { encoding: 'utf-8' });
        };
        service = new SandboxService({ dataDir: path.join(tmp, 'data'), store, isEnabled: () => false, maxSandboxes: () => 10, git: runner });
    });

    afterEach(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

    async function make() {
        const sandbox = await service.create({ title: 'Fix login', repos: [{ url: URL_APP }] }, { local: true });
        await service.waitForPrepared(sandbox.id);
        return (await service.get(sandbox.id))!;
    }

    it('saves the count at turn end, and clears it once the work is pushed', async () => {
        const sandbox = await make();
        expect(sandbox.unpushedCommits).toBeUndefined();
        commitIn(sandbox.repos[0].path, 'a.txt');
        commitIn(sandbox.repos[0].path, 'b.txt');
        expect((await service.refreshUnpushed(sandbox.id))?.unpushedCommits).toBe(2);

        gitCalls = 0;
        expect((await service.get(sandbox.id))?.unpushedCommits).toBe(2);
        expect((await service.list()).find(s => s.id === sandbox.id)?.unpushedCommits).toBe(2);
        expect(gitCalls).toBe(0);

        git(sandbox.repos[0].path, 'push', '-q', 'origin', `HEAD:refs/heads/${sandbox.branch}`);
        const cleared = await service.refreshUnpushed(sandbox.id);
        expect(cleared).not.toHaveProperty('unpushedCommits');
        expect((await service.get(sandbox.id))?.unpushedCommits).toBeUndefined();
    });

    it('saves the count when the sandbox is parked, snapshot commit included', async () => {
        const sandbox = await make();
        commitIn(sandbox.repos[0].path, 'a.txt');
        fs.writeFileSync(path.join(sandbox.repos[0].path, 'dirty.txt'), 'wip\n');
        const parked = await service.park(sandbox.id);
        expect(parked.status).toBe('parked');
        expect(parked.unpushedCommits).toBe(2);
        gitCalls = 0;
        expect((await service.get(sandbox.id))?.unpushedCommits).toBe(2);
        expect(gitCalls).toBe(0);
    });

    it('counts nothing for a repo whose pull request merged (squash merges leave the commits on no remote branch)', async () => {
        const sandbox = await make();
        commitIn(sandbox.repos[0].path, 'a.txt');
        expect((await service.refreshUnpushed(sandbox.id))?.unpushedCommits).toBe(1);
        const manager = (service as unknown as { manager: { get(id: string): SandboxInfo; save(r: SandboxInfo): void } }).manager;
        const record = manager.get(sandbox.id);
        manager.save({ ...record, repos: record.repos.map(r => ({ ...r, pullRequest: { url: 'https://github.com/acme/app/pull/1', state: 'merged' } })) } as SandboxInfo);
        expect(await service.refreshUnpushed(sandbox.id)).not.toHaveProperty('unpushedCommits');
    });
});
