/**
 * The sandbox manager with its sandboxes in a real WSL distribution, driven
 * from Windows with the real Git runner. Runs where COC_WSL_DISTRO names a
 * distribution (CI's wsl-sandbox-test job).
 */

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SandboxInfo } from '@plusplusoneplusplus/coc-shared/coc';
import { runInWsl, runInWslOrThrow, wslFolder } from '../../../src/agents';
import { SandboxManager } from '../../../src/server/sandboxes/sandbox-manager';
import { WslSandboxLocation } from '../../../src/server/sandboxes/sandbox-wsl';

const DISTRO = process.env.COC_WSL_DISTRO ?? '';
const TEST_MS = 180_000;
const HOST = 'https://git.wsl-sandbox.test';
const URL_APP = `${HOST}/acme/app.git`;
const URL_LIB = `${HOST}/acme/lib.git`;

describe.skipIf(!DISTRO)('sandboxes in a WSL distribution', () => {
    let base: string;
    let hostDir: string;
    let records: Map<string, SandboxInfo>;
    let manager: SandboxManager;
    let now: string;
    let prewarm = false;

    const inDistro = (script: string, ...args: string[]) => runInWslOrThrow(DISTRO, ['/bin/sh', '-c', script, 'test', ...args]);
    const git = async (repoPath: string, ...args: string[]) => (await runInWslOrThrow(DISTRO, ['git', '-C', wslFolder(repoPath)!.linuxPath, ...args])).trim();

    beforeAll(async () => {
        const home = (await inDistro('printf %s "$HOME"')).trim();
        base = `${home}/wsl-sandbox-test-${process.pid}`;
        hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wsl-sandbox-'));
        // The remotes: bare repos in the distribution behind an https address.
        await inDistro(`set -e
            mkdir -p "$1/remotes/acme"
            for name in app lib; do
                git init -q -b main "$1/work-$name"; cd "$1/work-$name"
                git config user.name Test; git config user.email test@example.test
                printf '.env\\nnode_modules/\\nlink\\nenv-link\\n' > .gitignore; echo "hello $name" > README.md
                printf '#!/bin/sh\\necho ran\\n' > run.sh; chmod +x run.sh
                git add -A; git commit -q -m init
                git clone -q --bare . "$1/remotes/acme/$name.git"
            done
            git config --global "url.file://$1/remotes/.insteadOf" "$2/"`, base, HOST);
    }, TEST_MS);

    beforeEach(() => {
        records = new Map();
        now = new Date().toISOString();
        prewarm = false;
        const location = new WslSandboxLocation(() => ({ enabled: true, distro: DISTRO, location: `${base}/sandboxes` }));
        manager = new SandboxManager({
            dataDir: path.join(hostDir, 'data'),
            records: { get: id => records.get(id), put: record => { records.set(record.id, record); }, list: () => [...records.values()] },
            activity: { isBusy: async () => false, lastActivity: async () => 0 },
            maxSandboxes: () => 10,
            now: () => now,
            prewarm: () => prewarm,
            location: () => location.current(),
            prepareLocation: () => location.prepare(),
        });
    });

    afterAll(async () => {
        await runInWsl(DISTRO, ['git', 'config', '--global', '--remove-section', `url.file://${base}/remotes/`]);
        await runInWsl(DISTRO, ['rm', '-rf', base], { cwd: '/' });
        fs.rmSync(hostDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }, TEST_MS);

    async function ready(request: Parameters<SandboxManager['acquire']>[0], options?: Parameters<SandboxManager['acquire']>[1]): Promise<SandboxInfo> {
        const { id } = await manager.acquire(request, options);
        await manager.waitForPrepared(id);
        const sandbox = manager.get(id)!;
        expect(sandbox.error).toBeUndefined();
        expect(sandbox.status).toBe('ready');
        return sandbox;
    }

    it('makes a worktree on the distribution\'s disk and runs setup there', async () => {
        const sandbox = await ready({ repos: [{ url: URL_APP, setupCommand: 'uname -s > node_modules_os && pwd >> node_modules_os && ./run.sh' }], title: 'Fix "login" $now' });
        const repo = sandbox.repos[0];
        expect(wslFolder(sandbox.rootPath)).toMatchObject({ distro: DISTRO, linuxPath: `${base}/sandboxes/${sandbox.id}` });
        expect(fs.readFileSync(path.join(repo.path, 'README.md'), 'utf8')).toBe('hello app\n');
        expect(fs.readFileSync(path.join(repo.path, 'node_modules_os'), 'utf8')).toBe(`Linux\n${base}/sandboxes/${sandbox.id}/app\n`);
        expect(sandbox.startup?.steps.some(step => step.failed)).toBe(false);
        expect(await git(repo.path, 'branch', '--show-current')).toBe(sandbox.branch);
        // Linux paths only, so Git in the distribution and its hooks can use them.
        expect(fs.readFileSync(path.join(repo.path, '.git'), 'utf8')).toMatch(/^gitdir: \//);
        const capabilities = await manager.capabilities();
        expect(capabilities.freeBytes).toBeGreaterThan(0);
        expect((await manager.status(true)).cachedRepos.map(cached => cached.repo)).toEqual(['git.wsl-sandbox.test/acme/app']);
    }, TEST_MS);

    it('reports a failing setup command', async () => {
        const sandbox = await ready({ repos: [{ url: URL_APP, setupCommand: 'echo "no such tool" >&2; exit 3' }], title: 'Broken setup' });
        expect(sandbox.startup?.steps.find(step => step.step === 'setup')).toMatchObject({ failed: true });
        expect(JSON.stringify(sandbox)).toContain('no such tool');
    }, TEST_MS);

    it('copies listed untracked files from a checkout on Windows', async () => {
        const checkout = path.join(hostDir, 'checkout');
        fs.mkdirSync(checkout);
        const host = (...args: string[]) => execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8' });
        host('init', '-q', '-b', 'main');
        host('remote', 'add', 'origin', URL_APP);
        fs.writeFileSync(path.join(checkout, '.gitignore'), '.env\nnode_modules/\n');
        fs.writeFileSync(path.join(checkout, '.env'), 'KEY=1\n');
        fs.mkdirSync(path.join(checkout, 'node_modules', 'a b'), { recursive: true });
        fs.writeFileSync(path.join(checkout, 'node_modules', 'a b', 'index.js'), 'x');
        const sandbox = await ready({ repos: [{ url: URL_APP }], title: 'Copies' }, { copy: [{ from: checkout, patterns: ['.env', 'node_modules'] }] });
        expect(fs.readFileSync(path.join(sandbox.repos[0].path, '.env'), 'utf8')).toBe('KEY=1\n');
        expect(fs.readFileSync(path.join(sandbox.repos[0].path, 'node_modules', 'a b', 'index.js'), 'utf8')).toBe('x');
    }, TEST_MS);

    it('parks unsaved work, brings it back, and deletes folders with Linux symlinks', async () => {
        const sandbox = await ready({ repos: [{ url: URL_APP }, { url: URL_LIB }], title: 'Park me' });
        const app = sandbox.repos.find(repo => repo.name === 'app')!;
        fs.writeFileSync(path.join(app.path, 'work.txt'), 'unsaved');
        // An unreadable checkout counts as unsaved work, so the clean one shows Git really read both.
        const lib = sandbox.repos.find(repo => repo.name === 'lib')!;
        expect(await manager.worktreeWork(sandbox, app)).toMatchObject([{ main: true, uncommitted: true }]);
        expect(await manager.worktreeWork(sandbox, lib)).toMatchObject([{ main: true, uncommitted: false }]);
        await inDistro('printf "private WSL env\\n" > "$1/.env" && chmod 600 "$1/.env" && ln -s .env "$1/env-link" && ln -s /etc "$1/link" && mkdir -p "$1/node_modules/.bin" && ln -s ../../run.sh "$1/node_modules/.bin/run"', wslFolder(app.path)!.linuxPath);

        await expect(manager.release(sandbox.id)).rejects.toThrow('app has uncommitted changes');
        expect((await manager.release(sandbox.id, { park: true })).status).toBe('parked');
        await manager.settleDeletes();
        expect(fs.existsSync(sandbox.rootPath)).toBe(false);
        expect(await inDistro('ls -A "$1/sandboxes/.trash" 2>/dev/null || true', base)).toBe('');

        await manager.restore(sandbox.id);
        await manager.waitForPrepared(sandbox.id);
        const restored = manager.get(sandbox.id)!;
        expect(restored.status).toBe('ready');
        expect(fs.readFileSync(path.join(restored.repos.find(repo => repo.name === 'app')!.path, 'work.txt'), 'utf8')).toBe('unsaved');
        const appPath = wslFolder(restored.repos.find(repo => repo.name === 'app')!.path)!.linuxPath;
        expect(await inDistro('cat "$1/.env"', appPath)).toBe('private WSL env\n');
        expect(await inDistro('stat -c %a "$1/.env"', appPath)).toBe('600\n');
        expect(await inDistro('readlink "$1/env-link"', appPath)).toBe('.env\n');
    }, TEST_MS);

    it('releases a sandbox whose WSL root was removed', async () => {
        const sandbox = await ready({ repos: [{ url: URL_APP }], title: 'Deleted root' });
        await inDistro('rm -rf -- "$1"', wslFolder(sandbox.rootPath)!.linuxPath);
        await expect(manager.release(sandbox.id, { park: true })).resolves.toMatchObject({ status: 'removed' });
    }, TEST_MS);

    it('skips a deleted WSL worktree and restores the remaining ignored files', async () => {
        const sandbox = await ready({ repos: [{ url: URL_APP }], title: 'Deleted worktree' });
        await inDistro('printf saved > "$1/.env"', wslFolder(sandbox.repos[0].path)!.linuxPath);
        const original = manager.worktrees.bind(manager);
        const worktrees = vi.spyOn(manager, 'worktrees').mockImplementation(async (record, repo) => [
            ...await original(record, repo),
            { dir: path.join(sandbox.rootPath, 'deleted-worktree') },
        ]);
        try {
            await expect(manager.release(sandbox.id, { park: true })).resolves.toMatchObject({ status: 'parked' });
        } finally {worktrees.mockRestore();}
        await manager.restore(sandbox.id);
        expect(fs.readFileSync(path.join(sandbox.repos[0].path, '.env'), 'utf8')).toBe('saved');
    }, TEST_MS);

    it('hands out a warm spare', async () => {
        prewarm = true;
        await ready({ repos: [{ url: URL_LIB, setupCommand: 'mkdir -p node_modules' }], title: 'First' });
        await manager.waitForWarm();
        const second = await ready({ repos: [{ url: URL_LIB, setupCommand: 'mkdir -p node_modules' }], title: 'Second' });
        expect(second.startup?.steps.map(step => step.step)).toContain('warm');
        expect(await git(second.repos[0].path, 'status', '--porcelain')).toBe('');
        prewarm = false;
        await manager.waitForWarm();
        await manager.prewarm();
    }, TEST_MS);

    it('signs Git in with this computer\'s credentials', async () => {
        const store = path.join(hostDir, 'credentials');
        fs.writeFileSync(store, 'https://dev:p%24ss@private.wsl-sandbox.test\n');
        execFileSync('git', ['config', '--global', 'credential.https://private.wsl-sandbox.test.helper', `store --file="${store.replace(/\\/g, '/')}"`]);
        try {
            const sandbox = await ready({ repos: [{ url: URL_APP }], title: 'Private' });
            const filled = await inDistro('cd "$1" && printf "protocol=https\\nhost=private.wsl-sandbox.test\\n\\n" | GIT_TERMINAL_PROMPT=0 git credential fill', wslFolder(sandbox.repos[0].path)!.linuxPath);
            expect(filled).toContain('username=dev');
            expect(filled).toContain('password=p$ss');
        } finally {
            execFileSync('git', ['config', '--global', '--remove-section', 'credential.https://private.wsl-sandbox.test']);
        }
    }, TEST_MS);
});
