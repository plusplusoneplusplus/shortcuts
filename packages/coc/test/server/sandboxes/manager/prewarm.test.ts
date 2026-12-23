/**
 * Prewarmed spare checkouts: one set-up spare per used repo, taken by the next
 * sandbox for that repo and reset hard onto the latest origin commit.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import type { SandboxInfo } from '@plusplusoneplusplus/coc-shared/coc';
import { ENGINES } from './engines';
import { type SandboxEngine, type SandboxGitRunner } from '../../../../src/server/sandboxes/sandbox-manager';

const URL_APP = 'https://git.example.test/acme/app.git';

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf-8' });
}

describe.each(ENGINES)('SandboxManager prewarming (%s)', (_engine, openManager) => {
    let tmp: string;
    let work: string;
    let records: Map<string, SandboxInfo>;
    let prewarm: boolean;
    let location: string | undefined;
    let prepareLocation: () => Promise<void>;
    let setups: Array<{ command: string; cwd: string }>;
    let now: string;
    let manager: SandboxEngine;

    function commit(file: string, text: string): string {
        fs.writeFileSync(path.join(work, file), text);
        git(work, 'add', '-A');
        git(work, 'commit', '-q', '-m', `edit ${file}`);
        git(work, 'push', '-q', 'origin', 'main');
        return git(work, 'rev-parse', 'HEAD').trim();
    }

    beforeEach(() => {
        tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-prewarm-')));
        const remote = path.join(tmp, 'app.git');
        execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
        work = path.join(tmp, 'work');
        execFileSync('git', ['clone', '-q', remote, work]);
        git(work, 'config', 'user.email', 'test@test.com');
        git(work, 'config', 'user.name', 'Test');
        git(work, 'config', 'commit.gpgsign', 'false');
        git(work, 'checkout', '-q', '-b', 'main');
        fs.writeFileSync(path.join(work, '.gitignore'), 'node_modules/\n');
        commit('README.md', 'hello');
        records = new Map();
        prewarm = true;
        location = undefined;
        prepareLocation = async () => undefined;
        setups = [];
        now = '2026-12-01T00:00:00.000Z';
        const runner: SandboxGitRunner = async (args, cwd) =>
            execFileSync('git', ['-C', cwd, ...args.map(a => (a === URL_APP ? remote : a))], { encoding: 'utf-8' });
        manager = openManager({
            dataDir: path.join(tmp, 'data'),
            records: {
                get: id => records.get(id),
                put: record => { records.set(record.id, record); },
                list: () => [...records.values()],
            },
            activity: { isBusy: async () => false, lastActivity: async () => 0 },
            maxSandboxes: () => 5,
            git: runner,
            now: () => now,
            prewarm: () => prewarm,
            onPrepared: async () => undefined,
            location: () => location,
            prepareLocation: () => prepareLocation(),
            runSetup: async (command, cwd) => {
                setups.push({ command, cwd });
                // Stands in for installing dependencies: an ignored folder.
                fs.mkdirSync(path.join(cwd, 'node_modules'), { recursive: true });
                fs.writeFileSync(path.join(cwd, 'node_modules', 'dep.js'), 'installed');
                return { ok: true, output: 'installed' };
            },
        });
    });

    afterEach(async () => {
        await manager.waitForWarm();
        await manager.settleDeletes();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    async function ready(title: string, setupCommand?: string): Promise<SandboxInfo> {
        const created = await manager.acquire({ repos: [{ url: URL_APP, ...(setupCommand ? { setupCommand } : {}) }], title });
        await manager.waitForPrepared(created.id);
        return manager.get(created.id)!;
    }

    function spareFolders(): string[] {
        return fs.readdirSync(manager.sandboxesDir).filter(name => /^sb[0-9a-f]+$/.test(name) && !records.has(name));
    }

    it('restores a parked sandbox without claiming a prewarmed checkout', async () => {
        const first = await ready('First', 'npm install');
        const repo = first.repos[0].path;
        fs.appendFileSync(path.join(repo, '.gitignore'), '.env\n');
        fs.writeFileSync(path.join(repo, '.env'), 'saved');
        await manager.waitForWarm();
        const [spareId] = spareFolders();
        const spareRepo = path.join(manager.sandboxesDir, spareId, 'app');
        fs.writeFileSync(path.join(spareRepo, 'build-info.ts'), 'spare metadata');
        await manager.release(first.id, { park: 'always' });
        await manager.restore(first.id);
        expect(fs.readFileSync(path.join(repo, '.env'), 'utf8')).toBe('saved');
        expect(fs.readFileSync(path.join(spareRepo, 'build-info.ts'), 'utf8')).toBe('spare metadata');
        expect(spareFolders()).toContain(spareId);
    });

    it('warms a spare after a sandbox is ready and the next sandbox takes it without running setup again', async () => {
        const first = await ready('First', 'npm install');
        expect(setups[0].cwd).toBe(first.repos[0].path);
        await manager.waitForWarm();
        // One spare, set up in its own folder.
        const [spareId] = spareFolders();
        expect(spareId).toBeDefined();
        expect(setups).toHaveLength(2);
        expect(setups[1].cwd).toBe(path.join(manager.sandboxesDir, spareId, 'app'));

        // Leftovers a reset must clear, and ones it must keep.
        const spareRepo = path.join(manager.sandboxesDir, spareId, 'app');
        fs.writeFileSync(path.join(spareRepo, 'README.md'), 'changed');
        fs.writeFileSync(path.join(spareRepo, 'stray.txt'), 'untracked');

        const second = await ready('Second', 'npm install');
        expect(second.id).toBe(spareId);
        expect(second.id).not.toBe(first.id);
        expect(second.status).toBe('ready');
        expect(second.startup?.steps.map(step => step.step)).toEqual(['slot', 'fetch', 'base', 'warm', 'finish']);
        const repo = second.repos[0];
        expect(git(repo.path, 'branch', '--show-current').trim()).toBe(second.branch);
        expect(fs.readFileSync(path.join(repo.path, 'README.md'), 'utf-8')).toBe('hello');
        expect(fs.existsSync(path.join(repo.path, 'stray.txt'))).toBe(false);
        expect(fs.readFileSync(path.join(repo.path, 'node_modules', 'dep.js'), 'utf-8')).toBe('installed');
        // Same commit as when warmed: setup is not run again, its result is kept.
        expect(setups.filter(s => s.cwd === repo.path)).toHaveLength(1);
        expect(repo.setup).toMatchObject({ command: 'npm install', ok: true });

        // A new spare is made for the sandbox after that.
        await manager.waitForWarm();
        expect(spareFolders()).toHaveLength(1);
        expect(spareFolders()[0]).not.toBe(spareId);
    });

    it('resets onto the latest origin commit and reruns setup when the commit moved', async () => {
        await ready('First', 'npm install');
        await manager.waitForWarm();
        const [spareId] = spareFolders();
        const latest = commit('README.md', 'newer');

        const second = await ready('Second', 'npm install');
        expect(second.id).toBe(spareId);
        const repo = second.repos[0];
        expect(repo.baseSha).toBe(latest);
        expect(git(repo.path, 'rev-parse', 'HEAD').trim()).toBe(latest);
        expect(fs.readFileSync(path.join(repo.path, 'README.md'), 'utf-8')).toBe('newer');
        expect(setups.filter(s => s.cwd === repo.path)).toHaveLength(2);
        expect(second.startup?.steps.map(step => step.step)).toContain('setup');
    });

    it('makes no spares when prewarming is off, and deletes existing ones', async () => {
        prewarm = false;
        await ready('First');
        await manager.waitForWarm();
        expect(spareFolders()).toEqual([]);

        prewarm = true;
        await manager.prewarm();
        await manager.waitForWarm();
        expect(spareFolders()).toHaveLength(1);

        prewarm = false;
        await manager.prewarm();
        expect(spareFolders()).toEqual([]);
        expect(fs.readdirSync(path.join(manager.sandboxesDir, 'warm'))).toEqual([]);
        const next = await ready('Next');
        expect(next.startup?.steps.map(step => step.step)).toContain('worktree');
    });

    it('keeps looking after the old location when the setting moves new sandboxes elsewhere', async () => {
        const first = await ready('First');
        await manager.waitForWarm();
        const old = manager.sandboxesDir;
        expect(spareFolders()).toHaveLength(1);

        location = path.join(tmp, 'elsewhere');
        await manager.prewarm();
        await manager.waitForWarm();
        // Its spare can no longer be used, and the sandbox itself stays and still works.
        expect(fs.readdirSync(path.join(old, 'warm'))).toEqual([]);
        expect(fs.existsSync(first.repos[0].path)).toBe(true);
        const second = await ready('Second');
        expect(second.rootPath).toBe(path.join(location, second.id));

        await manager.release(first.id);
        await manager.settleDeletes();
        await manager.recover();
        expect(manager.get(second.id)?.status).toBe('ready');
        expect(fs.existsSync(first.rootPath)).toBe(false);
    });

    it('refuses with the reason when the location is not usable, and only for new work', async () => {
        const first = await ready('First');
        prepareLocation = async () => { throw new Error('Install Git in WSL'); };
        const refused = { status: 503, message: 'Install Git in WSL' };
        await expect(manager.acquire({ repos: [{ url: URL_APP }], title: 'Second' })).rejects.toMatchObject(refused);
        await expect(manager.capabilities()).rejects.toMatchObject(refused);
        await expect(manager.status(true)).rejects.toMatchObject(refused);
        await manager.prewarm();
        await manager.recover();
        await manager.release(first.id);
        await manager.settleDeletes();
        expect(fs.existsSync(first.rootPath)).toBe(false);
    });

    it('drops a spare once no sandbox used its repo within the cache window, and a half-made one', async () => {
        await ready('First');
        await manager.waitForWarm();
        expect(spareFolders()).toHaveLength(1);

        // A spare left warming by a previous run.
        const stale = path.join(manager.sandboxesDir, 'warm', 'leftover.json');
        fs.mkdirSync(path.join(manager.sandboxesDir, 'sb0123456789ab', 'app'), { recursive: true });
        fs.writeFileSync(stale, JSON.stringify({ id: 'sb0123456789ab', url: URL_APP, name: 'app', path: path.join(manager.sandboxesDir, 'sb0123456789ab', 'app'), state: 'warming', createdAt: now }));
        await manager.prewarm();
        expect(fs.existsSync(stale)).toBe(false);
        expect(fs.existsSync(path.join(manager.sandboxesDir, 'sb0123456789ab'))).toBe(false);
        expect(spareFolders()).toHaveLength(1);

        now = '2027-02-01T00:00:00.000Z';
        await manager.prewarm();
        expect(spareFolders()).toEqual([]);
    });

    it('never deletes the folder of a sandbox a leftover spare file names', async () => {
        prewarm = false;
        const sandbox = await ready('Mine');
        const file = path.join(manager.sandboxesDir, 'warm', 'leftover.json');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ id: sandbox.id, url: URL_APP, name: 'app', path: sandbox.repos[0].path, state: 'ready', createdAt: now }));
        await manager.prewarm();
        expect(fs.existsSync(file)).toBe(false);
        expect(fs.readFileSync(path.join(sandbox.repos[0].path, 'README.md'), 'utf-8')).toBe('hello');
    });

    it('replaces a spare Git cannot reset with a fresh worktree', async () => {
        await ready('First');
        await manager.waitForWarm();
        const [spareId] = spareFolders();
        const spare = path.join(manager.sandboxesDir, spareId, 'app');
        fs.writeFileSync(path.join(spare, 'stale.txt'), 'x');
        const run = manager.git;
        vi.spyOn(manager, 'git').mockImplementation(async (args, cwd, opts) => {
            if (args[0] === 'reset' && cwd === spare) {throw new Error('index.lock exists');}
            return run(args, cwd, opts);
        });
        const next = await ready('Next');
        vi.restoreAllMocks();
        expect(next.status).toBe('ready');
        expect(next.startup?.steps.map(step => step.step)).toContain('worktree');
        expect(fs.readdirSync(next.repos[0].path).sort()).toEqual(['.git', '.gitignore', 'README.md'].filter(name => fs.existsSync(path.join(next.repos[0].path, name))));
        expect(git(next.repos[0].path, 'branch', '--show-current').trim()).toBe(next.branch);
    });

    it('falls back to a fresh worktree when the spare folder vanished', async () => {
        await ready('First');
        await manager.waitForWarm();
        const [spareId] = spareFolders();
        fs.rmSync(path.join(manager.sandboxesDir, spareId), { recursive: true, force: true });

        const next = await ready('Next');
        expect(next.status).toBe('ready');
        expect(next.id).not.toBe(spareId);
        expect(next.startup?.steps.map(step => step.step)).toContain('worktree');
        expect(fs.readFileSync(path.join(next.repos[0].path, 'README.md'), 'utf-8')).toBe('hello');
    });
});
