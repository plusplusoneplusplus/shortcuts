/**
 * SandboxManager against real Git, with local bare repos behind test URLs and
 * in-memory ports: the record store, the activity source and the hooks.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync, spawn } from 'child_process';
import { once } from 'events';
import { createServer } from 'net';
import type { SandboxInfo } from '@plusplusoneplusplus/coc-shared/coc';
import { sandboxClonePath as clonePath } from '@plusplusoneplusplus/coc-native';
import { SandboxError, SandboxManager, readMachineLoad, type SandboxEngine, type SandboxGitRunner } from '../../../../src/server/sandboxes/sandbox-manager';
import { ENGINES } from './engines';
import { savedPathOverlaps, saveSandboxLocalFiles } from '../../../../src/server/sandboxes/sandbox-local-files';

const URL_APP = 'https://git.example.test/acme/app.git';
const URL_LIB = 'https://git.example.test/acme/lib.git';

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf-8' });
}

function makeRemote(root: string, name = 'app'): string {
    const work = path.join(root, `${name}-work`);
    fs.mkdirSync(work, { recursive: true });
    git(work, 'init', '-q', '-b', 'main');
    git(work, 'config', 'user.email', 'test@test.com');
    git(work, 'config', 'user.name', 'Test');
    git(work, 'config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(work, 'README.md'), 'hello');
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '-m', 'init');
    const bare = path.join(root, `${name}.git`);
    execFileSync('git', ['clone', '-q', '--bare', work, bare]);
    return bare;
}

describe.each(ENGINES)('SandboxManager (%s)', (engine, openManager) => {
    let tmp: string;
    let records: Map<string, SandboxInfo>;
    let busy: boolean;
    let busyOnSecondCheck: boolean;
    let busyChecks: number;
    let lastActivity: number;
    let prepared: string[];
    let removedHook: string[];
    let deletedHook: string[];
    let failPrepare: boolean;
    let failRemove: boolean;
    let now: string;
    let manager: SandboxEngine;

    beforeEach(() => {
        tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-manager-')));
        const remote = makeRemote(tmp);
        const libRemote = makeRemote(tmp, 'lib');
        records = new Map();
        busy = false;
        busyOnSecondCheck = false;
        busyChecks = 0;
        lastActivity = 0;
        prepared = [];
        removedHook = [];
        deletedHook = [];
        failPrepare = false;
        failRemove = false;
        now = '2026-12-01T00:00:00.000Z';
        const runner: SandboxGitRunner = async (args, cwd) =>
            // Local submodule URLs need file transport, which git blocks by default.
            execFileSync('git', ['-C', cwd, '-c', 'protocol.file.allow=always', ...args.map(a => (a === URL_APP ? remote : a === URL_LIB ? libRemote : a))], { encoding: 'utf-8' });
        manager = openManager({
            dataDir: path.join(tmp, 'data'),
            records: {
                get: id => records.get(id),
                put: record => { records.set(record.id, record); },
                list: () => [...records.values()],
            },
            activity: {
                isBusy: async () => busy || (busyOnSecondCheck && ++busyChecks >= 2),
                lastActivity: async () => lastActivity,
            },
            maxSandboxes: () => 3,
            git: runner,
            now: () => now,
            onPrepared: async sandbox => {
                if (failPrepare) {throw new Error('workspace refused');}
                prepared.push(sandbox.id);
            },
            onRemoved: async sandbox => {
                if (failRemove) {throw new Error('workspace removal refused');}
                removedHook.push(sandbox.id);
            },
            onDeleted: sandbox => { deletedHook.push(sandbox.id); },
        });
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        await manager.settleDeletes();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    async function ready(title = 'Fix login'): Promise<SandboxInfo> {
        const created = await manager.acquire({ repos: [{ url: URL_APP }], title });
        expect(created.status).toBe('preparing');
        await manager.waitForPrepared(created.id);
        return manager.get(created.id)!;
    }

    it('keeps each preparation step\'s time on the record: clone first, fetch after', async () => {
        const first = await ready();
        expect(first.startup?.steps.map(step => [step.step, step.repo])).toEqual([
            ['slot', undefined], ['clone', 'app'], ['base', 'app'], ['worktree', 'app'], ['finish', undefined],
        ]);
        expect(first.startup?.steps.every(step => step.ms >= 0 && !step.failed)).toBe(true);
        expect(first.startup?.totalMs).toBeGreaterThanOrEqual(0);
        // The shared clone exists now: the next sandbox only fetches.
        const second = await ready('Second');
        expect(second.startup?.steps.map(step => step.step)).toEqual(['slot', 'fetch', 'base', 'worktree', 'finish']);
    });

    it('marks a failed setup command (sandbox still ready) and a failed last step (sandbox failed)', async () => {
        const created = await manager.acquire({ repos: [{ url: URL_APP, setupCommand: 'exit 3' }], title: 'Setup fails' });
        await manager.waitForPrepared(created.id);
        const withSetup = manager.get(created.id)!;
        expect(withSetup.status).toBe('ready');
        expect(withSetup.startup?.steps.find(step => step.step === 'setup')).toMatchObject({ repo: 'app', failed: true });

        failPrepare = true;
        const failed = await ready('Fails');
        expect(failed.status).toBe('failed');
        expect(failed.startup?.steps.at(-1)).toMatchObject({ step: 'finish', failed: true });
        expect(failed.startup?.totalMs).toBeGreaterThanOrEqual(0);
    });

    it('sanitizes a GitHub rate-limit failure while cloning a sandbox', async () => {
        const failing = openManager({
            dataDir: path.join(tmp, 'limit-data'),
            records: {
                get: id => records.get(id),
                put: record => { records.set(record.id, record); },
                list: () => [...records.values()],
            },
            activity: { isBusy: async () => false, lastActivity: async () => 0 },
            maxSandboxes: () => 3,
            git: async () => { throw new Error('API rate limit exceeded for user ID 12345'); },
        });
        const created = await failing.acquire({ repos: [{ url: 'https://github.com/example/repo.git' }] });
        await failing.waitForPrepared(created.id);
        const sandbox = failing.get(created.id)!;
        expect(sandbox.status).toBe('failed');
        expect(sandbox.error).toContain("GitHub's request limit");
        expect(sandbox.error).not.toContain('12345');
    });

    it('makes a worktree from the shared clone and runs onPrepared before ready', async () => {
        const sandbox = await ready();
        expect(sandbox.status).toBe('ready');
        expect(prepared).toEqual([sandbox.id]);
        expect(sandbox.rootPath).toBe(path.join(tmp, 'data', 'sandboxes', sandbox.id));
        expect(fs.readFileSync(path.join(sandbox.repos[0].path, 'README.md'), 'utf-8')).toBe('hello');
        expect(git(sandbox.repos[0].path, 'branch', '--show-current').trim()).toBe(sandbox.branch);
        expect(fs.existsSync(path.join(clonePath(manager.sandboxesDir, URL_APP), 'HEAD'))).toBe(true);
    });

    it('checks out only the requested repos and adds an available one on demand, on the sandbox branch', async () => {
        const created = await manager.acquire({ repos: [{ url: URL_APP }], available: [{ url: URL_LIB, setupCommand: 'echo ok' }, { url: URL_APP }], title: 'Fix login' });
        expect(created.available).toEqual([{ url: URL_LIB, name: 'lib', readOnly: false, setupCommand: 'echo ok' }]);
        await manager.waitForPrepared(created.id);
        const sandbox = manager.get(created.id)!;
        expect(sandbox.repos.map(r => r.name)).toEqual(['app']);
        expect(fs.existsSync(path.join(sandbox.rootPath, 'lib'))).toBe(false);

        await expect(manager.addRepo(sandbox.id, 'nope')).rejects.toMatchObject({ status: 404, message: expect.stringContaining('it can add lib') });
        const { sandbox: after, repo, added } = await manager.addRepo(sandbox.id, 'LIB');
        expect(added).toBe(true);
        expect(repo).toMatchObject({ name: 'lib', readOnly: false, path: path.join(sandbox.rootPath, 'lib'), setup: { command: 'echo ok', ok: true } });
        expect(git(repo.path, 'branch', '--show-current').trim()).toBe(sandbox.branch);
        expect(fs.readFileSync(path.join(repo.path, 'README.md'), 'utf-8')).toBe('hello');
        expect(after.repos.map(r => r.name)).toEqual(['app', 'lib']);
        expect(after.available).toBeUndefined();
        expect(manager.get(sandbox.id)!.repos).toHaveLength(2);

        // Asking again, by URL, is a no-op.
        const again = await manager.addRepo(sandbox.id, URL_LIB);
        expect(again.added).toBe(false);
        expect(again.sandbox.repos).toHaveLength(2);
    });

    it('refuses to add a repo before the sandbox is ready', async () => {
        const created = await manager.acquire({ repos: [{ url: URL_APP }], available: [{ url: URL_LIB }] });
        await expect(manager.addRepo(created.id, 'lib')).rejects.toMatchObject({ status: 409 });
        await manager.waitForPrepared(created.id);
        await expect(manager.addRepo('sbmissing', 'lib')).rejects.toMatchObject({ status: 404 });
    });

    /** Adds `lib` to the app remote as a submodule at `vendor/lib`, from `url`. */
    function addSubmodule(url: string): void {
        const work = path.join(tmp, 'app-work');
        git(work, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', url, 'vendor/lib');
        git(work, 'commit', '-q', '-m', 'add lib');
        git(work, 'push', '-q', path.join(tmp, 'app.git'), 'HEAD:main');
    }

    it('inits submodules in a new checkout and again on restore, as a timed step', async () => {
        addSubmodule(path.join(tmp, 'lib.git'));
        const sandbox = await ready();
        expect(sandbox.status).toBe('ready');
        expect(sandbox.startup?.steps.map(step => step.step)).toEqual(['slot', 'clone', 'base', 'worktree', 'submodules', 'finish']);
        expect(sandbox.startup?.steps.find(step => step.step === 'submodules')).toMatchObject({ repo: 'app' });
        expect(sandbox.startup?.steps.find(step => step.step === 'submodules')?.failed).toBeUndefined();
        expect(fs.readFileSync(path.join(sandbox.repos[0].path, 'vendor', 'lib', 'README.md'), 'utf-8')).toBe('hello');

        await manager.release(sandbox.id, { park: 'always' });
        const restored = await manager.restore(sandbox.id);
        expect(restored.status).toBe('ready');
        expect(fs.readFileSync(path.join(sandbox.repos[0].path, 'vendor', 'lib', 'README.md'), 'utf-8')).toBe('hello');
    });

    it('keeps the sandbox ready when submodule init fails, marking only that step failed', async () => {
        const gone = path.join(tmp, 'gone.git');
        fs.cpSync(path.join(tmp, 'lib.git'), gone, { recursive: true });
        addSubmodule(gone);
        fs.rmSync(gone, { recursive: true, force: true });
        const sandbox = await ready();
        expect(sandbox.status).toBe('ready');
        expect(sandbox.startup?.steps.find(step => step.step === 'submodules')).toMatchObject({ repo: 'app', failed: true });
        expect(fs.readFileSync(path.join(sandbox.repos[0].path, 'README.md'), 'utf-8')).toBe('hello');
    });

    it('marks the sandbox failed when onPrepared throws', async () => {
        failPrepare = true;
        const sandbox = await ready();
        expect(sandbox.status).toBe('failed');
        expect(sandbox.error).toBe('workspace refused');
    });

    it('refuses bad requests and enforces the overall cap', async () => {
        await expect(manager.acquire({ repos: [{ url: '/local/path' }] })).rejects.toBeInstanceOf(SandboxError);
        await expect(manager.acquire({ repos: [{ url: URL_APP, baseRef: '-x' }] })).rejects.toThrow('baseRef must not start with "-"');
        for (let i = 0; i < 3; i++) {await ready(`t${i}`);}
        await expect(manager.acquire({ repos: [{ url: URL_APP }] })).rejects.toMatchObject({ status: 429 });
    });

    it('releases only when not busy, then calls onRemoved and keeps a removed record', async () => {
        const sandbox = await ready();
        busy = true;
        await expect(manager.release(sandbox.id)).rejects.toMatchObject({ status: 409 });
        busy = false;
        const removed = await manager.release(sandbox.id);
        expect(removed.status).toBe('removed');
        expect(removedHook).toEqual([sandbox.id]);
        expect(deletedHook).toEqual([sandbox.id]);
        expect(fs.existsSync(sandbox.rootPath)).toBe(false);
        expect(manager.list()).toEqual([]);
        expect(git(clonePath(manager.sandboxesDir, URL_APP), 'branch', '--list', sandbox.branch).trim()).toBe('');
    });

    it('refuses to release uncommitted work without force', async () => {
        const sandbox = await ready();
        fs.writeFileSync(path.join(sandbox.repos[0].path, 'new.txt'), 'x');
        await expect(manager.release(sandbox.id)).rejects.toThrow('uncommitted changes');
        await expect(manager.release(sandbox.id, { force: true })).resolves.toMatchObject({ status: 'removed' });
    });

    it('sweeps idle sandboxes of this server only: removes clean ones, parks dirty ones', async () => {
        const idle = await ready('idle');
        const dirty = await ready('dirty');
        const skipped = await ready('skipped');
        for (const sandbox of [idle, dirty]) {records.set(sandbox.id, { ...sandbox, local: true });}
        fs.writeFileSync(path.join(dirty.repos[0].path, 'new.txt'), 'x');
        now = '2026-12-20T00:00:00.000Z';
        const released = await manager.sweepIdle(7, { localOnly: true });
        expect(manager.get(skipped.id)?.status).toBe('ready');
        expect(released.sort()).toEqual([idle.id, dirty.id].sort());
        expect(manager.get(idle.id)?.status).toBe('removed');
        expect(manager.get(dirty.id)?.status).toBe('parked');

        lastActivity = Date.parse('2026-12-19T00:00:00.000Z');
        expect(await manager.sweepIdle(7)).toEqual([]);
    });

    it('returns the first sandbox for a repeated requestId', async () => {
        const first = await manager.acquire({ repos: [{ url: URL_APP }], requestId: 'start-1' });
        const again = await manager.acquire({ repos: [{ url: URL_APP }], requestId: 'start-1' });
        expect(again.id).toBe(first.id);
        await manager.waitForPrepared(first.id);
        expect(manager.list()).toHaveLength(1);
    });

    it('parks unsaved work on release with park, then restores it', async () => {
        const sandbox = await ready();
        fs.writeFileSync(path.join(sandbox.repos[0].path, 'wip.txt'), 'x');
        const parked = await manager.release(sandbox.id, { park: true });
        expect(parked.status).toBe('parked');
        expect(fs.existsSync(sandbox.rootPath)).toBe(false);
        expect(removedHook).toEqual([sandbox.id]);
        expect(deletedHook).toEqual([]);
        // Parked sandboxes take no slot.
        for (let i = 0; i < 3; i++) {await ready(`t${i}`);}
        await expect(manager.restore(sandbox.id)).rejects.toMatchObject({ status: 429 });
        await manager.release(manager.list().find(r => r.title === 't0')!.id, { force: true });
        const restored = await manager.restore(sandbox.id);
        expect(restored.status).toBe('ready');
        expect(fs.readFileSync(path.join(sandbox.repos[0].path, 'wip.txt'), 'utf-8')).toBe('x');
    });

    it('removes a clean sandbox for good even with park', async () => {
        const sandbox = await ready();
        expect((await manager.release(sandbox.id, { park: true })).status).toBe('removed');
    });

    it("parks even a clean sandbox with park 'always', keeping its branch to restore", async () => {
        const sandbox = await ready();
        const parked = await manager.release(sandbox.id, { park: 'always' });
        expect(parked.status).toBe('parked');
        expect(fs.existsSync(sandbox.rootPath)).toBe(false);
        expect((await manager.restore(sandbox.id)).status).toBe('ready');
        expect(fs.existsSync(sandbox.repos[0].path)).toBe(true);
    });

    it('reports no checkout size once parked or removed, and measures it again on restore', async () => {
        const sandbox = await ready();
        expect(sandbox.sizeBytes).toBeGreaterThan(0);
        expect((await manager.release(sandbox.id, { park: 'always' })).sizeBytes).toBeUndefined();
        expect(manager.get(sandbox.id)?.sizeBytes).toBeUndefined();
        expect((await manager.restore(sandbox.id)).sizeBytes).toBe(sandbox.sizeBytes);
        expect((await manager.release(sandbox.id, { force: true })).sizeBytes).toBeUndefined();
    });

    it('brings a removed sandbox back from its pushed branch, and refuses when the branch is gone', async () => {
        const pushed = await ready('pushed');
        const repo = pushed.repos[0];
        fs.writeFileSync(path.join(repo.path, 'work.txt'), 'kept');
        git(repo.path, 'add', '-A');
        git(repo.path, '-c', 'user.email=t@t', '-c', 'user.name=T', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'work');
        git(repo.path, 'push', '-q', 'origin', `HEAD:refs/heads/${pushed.branch}`);
        expect((await manager.release(pushed.id, { force: true })).status).toBe('removed');
        await expect(manager.restore(pushed.id)).rejects.toMatchObject({ status: 404 });

        const revived = await manager.revive(pushed.id);
        expect(revived.status).toBe('ready');
        expect(fs.readFileSync(path.join(repo.path, 'work.txt'), 'utf-8')).toBe('kept');
        expect(git(repo.path, 'branch', '--show-current').trim()).toBe(pushed.branch);

        const lost = await ready('lost');
        await manager.release(lost.id, { force: true });
        await expect(manager.revive(lost.id)).rejects.toMatchObject({ status: 410 });
        expect(manager.get(lost.id)?.status).toBe('removed');
        expect((await manager.revive(revived.id)).id).toBe(revived.id);
    });

    it('retries an interrupted restore without overwriting work or creating another checkout', async () => {
        const sandbox = await ready();
        await manager.release(sandbox.id, { park: 'always' });
        failPrepare = true;
        await expect(manager.restore(sandbox.id)).rejects.toThrow('workspace refused');
        fs.writeFileSync(path.join(sandbox.repos[0].path, 'retained.txt'), 'keep this');
        failPrepare = false;
        const results = await Promise.all([manager.restore(sandbox.id), manager.restore(sandbox.id)]);
        expect(results.map(result => result.id)).toEqual([sandbox.id, sandbox.id]);
        expect(fs.readFileSync(path.join(sandbox.repos[0].path, 'retained.txt'), 'utf8')).toBe('keep this');
        expect(manager.list()).toHaveLength(1);
        expect(prepared).toEqual([sandbox.id, sandbox.id]);
    });

    it('refuses to reuse a partial restore on another branch without changing its work', async () => {
        const sandbox = await ready();
        await manager.release(sandbox.id, { park: 'always' });
        failPrepare = true;
        await expect(manager.restore(sandbox.id)).rejects.toThrow('workspace refused');
        const repo = sandbox.repos[0];
        git(repo.path, 'branch', '-m', 'unrelated-work');
        fs.writeFileSync(path.join(repo.path, 'retained.txt'), 'keep this');
        failPrepare = false;
        await expect(manager.restore(sandbox.id)).rejects.toThrow('does not match');
        expect(git(repo.path, 'branch', '--show-current').trim()).toBe('unrelated-work');
        expect(fs.readFileSync(path.join(repo.path, 'retained.txt'), 'utf8')).toBe('keep this');
        expect(manager.get(sandbox.id)?.status).toBe('parked');
        expect(prepared).toEqual([sandbox.id]);
    });

    it('moves a removed sandbox folder away at once and deletes it in the background', async () => {
        const sandbox = await ready();
        const trash = path.join(path.dirname(sandbox.rootPath), '.trash');
        await manager.release(sandbox.id, { force: true });
        expect(fs.existsSync(sandbox.rootPath)).toBe(false);
        await manager.settleDeletes();
        expect(fs.readdirSync(trash)).toEqual([]);
    });

    it('rechecks activity just before moving the sandbox', async () => {
        const sandbox = await ready();
        busyChecks = 0;
        busyOnSecondCheck = true;
        await expect(manager.release(sandbox.id, { park: 'always' })).rejects.toThrow('still running');
        expect(manager.get(sandbox.id)?.status).toBe('ready');
        expect(fs.existsSync(sandbox.rootPath)).toBe(true);
        busyOnSecondCheck = false;
        await expect(manager.release(sandbox.id, { park: 'always' })).resolves.toMatchObject({ status: 'parked' });
    });

    it('parks and restores ignored personal files while skipping generated builds', async () => {
        const sandbox = await ready();
        const repo = sandbox.repos[0].path;
        fs.writeFileSync(path.join(repo, '.gitignore'), '.env\nnode_modules/\ntarget/\n*.node\nbuild-info.ts\ncoc-server\n');
        fs.mkdirSync(path.join(repo, 'node_modules'));
        fs.writeFileSync(path.join(repo, 'node_modules', 'generated'), 'generated');
        fs.mkdirSync(path.join(repo, 'target'));
        fs.writeFileSync(path.join(repo, 'target', 'generated'), 'generated');
        fs.writeFileSync(path.join(repo, 'native.node'), 'compiled');
        fs.writeFileSync(path.join(repo, 'coc-server'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1]));
        fs.writeFileSync(path.join(repo, 'build-info.ts'), 'build metadata');
        fs.writeFileSync(path.join(repo, '.env'), 'secret', { mode: 0o640 });
        fs.chmodSync(path.join(repo, '.env'), 0o640);
        fs.symlinkSync('.env', path.join(repo, 'env-link'));
        fs.appendFileSync(path.join(repo, '.gitignore'), 'env-link\n');
        const backup = path.join(tmp, 'data', 'sandbox-local-files', sandbox.id);

        await manager.release(sandbox.id, { park: 'always' });
        if (process.platform !== 'win32') {
            expect(fs.statSync(backup).mode & 0o777).toBe(0o700);
            expect(fs.statSync(path.join(backup, 'files', 'app', '.env')).mode & 0o777).toBe(0o600);
        }
        expect(fs.existsSync(path.join(backup, 'files', 'app', 'native.node'))).toBe(false);
        expect(fs.existsSync(path.join(backup, 'files', 'app', 'coc-server'))).toBe(false);
        await manager.restore(sandbox.id);
        expect(fs.readFileSync(path.join(repo, '.env'), 'utf8')).toBe('secret');
        if (process.platform !== 'win32') {expect(fs.statSync(path.join(repo, '.env')).mode & 0o777).toBe(0o640);}
        expect(fs.readFileSync(path.join(repo, 'build-info.ts'), 'utf8')).toBe('build metadata');
        expect(fs.readlinkSync(path.join(repo, 'env-link'))).toBe('.env');
        expect(fs.existsSync(path.join(repo, 'native.node'))).toBe(false);
        expect(fs.existsSync(backup)).toBe(false);
    });

    it('parks and restores through a symlinked sandbox parent without parking a clean sandbox', async () => {
        const sandbox = await ready();
        const actualParent = path.dirname(sandbox.rootPath);
        const aliasParent = path.join(tmp, 'sandbox-parent-alias');
        fs.symlinkSync(actualParent, aliasParent, process.platform === 'win32' ? 'junction' : 'dir');
        const aliasRoot = path.join(aliasParent, path.basename(sandbox.rootPath));
        records.set(sandbox.id, { ...sandbox, rootPath: aliasRoot });
        const repo = sandbox.repos[0].path;
        fs.appendFileSync(path.join(repo, '.gitignore'), '.env\nalias-link\n');
        fs.writeFileSync(path.join(repo, '.env'), 'saved through alias');
        fs.symlinkSync('.env', path.join(repo, 'alias-link'));

        await expect(manager.release(sandbox.id, { park: true })).resolves.toMatchObject({ status: 'parked' });
        await manager.restore(sandbox.id);
        expect(fs.readFileSync(path.join(repo, '.env'), 'utf8')).toBe('saved through alias');
        expect(fs.readlinkSync(path.join(repo, 'alias-link'))).toBe('.env');

        const clean = await ready('Clean via alias');
        const cleanAlias = path.join(aliasParent, path.basename(clean.rootPath));
        records.set(clean.id, { ...clean, rootPath: cleanAlias });
        await expect(manager.release(clean.id, { park: true })).resolves.toMatchObject({ status: 'removed' });
        expect(fs.existsSync(clean.rootPath)).toBe(false);
    });

    it.runIf(engine === 'node')('keeps the sandbox when a worktree resolves outside its root', async () => {
        const sandbox = await ready();
        const outside = path.join(tmp, 'outside-worktree');
        fs.mkdirSync(outside);
        fs.writeFileSync(path.join(outside, 'secret'), 'must not be scanned as sandbox data');
        const worktrees = vi.spyOn(manager, 'worktrees').mockResolvedValue([{ dir: outside }]);
        await expect(manager.release(sandbox.id, { park: true })).rejects.toThrow('could not be saved');
        expect(manager.get(sandbox.id)?.status).toBe('ready');
        expect(fs.existsSync(sandbox.rootPath)).toBe(true);
        expect(fs.existsSync(path.join(tmp, 'data', 'sandbox-local-files', sandbox.id))).toBe(false);
        expect(fs.readFileSync(path.join(outside, 'secret'), 'utf8')).toBe('must not be scanned as sandbox data');
        worktrees.mockRestore();
    });

    it('releases a ready sandbox whose folder was deleted', async () => {
        const sandbox = await ready();
        fs.rmSync(sandbox.rootPath, { recursive: true, force: true });
        const gitRunner: SandboxGitRunner = async () => { throw new Error('Git should not run'); };
        for (const verify of [false, true]) {
            await expect(saveSandboxLocalFiles(path.join(tmp, 'data'), sandbox, [], gitRunner, verify)).resolves.toBe(0);
        }
        await expect(manager.release(sandbox.id, { park: true })).resolves.toMatchObject({ status: 'removed' });
    });

    it('does not treat an existing non-directory or dangling root as missing', async () => {
        const sandbox = await ready();
        const root = path.join(tmp, 'not-a-directory');
        fs.writeFileSync(root, 'file');
        const gitRunner: SandboxGitRunner = async () => '';
        await expect(saveSandboxLocalFiles(path.join(tmp, 'data'), { ...sandbox, rootPath: root }, [], gitRunner)).rejects.toThrow();
        fs.unlinkSync(root);
        fs.symlinkSync(path.join(tmp, 'missing-target'), root, process.platform === 'win32' ? 'junction' : 'dir');
        await expect(saveSandboxLocalFiles(path.join(tmp, 'data'), { ...sandbox, rootPath: root }, [], gitRunner)).rejects.toThrow();
    });

    it.runIf(engine === 'node')('skips a missing worktree without skipping existing checkout files', async () => {
        const sandbox = await ready();
        const repo = sandbox.repos[0].path;
        fs.writeFileSync(path.join(repo, '.gitignore'), '.env\n');
        fs.writeFileSync(path.join(repo, '.env'), 'saved');
        const original = manager.worktrees.bind(manager);
        const worktrees = vi.spyOn(manager, 'worktrees').mockImplementation(async (record, item) => [
            ...await original(record, item),
            { dir: path.join(sandbox.rootPath, 'deleted-worktree') },
        ]);
        await expect(manager.release(sandbox.id, { park: true })).resolves.toMatchObject({ status: 'parked' });
        worktrees.mockRestore();
        await manager.restore(sandbox.id);
        expect(fs.readFileSync(path.join(repo, '.env'), 'utf8')).toBe('saved');
    });

    it('keeps the sandbox copy when configured ignored files are copied before or after restore', async () => {
        const source = path.join(tmp, 'app-work');
        fs.writeFileSync(path.join(source, '.gitignore'), '.env\n');
        git(source, 'add', '.gitignore');
        git(source, 'commit', '-q', '-m', 'ignore env');
        git(source, 'push', '-q', path.join(tmp, 'app.git'), 'main');
        fs.writeFileSync(path.join(source, '.env'), 'source');
        const copy = { from: source, patterns: ['.env'] };
        const created = await manager.acquire({ repos: [{ url: URL_APP }], title: 'Copy' }, { local: true, copy: [copy] });
        await manager.waitForPrepared(created.id);
        const sandbox = manager.get(created.id)!;
        const env = path.join(sandbox.repos[0].path, '.env');
        expect(fs.readFileSync(env, 'utf8')).toBe('source');
        fs.writeFileSync(env, 'sandbox');
        await manager.release(sandbox.id, { park: 'always' });

        failPrepare = true;
        await expect(manager.restore(sandbox.id)).rejects.toThrow('workspace refused');
        fs.unlinkSync(env);
        if (manager instanceof SandboxManager) {await manager['copyIgnored'](copy, sandbox.repos[0].path, sandbox);}
        expect(fs.existsSync(env)).toBe(false);
        failPrepare = false;
        const restored = await manager.restore(sandbox.id);
        expect(restored.error).toBeUndefined();
        if (manager instanceof SandboxManager) {await manager['copyIgnored'](copy, sandbox.repos[0].path, sandbox);}
        expect(fs.readFileSync(env, 'utf8')).toBe('sandbox');
    });

    it('matches Windows copy paths against WSL manifest paths', () => {
        expect(savedPathOverlaps('app\\.env', 'app/.env', '\\')).toBe(true);
        expect(savedPathOverlaps('app\\config', 'app/config/.env', '\\')).toBe(true);
        expect(savedPathOverlaps('app\\config\\.env', 'app/config', '\\')).toBe(true);
        expect(savedPathOverlaps('app\\config2', 'app/config/.env', '\\')).toBe(false);
    });

    it('keeps a sandbox when an ignored database exceeds the size limit', async () => {
        const sandbox = await ready();
        const repo = sandbox.repos[0].path;
        fs.writeFileSync(path.join(repo, '.gitignore'), 'local.db\n');
        fs.writeFileSync(path.join(repo, 'local.db'), '');
        fs.truncateSync(path.join(repo, 'local.db'), 60 * 1024 * 1024);
        const message = `Sandbox kept: \`${path.join('app', 'local.db')}\` exceeds the backup size limit (size 60 MB; file limit 5 MB). Delete it or move what you need, then close again.`;
        await expect(manager.release(sandbox.id, { park: 'always', automatic: true })).rejects.toThrow(message);
        expect(manager.get(sandbox.id)?.status).toBe('ready');
        expect(manager.get(sandbox.id)?.error).toBe(message);
        expect(fs.statSync(path.join(repo, 'local.db')).size).toBe(60 * 1024 * 1024);
    });

    it('closes after an oversized folder outside the checkout is removed', async () => {
        const sandbox = await ready();
        const folder = path.join(sandbox.rootPath, 'extra-copy');
        fs.mkdirSync(folder);
        const file = path.join(folder, 'large.txt');
        fs.writeFileSync(file, '');
        fs.truncateSync(file, 6 * 1024 * 1024);
        const message = `Sandbox kept: \`${path.join('extra-copy', 'large.txt')}\` exceeds the backup size limit (size 6 MB; file limit 5 MB). Delete it or move what you need, then close again.`;
        await expect(manager.release(sandbox.id, { park: true })).rejects.toThrow(message);
        expect(manager.get(sandbox.id)?.error).toBe(message);
        expect(fs.existsSync(file)).toBe(true);
        fs.rmSync(folder, { recursive: true });
        await expect(manager.release(sandbox.id, { park: true })).resolves.toMatchObject({ status: 'removed' });
    });

    it('keeps a sandbox when ignored files exceed the total limit', async () => {
        const sandbox = await ready();
        const repo = sandbox.repos[0].path;
        fs.writeFileSync(path.join(repo, '.gitignore'), 'local-*.db\n');
        for (let i = 0; i < 11; i++) {
            const file = path.join(repo, `local-${i}.db`);
            fs.writeFileSync(file, '');
            fs.truncateSync(file, 5 * 1024 * 1024);
        }
        const message = `Sandbox kept: \`${path.join('app', 'local-0.db')}\` (5 MB) and \`${path.join('app', 'local-1.db')}\` (5 MB) take the most space in local files; the total exceeds the 50 MB backup limit. Delete unwanted files or move what you need, then close again.`;
        await expect(manager.release(sandbox.id, { park: 'always' })).rejects.toThrow(message);
        expect(manager.get(sandbox.id)?.status).toBe('ready');
        expect(fs.existsSync(path.join(repo, 'local-10.db'))).toBe(true);
    });

    it.runIf(process.platform !== 'win32' && (!process.getuid || process.getuid() !== 0))('names an unreadable local file and its real error', async () => {
        const sandbox = await ready();
        const file = path.join(sandbox.rootPath, 'private.txt');
        fs.writeFileSync(file, 'secret', { mode: 0 });
        try {
            const message = 'Sandbox kept: `private.txt` could not be read (EACCES: permission denied). Fix the error, then close again.';
            await expect(manager.release(sandbox.id, { park: true })).rejects.toThrow(message);
            expect(manager.get(sandbox.id)?.error).toBe(message);
            expect(fs.existsSync(file)).toBe(true);
        } finally {fs.chmodSync(file, 0o600);}
    });

    it('names a changed local file during backup verification', async () => {
        const sandbox = await ready();
        const file = path.join(sandbox.repos[0].path, '.env');
        fs.writeFileSync(path.join(sandbox.repos[0].path, '.gitignore'), '.env\n');
        fs.writeFileSync(file, 'before');
        const original = manager.git.bind(manager);
        let scans = 0;
        vi.spyOn(manager, 'git').mockImplementation(async (args, cwd) => {
            if (args.includes('--ignored') && ++scans === 2) {fs.writeFileSync(file, 'after!');}
            return original(args, cwd);
        });
        const message = `Sandbox kept: \`${path.join('app', '.env')}\` changed during backup. Close again after changes stop.`;
        await expect(manager.release(sandbox.id, { park: 'always' })).rejects.toThrow(message);
        expect(manager.get(sandbox.id)?.error).toBe(message);
        expect(fs.readFileSync(file, 'utf8')).toBe('after!');
    });

    it('names a nested checkout with unsaved changes', async () => {
        addSubmodule(path.join(tmp, 'lib.git'));
        const sandbox = await ready();
        const nested = path.join(sandbox.repos[0].path, 'vendor', 'lib');
        fs.writeFileSync(path.join(nested, 'dirty.txt'), 'unsaved');
        const message = `Sandbox kept: nested or read-only checkout \`${path.join('app', 'vendor', 'lib')}\` has unsaved changes. Save them, then close again.`;
        await expect(manager.release(sandbox.id, { park: 'always' })).rejects.toThrow(message);
        expect(manager.get(sandbox.id)?.error).toBe(message);
        expect(fs.existsSync(path.join(nested, 'dirty.txt'))).toBe(true);
    });

    it('keeps the original sandbox if the private copy fails', async () => {
        const sandbox = await ready();
        const repo = sandbox.repos[0].path;
        fs.writeFileSync(path.join(repo, '.gitignore'), '.env\n');
        fs.writeFileSync(path.join(repo, '.env'), 'secret');
        fs.writeFileSync(path.join(tmp, 'data', 'sandbox-local-files'), 'not a folder');
        await expect(manager.release(sandbox.id, { park: 'always' })).rejects.toThrow('could not be saved');
        expect(manager.get(sandbox.id)?.status).toBe('ready');
        expect(fs.readFileSync(path.join(repo, '.env'), 'utf8')).toBe('secret');
    });

    it('opens a partial restore with conflicts, preserves them across another park, and deletes them on final removal', async () => {
        const sandbox = await ready();
        const repo = sandbox.repos[0].path;
        fs.writeFileSync(path.join(repo, '.gitignore'), '.env\nother.local\n');
        fs.writeFileSync(path.join(repo, '.env'), 'saved');
        fs.writeFileSync(path.join(repo, 'other.local'), 'other');
        await manager.release(sandbox.id, { park: 'always' });
        failPrepare = true;
        await expect(manager.restore(sandbox.id)).rejects.toThrow('workspace refused');
        fs.writeFileSync(path.join(repo, '.env'), 'new');
        fs.unlinkSync(path.join(repo, 'other.local'));
        failPrepare = false;
        const restored = await manager.restore(sandbox.id);
        expect(restored.status).toBe('ready');
        expect(restored.error).toMatch(/not restored/);
        expect(fs.readFileSync(path.join(repo, '.env'), 'utf8')).toBe('new');
        expect(fs.readFileSync(path.join(repo, 'other.local'), 'utf8')).toBe('other');
        const conflicts = path.join(tmp, 'data', 'sandbox-local-files', `${sandbox.id}-conflicts`);
        const batch = fs.readdirSync(conflicts)[0];
        expect(fs.readFileSync(path.join(conflicts, batch, 'files', 'app', '.env'), 'utf8')).toBe('saved');
        expect(fs.existsSync(path.join(conflicts, batch, 'files', 'app', 'other.local'))).toBe(false);
        await manager.release(sandbox.id, { park: 'always' });
        await manager.restore(sandbox.id);
        expect(fs.readFileSync(path.join(conflicts, batch, 'files', 'app', '.env'), 'utf8')).toBe('saved');
        expect(manager.get(sandbox.id)?.error).toMatch(/not restored/);
        await manager.release(sandbox.id, { force: true });
        expect(fs.existsSync(conflicts)).toBe(false);
    });

    it('replaces an interrupted backup with the current checkout', async () => {
        const sandbox = await ready();
        const repo = sandbox.repos[0].path;
        fs.writeFileSync(path.join(repo, '.gitignore'), '.env\n');
        fs.writeFileSync(path.join(repo, '.env'), 'old');
        await manager.release(sandbox.id, { park: 'always' });
        failPrepare = true;
        await expect(manager.restore(sandbox.id)).rejects.toThrow('workspace refused');
        failPrepare = false;
        await manager.restore(sandbox.id);
        const backup = path.join(tmp, 'data', 'sandbox-local-files', sandbox.id);
        fs.mkdirSync(path.join(backup, 'files', 'app'), { recursive: true });
        fs.writeFileSync(path.join(backup, 'manifest.json'), '[]');
        fs.writeFileSync(path.join(backup, 'files', 'app', '.env'), 'stale');
        fs.writeFileSync(path.join(repo, '.env'), 'current');
        await manager.release(sandbox.id, { park: 'always' });
        await manager.restore(sandbox.id);
        expect(fs.readFileSync(path.join(repo, '.env'), 'utf8')).toBe('current');
    });

    it.runIf(process.platform !== 'win32')('skips ignored sockets, FIFOs and generated directories', async () => {
        const sandbox = await ready();
        const repo = sandbox.repos[0].path;
        fs.writeFileSync(path.join(repo, '.gitignore'), '*.sock\n*.fifo\nDerivedData/\n');
        fs.mkdirSync(path.join(repo, 'DerivedData'));
        fs.writeFileSync(path.join(repo, 'DerivedData', 'large'), '');
        fs.truncateSync(path.join(repo, 'DerivedData', 'large'), 60 * 1024 * 1024);
        execFileSync('mkfifo', [path.join(repo, 'stale.fifo')]);
        const server = createServer();
        const socket = path.join(os.tmpdir(), `sandbox-${sandbox.id}.sock`);
        await new Promise<void>((resolve, reject) => server.once('error', reject).listen(socket, resolve));
        fs.renameSync(socket, path.join(repo, 'live.sock'));
        try {
            await manager.release(sandbox.id, { park: 'always' });
            await manager.restore(sandbox.id);
            expect(fs.existsSync(path.join(repo, 'stale.fifo'))).toBe(false);
            expect(fs.existsSync(path.join(repo, 'live.sock'))).toBe(false);
            expect(fs.existsSync(path.join(repo, 'DerivedData'))).toBe(false);
        } finally {
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });

    it('waits an hour after an automatic file refusal unless chat activity resumes', async () => {
        const sandbox = await ready();
        const repo = sandbox.repos[0].path;
        const db = path.join(repo, 'local.db');
        fs.writeFileSync(path.join(repo, '.gitignore'), 'local.db\n');
        fs.writeFileSync(db, '');
        fs.truncateSync(db, 60 * 1024 * 1024);
        await expect(manager.release(sandbox.id, { park: 'always', automatic: true })).rejects.toThrow('size limit');
        fs.truncateSync(db, 1);
        await expect(manager.release(sandbox.id, { park: 'always', automatic: true })).rejects.toThrow('checked again later');
        lastActivity = Date.parse(now) + 1;
        await manager.release(sandbox.id, { park: 'always', automatic: true });
        await manager.restore(sandbox.id);
        lastActivity = Number.POSITIVE_INFINITY;
        fs.truncateSync(db, 60 * 1024 * 1024);
        await expect(manager.release(sandbox.id, { park: 'always', automatic: true })).rejects.toThrow('size limit');
        fs.truncateSync(db, 1);
        lastActivity = Date.parse(now) + 2;
        await expect(manager.release(sandbox.id, { park: 'always', automatic: true })).resolves.toMatchObject({ status: 'parked' });
        await manager.restore(sandbox.id);
        fs.truncateSync(db, 60 * 1024 * 1024);
        await expect(manager.release(sandbox.id, { park: 'always', automatic: true })).rejects.toThrow('size limit');
        fs.truncateSync(db, 1);
        now = new Date(Date.parse(now) + 60 * 60 * 1000).toISOString();
        await expect(manager.release(sandbox.id, { park: 'always', automatic: true })).resolves.toMatchObject({ status: 'parked' });
    });

    it('deletes saved files when a parked sandbox is removed for good', async () => {
        const sandbox = await ready();
        const repo = sandbox.repos[0].path;
        fs.writeFileSync(path.join(repo, '.gitignore'), '.env\n');
        fs.writeFileSync(path.join(repo, '.env'), 'saved');
        await manager.release(sandbox.id, { park: 'always' });
        const backup = path.join(tmp, 'data', 'sandbox-local-files', sandbox.id);
        expect(fs.existsSync(backup)).toBe(true);
        await manager.release(sandbox.id, { force: true });
        expect(fs.existsSync(backup)).toBe(false);
    });

    it.runIf(engine === 'node').each(['EBUSY', 'EPERM', 'EXDEV', 'EIO'])('keeps checkouts and registrations intact when the root move fails with %s', async code => {
        const sandbox = await ready();
        const repo = sandbox.repos[0];
        const clone = clonePath(manager.sandboxesDir, repo.url);
        const worktrees = git(clone, 'worktree', 'list', '--porcelain');
        fs.writeFileSync(path.join(repo.path, 'retained.txt'), 'unsaved work');
        const rename = vi.spyOn(fs.promises, 'rename').mockRejectedValue(Object.assign(new Error(`${code}: root move failed`), { code }));

        await expect(manager.release(sandbox.id, { force: true })).rejects.toMatchObject({
            status: 409, message: expect.stringContaining(code),
        });
        expect(manager.get(sandbox.id)).toEqual(sandbox);
        expect(removedHook).toEqual([]);
        expect(fs.readFileSync(path.join(repo.path, 'retained.txt'), 'utf8')).toBe('unsaved work');
        expect(git(clone, 'worktree', 'list', '--porcelain')).toBe(worktrees);
        expect(git(repo.path, 'branch', '--show-current').trim()).toBe(sandbox.branch);

        rename.mockRestore();
        await expect(manager.release(sandbox.id, { park: 'always' })).resolves.toMatchObject({ status: 'parked' });
        await manager.restore(sandbox.id);
        expect(fs.readFileSync(path.join(repo.path, 'retained.txt'), 'utf8')).toBe('unsaved work');
    });

    it.runIf(process.platform === 'win32')('refuses a real process cwd lock without deleting any checkout contents', async () => {
        const sandbox = await ready();
        const child = spawn(process.execPath, ['-e', 'process.stdout.write("ready"); setInterval(() => {}, 1000)'], {
            cwd: sandbox.rootPath, stdio: ['ignore', 'pipe', 'pipe'],
        });
        try {
            await once(child.stdout!, 'data');
            await expect(manager.release(sandbox.id, { park: 'always' })).rejects.toThrow('current directory');
            expect(manager.get(sandbox.id)?.status).toBe('ready');
            expect(git(sandbox.repos[0].path, 'branch', '--show-current').trim()).toBe(sandbox.branch);
            expect(fs.readFileSync(path.join(sandbox.repos[0].path, 'README.md'), 'utf8')).toBe('hello');
        } finally {
            const exited = once(child, 'exit');
            child.kill();
            await exited;
        }
        await expect(manager.release(sandbox.id, { park: 'always' })).resolves.toMatchObject({ status: 'parked' });
    });

    it('enumerates from the shared clone and refuses a surviving checkout with missing Git metadata', async () => {
        const sandbox = await ready();
        const repo = sandbox.repos[0];
        fs.unlinkSync(path.join(repo.path, '.git'));
        const run = vi.spyOn(manager, 'git');

        await expect(manager.release(sandbox.id, { park: 'always' })).rejects.toThrow('missing Git metadata');
        expect(run).toHaveBeenCalledWith(['worktree', 'list', '--porcelain'], clonePath(manager.sandboxesDir, repo.url));
        expect(manager.get(sandbox.id)?.status).toBe('ready');
        expect(fs.readFileSync(path.join(repo.path, 'README.md'), 'utf8')).toBe('hello');
        expect(git(clonePath(manager.sandboxesDir, repo.url), 'rev-parse', sandbox.branch).trim()).not.toBe('');
    });

    it('does not count a nested worktree directory as uncommitted work', async () => {
        const sandbox = await ready();
        const repo = sandbox.repos[0];
        const nestedPath = path.join(repo.path, 'nested');
        const nestedBranch = `${sandbox.branch}-nested`;
        git(repo.path, 'worktree', 'add', '-q', '-b', nestedBranch, nestedPath);

        try {
            const work = await manager.worktreeWork(sandbox, repo, { lookupMerged: false });
            expect(work).toHaveLength(2);
            expect(work.every(entry => !entry.uncommitted)).toBe(true);
        } finally {
            git(clonePath(manager.sandboxesDir, repo.url), 'worktree', 'remove', '--force', nestedPath);
            git(clonePath(manager.sandboxesDir, repo.url), 'branch', '-D', nestedBranch);
        }
    });

    it('preserves both repositories and another sandbox sharing the clone when the folder cannot be moved', async () => {
        const created = await manager.acquire({ repos: [{ url: URL_APP }, { url: URL_LIB }] });
        await manager.waitForPrepared(created.id);
        const sandbox = manager.get(created.id)!;
        const other = await ready('Unrelated work');
        fs.writeFileSync(path.join(other.repos[0].path, 'unrelated.txt'), 'keep');
        expect(await manager.worktrees(sandbox, sandbox.repos[0])).toHaveLength(1);
        fs.writeFileSync(path.join(manager.sandboxesDir, '.trash'), 'not a folder');

        await expect(manager.release(sandbox.id, { park: 'always' })).rejects.toMatchObject({
            status: 409, message: expect.stringMatching(/^Cannot move sandbox ".*" for cleanup: EEXIST: file already exists, mkdir '/),
        });
        expect(manager.get(sandbox.id)).toEqual(sandbox);
        for (const repo of sandbox.repos) {
            expect(git(repo.path, 'branch', '--show-current').trim()).toBe(sandbox.branch);
        }
        expect(manager.get(other.id)).toEqual(other);
        expect(git(other.repos[0].path, 'branch', '--show-current').trim()).toBe(other.branch);
        expect(fs.readFileSync(path.join(other.repos[0].path, 'unrelated.txt'), 'utf8')).toBe('keep');
    });

    it('leaves a recoverable parked record and all branches when post-move Git cleanup fails', async () => {
        const sandbox = await ready();
        fs.writeFileSync(path.join(sandbox.repos[0].path, 'retained.txt'), 'snapshot me');
        const run = manager.git;
        const failure = vi.spyOn(manager, 'git').mockImplementation(async (args, cwd, opts) => {
            if (args[0] === 'worktree' && args[1] === 'prune') {throw new Error('prune refused');}
            return run(args, cwd, opts);
        });

        await expect(manager.release(sandbox.id, { park: 'always' })).rejects.toThrow('prune refused');
        expect(manager.get(sandbox.id)).toMatchObject({ status: 'parked', error: expect.stringContaining('branches kept') });
        expect(manager.get(sandbox.id)?.sizeBytes).toBeUndefined();
        expect(fs.existsSync(sandbox.rootPath)).toBe(false);
        expect(removedHook).toEqual([]);
        failure.mockRestore();
        await manager.restore(sandbox.id);
        expect(fs.readFileSync(path.join(sandbox.repos[0].path, 'retained.txt'), 'utf8')).toBe('snapshot me');
        expect(manager.get(sandbox.id)?.error).toBeUndefined();
    });

    it('retains the branch and a parked checkpoint when the host removal hook fails', async () => {
        const sandbox = await ready();
        failRemove = true;
        await expect(manager.release(sandbox.id)).rejects.toThrow('workspace removal refused');
        expect(manager.get(sandbox.id)).toMatchObject({ status: 'parked', error: expect.stringContaining('workspace removal refused') });
        expect(fs.existsSync(sandbox.rootPath)).toBe(false);
        expect(git(clonePath(manager.sandboxesDir, URL_APP), 'rev-parse', sandbox.branch).trim()).not.toBe('');
        failRemove = false;
        await expect(manager.restore(sandbox.id)).resolves.toMatchObject({ status: 'ready' });
        expect(manager.get(sandbox.id)?.error).toBeUndefined();
    });

    it.runIf(engine === 'node')('reports background trash deletion errors without restoring a ready lifecycle state', async () => {
        const sandbox = await ready();
        const rm = vi.spyOn(fs.promises, 'rm').mockRejectedValue(Object.assign(new Error('EBUSY: trash locked'), { code: 'EBUSY' }));
        await manager.release(sandbox.id, { park: 'always' });
        await manager.settleDeletes();
        expect(manager.get(sandbox.id)).toMatchObject({ status: 'parked', error: expect.stringContaining('EBUSY: trash locked') });
        expect(rm).toHaveBeenCalledWith(expect.stringContaining('.trash'), expect.objectContaining({ maxRetries: 3 }));
        rm.mockRestore();
        const unrelated = path.join(manager.sandboxesDir, '.trash', 'unrelated');
        fs.mkdirSync(unrelated);
        await manager.recover();
        await manager.settleDeletes();
        expect(fs.readdirSync(path.join(manager.sandboxesDir, '.trash'))).toEqual(['unrelated']);
        expect(manager.get(sandbox.id)?.error).toBeUndefined();
    });

    it('clears a trash deletion error once a later try succeeds', async () => {
        const sandbox = await ready();
        await manager.release(sandbox.id, { park: 'always' });
        await manager.settleDeletes();
        const trash = path.join(manager.sandboxesDir, '.trash', `${sandbox.id}-1`);
        fs.mkdirSync(trash);
        records.set(sandbox.id, { ...records.get(sandbox.id)!, error: `Sandbox trash cleanup failed at "${trash}": EBUSY` });
        await manager.recover();
        await manager.settleDeletes();
        expect(fs.existsSync(trash)).toBe(false);
        expect(manager.get(sandbox.id)?.error).toBeUndefined();
    });

    it('keeps the commits of a detached worktree on a branch of their own when parking', async () => {
        const sandbox = await ready();
        const repo = sandbox.repos[0];
        const extra = path.join(sandbox.rootPath, 'extra');
        git(repo.path, 'worktree', 'add', '-q', '--detach', extra, 'HEAD');
        fs.writeFileSync(path.join(extra, 'loose.txt'), 'only here');

        const parked = await manager.release(sandbox.id, { park: 'always' });
        const [branch] = parked.keptBranches!;
        expect(parked.keptBranches).toHaveLength(1);
        expect(branch).toMatch(new RegExp(`^${sandbox.branch}-detached-`));
        expect(fs.existsSync(sandbox.rootPath)).toBe(false);
        expect(git(clonePath(manager.sandboxesDir, repo.url), 'show', `${branch}:loose.txt`)).toBe('only here');
    });

    it('keeps the folder and the ready record when the snapshot cannot be committed', async () => {
        const sandbox = await ready();
        const repo = sandbox.repos[0];
        fs.writeFileSync(path.join(repo.path, 'unsaved.txt'), 'work');
        const run = manager.git;
        vi.spyOn(manager, 'git').mockImplementation(async (args, cwd, opts) => {
            if (args.includes('commit')) {throw new Error('index.lock exists');}
            return run(args, cwd, opts);
        });

        for (const options of [{ park: 'always' as const }, { park: true, force: true }]) {
            await expect(manager.release(sandbox.id, options)).rejects.toThrow('index.lock exists');
        }
        expect(manager.get(sandbox.id)).toEqual(sandbox);
        expect(fs.readFileSync(path.join(repo.path, 'unsaved.txt'), 'utf8')).toBe('work');
        expect(removedHook).toEqual([]);
    });

    it('keeps a file that sits beside a worktree a chat added in an untracked folder', async () => {
        const sandbox = await ready();
        const repo = sandbox.repos[0];
        git(repo.path, 'worktree', 'add', '-q', '-b', 'side', path.join(repo.path, 'scratch', 'side'), 'HEAD');
        await expect(manager.worktreeWork(sandbox, repo)).resolves.toMatchObject([{ uncommitted: false }, { uncommitted: false }]);
        fs.writeFileSync(path.join(repo.path, 'scratch', 'notes.txt'), 'only here');

        await expect(manager.release(sandbox.id)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('uncommitted changes') });
        await expect(manager.release(sandbox.id, { park: true, force: true })).resolves.toMatchObject({ status: 'parked' });
        expect(git(clonePath(manager.sandboxesDir, repo.url), 'show', `${sandbox.branch}:scratch/notes.txt`)).toBe('only here');
    });

    // Really broken checkouts, not a faked Git error: on Windows Git spells the
    // folder its own way (forward slashes, long names), and so does the check.
    it.each([
        ['a damaged index', (gitDir: string, _checkout: string) => fs.writeFileSync(path.join(gitDir, 'index'), 'not an index')],
        ['a .git file that points nowhere', (_gitDir: string, checkout: string) => {
            // Git hides .git on Windows, and a hidden file can be deleted but not overwritten.
            fs.rmSync(path.join(checkout, '.git'));
            fs.writeFileSync(path.join(checkout, '.git'), 'gitdir: nowhere\n');
        }],
    ])('does not remove or sweep a checkout Git cannot read: %s', async (_name, damage) => {
        const sandbox = await ready();
        const repo = sandbox.repos[0];
        fs.writeFileSync(path.join(repo.path, 'unsaved.txt'), 'work');
        damage(git(repo.path, 'rev-parse', '--absolute-git-dir').trim(), repo.path);

        await expect(manager.release(sandbox.id)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('uncommitted changes') });
        await expect(manager.release(sandbox.id, { park: true, force: true })).rejects.toThrow();
        now = '2026-12-20T00:00:00.000Z';
        expect(await manager.sweepIdle(7)).toEqual([]);
        await manager.settleDeletes();
        expect(manager.get(sandbox.id)?.status).toBe('ready');
        expect(fs.readFileSync(path.join(repo.path, 'README.md'), 'utf8')).toBe('hello');
        expect(fs.readFileSync(path.join(repo.path, 'unsaved.txt'), 'utf8')).toBe('work');
        expect(removedHook).toEqual([]);
    });

    it('removes a parked sandbox and its branch only after its 30 days, and leaves others alone', async () => {
        const old = await ready('Old');
        const recent = await ready('Recent');
        const clone = clonePath(manager.sandboxesDir, URL_APP);
        await manager.release(old.id, { park: 'always' });
        now = '2026-12-20T00:00:00.000Z';
        await manager.release(recent.id, { park: 'always' });
        expect(await manager.sweepIdle(7)).toEqual([]);

        now = '2027-01-02T00:00:00.000Z';
        expect(await manager.sweepIdle(7)).toEqual([old.id]);
        expect(manager.get(old.id)?.status).toBe('removed');
        expect(git(clone, 'branch', '--list', old.branch).trim()).toBe('');
        expect(manager.get(recent.id)?.status).toBe('parked');
        expect(git(clone, 'branch', '--list', recent.branch).trim()).toBe(recent.branch);
        await expect(manager.restore(recent.id)).resolves.toMatchObject({ status: 'ready' });
    });

    it.skipIf(process.platform === 'win32')('never deletes through a link out of the sandbox', async () => {
        const sandbox = await ready();
        const outside = path.join(tmp, 'outside');
        fs.mkdirSync(outside);
        fs.writeFileSync(path.join(outside, 'mine.txt'), 'keep');
        fs.symlinkSync(outside, path.join(sandbox.repos[0].path, 'link'));
        await manager.release(sandbox.id, { force: true });
        await manager.settleDeletes();
        expect(fs.existsSync(sandbox.rootPath)).toBe(false);
        expect(fs.readFileSync(path.join(outside, 'mine.txt'), 'utf8')).toBe('keep');
    });

    it('fails sandboxes a previous run left preparing', async () => {
        const stale: SandboxInfo = { id: 'sbold', title: 'old', status: 'preparing', workspaceId: 'sandbox-sbold', rootPath: path.join(manager.sandboxesDir, 'sbold'), branch: 'coc/old-1', repos: [], createdAt: now, updatedAt: now };
        records.set(stale.id, stale);
        fs.mkdirSync(stale.rootPath, { recursive: true });
        await manager.recover();
        expect(manager.get('sbold')).toMatchObject({ status: 'failed' });
        expect(fs.existsSync(stale.rootPath)).toBe(false);
    });

    it('drops shared clones no sandbox has used for 30 days', async () => {
        const sandbox = await ready();
        await manager.release(sandbox.id);
        const clone = clonePath(manager.sandboxesDir, URL_APP);
        now = '2026-12-10T00:00:00.000Z';
        await manager.sweepIdle(7);
        expect(fs.existsSync(clone)).toBe(true);
        now = '2027-01-15T00:00:00.000Z';
        await manager.sweepIdle(7);
        expect(fs.existsSync(clone)).toBe(false);
    });
});

describe.each(ENGINES)('SandboxManager status and sign-ins (%s)', (engine, openManager) => {
    let tmp: string;

    beforeEach(() => {
        tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-status-')));
    });
    afterEach(() => {
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('sends the host sign-in header on clone and fetch only, and reports status', async () => {
        const remote = makeRemote(tmp);
        const records = new Map<string, SandboxInfo>();
        const envs: Array<{ args: string[]; env?: Record<string, string> }> = [];
        const manager = openManager({
            dataDir: path.join(tmp, 'data'),
            records: { get: id => records.get(id), put: r => { records.set(r.id, r); }, list: () => [...records.values()] },
            activity: { isBusy: async () => false, lastActivity: async () => 0 },
            maxSandboxes: () => 1,
            git: async (args, cwd, opts) => {
                envs.push({ args, env: opts?.env });
                return execFileSync('git', ['-C', cwd, ...args.map(a => (a === URL_APP ? remote : a === URL_LIB ? libRemote : a))], { encoding: 'utf-8' });
            },
            credentials: {
                headerFor: async host => (host === 'git.example.test' ? 'Authorization: Bearer t0k' : undefined),
                check: async host => ({ host, ok: host !== 'dev.azure.com', how: host === 'dev.azure.com' ? 'az' : 'git' }),
            },
            authHosts: ['dev.azure.com'],
        });
        const sandbox = await manager.acquire({ repos: [{ url: URL_APP }] });
        await manager.waitForPrepared(sandbox.id);
        const network = envs.filter(call => call.args[0] === 'clone' || call.args[0] === 'fetch');
        expect(network.length).toBeGreaterThan(0);
        for (const call of network) {
            expect(call.env).toEqual({
                GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'http.https://git.example.test/.extraheader', GIT_CONFIG_VALUE_0: 'Authorization: Bearer t0k',
                GIT_CONFIG_KEY_1: 'credential.https://git.example.test.helper', GIT_CONFIG_VALUE_1: '', GIT_ASKPASS: '',
                // The Rust engine reads git's lock messages on fetch, so it asks for English.
                ...(engine === 'rust' && call.args[0] === 'fetch' ? { LC_ALL: 'C' } : {}),
            });
        }
        expect(envs.filter(call => call.args[0] === 'worktree').every(call => !call.env)).toBe(true);

        const status = await manager.status(true);
        expect(status).toMatchObject({
            version: 1,
            state: 'full',
            capacity: { max: 1, active: 1, preparing: 0, parked: 0 },
            perRepo: { default: 5, usage: [{ repo: 'git.example.test/acme/app', active: 1, limit: 5 }] },
            cachedRepos: [{ repo: 'git.example.test/acme/app' }],
            auth: [{ host: 'dev.azure.com', ok: false, how: 'az' }, { host: 'git.example.test', ok: true, how: 'git' }],
        });
        expect(status.disk.cacheBytes).toBeGreaterThan(0);
        expect(status.cachedRepos[0].lastFetchAt).toBeTruthy();
        expect((await manager.status(false)).state).toBe('hosting-off');
    });

    it('clones an Azure DevOps _optimized URL by its plain _git URL, with the sign-in header', async () => {
        const remote = makeRemote(tmp);
        const optimized = 'https://msazure.visualstudio.com/DefaultCollection/One/_git/_optimized/Storage-XStore';
        const plain = 'https://msazure.visualstudio.com/DefaultCollection/One/_git/Storage-XStore';
        const records = new Map<string, SandboxInfo>();
        const calls: Array<{ args: string[]; env?: Record<string, string> }> = [];
        const headerUrls: Array<string | undefined> = [];
        const manager = openManager({
            dataDir: path.join(tmp, 'data'),
            records: { get: id => records.get(id), put: r => { records.set(r.id, r); }, list: () => [...records.values()] },
            activity: { isBusy: async () => false, lastActivity: async () => 0 },
            maxSandboxes: () => 1,
            git: async (args, cwd, opts) => {
                calls.push({ args, env: opts?.env });
                return execFileSync('git', ['-C', cwd, ...args.map(a => (a === plain ? remote : a))], { encoding: 'utf-8' });
            },
            credentials: {
                headerFor: async (host, url) => { headerUrls.push(url); return host === 'msazure.visualstudio.com' ? 'Authorization: Bearer az' : undefined; },
                check: async host => ({ host, ok: true, how: 'az' }),
            },
        });
        const sandbox = await manager.acquire({ repos: [{ url: optimized }] });
        await manager.waitForPrepared(sandbox.id);
        const record = records.get(sandbox.id);
        expect(record?.status).toBe('ready');
        const clone = calls.find(call => call.args[0] === 'clone');
        expect(clone?.args).toContain(plain);
        expect(clone?.args.join(' ')).not.toContain('_optimized');
        expect(clone?.env?.GIT_CONFIG_VALUE_0).toBe('Authorization: Bearer az');
        expect(headerUrls.every(url => url === plain)).toBe(true);
        expect(clonePath(manager.sandboxesDir, optimized)).toBe(clonePath(manager.sandboxesDir, plain));
    });
});

describe.each(ENGINES)('SandboxManager host load (%s)', (_engine, openManager) => {
    let tmp: string;

    beforeEach(() => {
        tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-load-')));
    });
    afterEach(() => {
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    function managerWith(statuses: Array<SandboxInfo['status']>, busyIds: string[], options: { maxBusy?: number; minAvailableMemBytes?: number; cpus?: number } = {}) {
        const now = new Date().toISOString();
        const records = new Map<string, SandboxInfo>(statuses.map((status, i) => [`sb${i}`, {
            id: `sb${i}`, title: `t${i}`, status, workspaceId: `sandbox-sb${i}`, rootPath: path.join(tmp, `sb${i}`), branch: `coc/t-${i}`, repos: [], createdAt: now, updatedAt: now,
        }]));
        return openManager({
            dataDir: path.join(tmp, 'data'),
            records: { get: id => records.get(id), put: r => { records.set(r.id, r); }, list: () => [...records.values()] },
            activity: { isBusy: async sandbox => busyIds.includes(sandbox.id), lastActivity: async () => 0 },
            maxSandboxes: () => 10,
            ...(options.maxBusy !== undefined ? { maxBusy: () => options.maxBusy! } : {}),
            ...(options.minAvailableMemBytes !== undefined ? { minAvailableMemBytes: () => options.minAvailableMemBytes! } : {}),
            machine: () => ({ cpus: options.cpus ?? 2, loadAvg1m: 11.6, totalMemBytes: 7 * 1024 ** 3, availableMemBytes: 1024 ** 3 }),
        });
    }

    it('counts preparing sandboxes and ready ones with a running chat as busy; idle, failed and parked ones are not', async () => {
        const manager = managerWith(['preparing', 'ready', 'ready', 'failed', 'parked'], ['sb1', 'sb3', 'sb4'], { minAvailableMemBytes: 2 * 1024 ** 3 });
        expect((await manager.status(true)).host).toEqual({
            cpus: 2, loadAvg1m: 11.6, totalMemBytes: 7 * 1024 ** 3, availableMemBytes: 1024 ** 3,
            busySandboxes: 2, maxBusy: 1, minAvailableMemBytes: 2 * 1024 ** 3,
        });
    });

    it('defaults maxBusy to half the CPUs (at least 1) and honours a configured limit', async () => {
        expect((await managerWith([], [], { cpus: 1 }).status(true)).host).toMatchObject({ maxBusy: 1, busySandboxes: 0, minAvailableMemBytes: 0 });
        expect((await managerWith([], [], { cpus: 16 }).status(true)).host?.maxBusy).toBe(8);
        expect((await managerWith([], [], { cpus: 16, maxBusy: 3 }).status(true)).host?.maxBusy).toBe(3);
    });

    it('reads this machine, leaving out available memory on macOS', () => {
        const linux = readMachineLoad('linux');
        expect(linux.cpus).toBeGreaterThan(0);
        expect(linux.totalMemBytes).toBeGreaterThan(0);
        expect(linux.availableMemBytes).toBeGreaterThan(0);
        expect(readMachineLoad('darwin')).not.toHaveProperty('availableMemBytes');
    });
});

describe('clonePath', () => {
    let tmp: string;
    beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clone-path-')); });
    afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

    it('keeps using a clone made at the old <host>/<path>.git place', () => {
        const legacy = path.join(tmp, 'repos', 'git.example.test', 'acme', 'app.git');
        fs.mkdirSync(legacy, { recursive: true });
        fs.writeFileSync(path.join(legacy, 'HEAD'), 'ref: refs/heads/main\n');
        expect(clonePath(tmp, URL_APP)).toBe(legacy);
    });
});
