/**
 * "Resolve and close sandbox" asks first when work is in flight: the close
 * check names running and waiting chats and repo work outside a PR, and
 * closing with stopChats stops running chats before parking. Real Git behind
 * test URLs, a mock process store.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { SandboxService, SandboxError, type SandboxGitRunner } from '../../../src/server/sandboxes/sandbox-service';
import { closeCheckJson, closeCheckMessage } from '../../../src/server/sandboxes/sandbox-messages';
import { createMockProcessStore, type MockProcessStore } from '../helpers/mock-process-store';
import { backgroundCommandsTracker } from '../../../src/server/streaming/background-tasks-registry';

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
const URL_LIB = 'https://github.com/acme/lib.git';

describe('sandbox close check', () => {
    let tmp: string;
    let remotes: Record<string, string>;
    let store: MockProcessStore;
    let service: SandboxService;
    let cancelled: string[];
    let terminalOpen: boolean;

    beforeEach(() => {
        tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-close-')));
        remotes = { [URL_APP]: makeRemote(tmp, 'app'), [URL_LIB]: makeRemote(tmp, 'lib') };
        store = createMockProcessStore();
        cancelled = [];
        terminalOpen = false;
        const runner: SandboxGitRunner = async (args, cwd) => execFileSync('git', ['-C', cwd, ...args.map(a => remotes[a] ?? a)], { encoding: 'utf-8' });
        service = new SandboxService({
            dataDir: path.join(tmp, 'data'), store, isEnabled: () => false, maxSandboxes: () => 10,
            hasOpenTerminal: () => terminalOpen,
            git: runner,
            cancelChat: async processId => {
                cancelled.push(processId);
                backgroundCommandsTracker.set(processId, []);
                await store.updateProcess(processId, { status: 'cancelled' } as never);
            },
        });
    });

    afterEach(() => {
        backgroundCommandsTracker.dispose();
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    async function make(urls: string[]) {
        const sandbox = await service.create({ title: 'Fix login', repos: urls.map(url => ({ url })) }, { local: true });
        await service.waitForPrepared(sandbox.id);
        return (await service.get(sandbox.id))!;
    }

    async function chat(id: string, workspaceId: string, extra: Record<string, unknown> = {}) {
        await store.addProcess({ id, status: 'completed', startTime: new Date(), metadata: { workspaceId }, ...extra } as never);
    }

    it('reports nothing for an idle sandbox with no work outside a PR', async () => {
        const sandbox = await make([URL_APP]);
        await chat('c1', sandbox.workspaceId);
        expect(await service.closeCheck(sandbox.id)).toEqual({ running: [], waiting: [], repos: [] });
    });

    it('names running, queued and waiting chats and repo work no remote has', async () => {
        const sandbox = await make([URL_APP, URL_LIB]);
        await chat('c1', sandbox.workspaceId, { status: 'running', title: 'Fix login' });
        await chat('c2', sandbox.workspaceId, { status: 'queued', promptPreview: 'Add tests' });
        await chat('c3', sandbox.workspaceId, { pendingAskUser: [{ id: 'q1' }, { id: 'q2' }], customTitle: 'Ask me' });
        await chat('c4', sandbox.workspaceId, { pendingAskUser: [{ id: 'q' }], metadata: { workspaceId: sandbox.workspaceId, threadResolution: { resolved: true, at: new Date(Date.now() + 60_000).toISOString() } } });
        const [app, lib] = sandbox.repos;
        commitIn(app.path, 'a.txt');
        commitIn(app.path, 'b.txt');
        fs.writeFileSync(path.join(lib.path, 'dirty.txt'), 'wip\n');

        const check = await service.closeCheck(sandbox.id);
        expect(check.running).toEqual([
            { processId: 'c1', title: 'Fix login', status: 'running' },
            { processId: 'c2', title: 'Add tests', status: 'queued' },
        ]);
        expect(check.waiting).toEqual([{ processId: 'c3', title: 'Ask me', questions: 2 }]);
        expect(check.repos).toEqual([
            { name: app.name, uncommitted: false, unpushedCommits: 2 },
            { name: lib.name, uncommitted: true, unpushedCommits: 0 },
        ]);

        // Pushed commits are no longer at risk.
        git(app.path, 'push', '-q', 'origin', `HEAD:refs/heads/${sandbox.branch}`);
        const after = await service.closeCheck(sandbox.id);
        expect(after.repos).toEqual([{ name: lib.name, uncommitted: true, unpushedCommits: 0 }]);
    });

    it('says when Git cannot read a checkout, instead of reporting nothing or guessing', async () => {
        const sandbox = await make([URL_APP, URL_LIB]);
        const [app, lib] = sandbox.repos;
        // Git hides .git on Windows, and a hidden file can be deleted but not overwritten.
        for (const repo of [app, lib]) {fs.rmSync(path.join(repo.path, '.git'));}
        fs.writeFileSync(path.join(app.path, '.git'), 'gitdir: nowhere\n');

        const { repos } = await service.closeCheck(sandbox.id);
        expect(repos).toEqual([
            { name: app.name, uncommitted: true, unpushedCommits: 0, unreadable: true },
            { name: lib.name, uncommitted: true, unpushedCommits: 0, unreadable: true },
        ]);
        expect(closeCheckJson(closeCheckMessage({ running: [], waiting: [], repos })).repos).toEqual(repos);
        await expect(service.park(sandbox.id)).rejects.toThrow();
        expect(fs.existsSync(app.path) && fs.existsSync(lib.path)).toBe(true);
    });

    it('refuses to close a busy sandbox unless asked to stop its chats, then stops them and parks it', async () => {
        const sandbox = await make([URL_APP]);
        await chat('c1', sandbox.workspaceId, { status: 'running' });
        await chat('c2', sandbox.workspaceId);

        await expect(service.park(sandbox.id)).rejects.toBeInstanceOf(SandboxError);
        expect(cancelled).toEqual([]);

        const parked = await service.park(sandbox.id, { stopChats: true });
        expect(cancelled).toEqual(['c1']);
        expect(parked.status).toBe('parked');
        expect(fs.existsSync(sandbox.rootPath)).toBe(false);
    });

    it('allows a manual park with an open terminal and stops finished chats’ tracked commands when requested', async () => {
        const sandbox = await make([URL_APP]);
        await chat('c1', sandbox.workspaceId);
        terminalOpen = true;
        backgroundCommandsTracker.set('c1', [{ id: 'command', pid: process.pid }]);

        const parked = await service.park(sandbox.id, { stopChats: true });
        expect(cancelled).toEqual(['c1']);
        expect(backgroundCommandsTracker.get('c1')).toEqual([]);
        expect(parked.status).toBe('parked');
    });

    it('allows a manual park without stopping a finished chat’s background command', async () => {
        const sandbox = await make([URL_APP]);
        await chat('c1', sandbox.workspaceId);
        terminalOpen = true;
        backgroundCommandsTracker.set('c1', [{ id: 'command', pid: process.pid }]);

        expect((await service.park(sandbox.id)).status).toBe('parked');
        expect(backgroundCommandsTracker.get('c1')).toHaveLength(1);
    });

    it('reports the commits only a parked branch has, until they are pushed', async () => {
        const sandbox = await make([URL_APP, URL_LIB]);
        const [app, lib] = sandbox.repos;
        commitIn(app.path, 'a.txt');
        fs.writeFileSync(path.join(app.path, 'dirty.txt'), 'wip\n'); // parked as a snapshot commit
        commitIn(lib.path, 'b.txt');
        git(lib.path, 'push', '-q', 'origin', `HEAD:refs/heads/${sandbox.branch}`);
        await service.park(sandbox.id);
        expect(await service.closeCheck(sandbox.id)).toEqual({
            running: [], waiting: [], repos: [{ name: app.name, uncommitted: false, unpushedCommits: 2 }],
        });
    });
});
