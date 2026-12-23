/**
 * Sandboxes free their slot once their work is done: PRs a chat opened are
 * recorded on the sandbox, and an idle sandbox whose PRs all merged or closed
 * is closed (parked, branch kept). At a limit, finished sandboxes are closed
 * first, and the refusal names the ones still holding a slot. Real Git behind
 * test URLs, a mock process store.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { sandboxClonePath as clonePath } from '@plusplusoneplusplus/coc-native';
import { SandboxService, SandboxError, type SandboxGitRunner } from '../../../src/server/sandboxes/sandbox-service';
import {
    backfillSandboxPullRequests,
    bindDetectedSandboxPullRequests,
    recordDetectedSandboxPullRequests,
    recordSandboxPullRequests,
    recordSandboxRepoPullRequest,
} from '../../../src/server/sandboxes/sandbox-pr-record';
import { createMockProcessStore, type MockProcessStore } from '../helpers/mock-process-store';
import { PullRequestChatBindingStore } from '@plusplusoneplusplus/coc-native';
import { createPrRepairOwnerValidator } from '../../../src/server/triggers/pr-repair-owner';
import { resolveCanonicalOriginId } from '@plusplusoneplusplus/coc-shared';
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
const PR_APP = 'https://github.com/acme/app/pull/12';

describe('sandbox auto-release', () => {
    let tmp: string;
    let remotes: Record<string, string>;
    let store: MockProcessStore;
    let service: SandboxService;
    let states: Record<string, 'open' | 'draft' | 'merged' | 'closed'>;
    let maxPerRepo: number;
    let now: number;
    let mergedBranches: Set<string>;
    let scheduled: Set<string>;
    let terminals: Set<string>;
    let failIgnoredScan: boolean;
    let location: string | undefined;

    beforeEach(() => {
        tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-release-')));
        remotes = { [URL_APP]: makeRemote(tmp, 'app'), [URL_LIB]: makeRemote(tmp, 'lib') };
        store = createMockProcessStore();
        states = {};
        maxPerRepo = 5;
        now = Date.parse('2026-12-14T10:00:00Z');
        mergedBranches = new Set();
        scheduled = new Set();
        terminals = new Set();
        failIgnoredScan = false;
        location = undefined;
        const runner: SandboxGitRunner = async (args, cwd) => {
            if (failIgnoredScan && args.includes('--ignored')) {throw new Error('test scan failure');}
            return execFileSync('git', ['-C', cwd, ...args.map(a => remotes[a] ?? a)], { encoding: 'utf-8' });
        };
        service = new SandboxService({
            dataDir: path.join(tmp, 'data'), store, isEnabled: () => false, maxSandboxes: () => 10, maxPerRepo: () => maxPerRepo,
            git: runner, now: () => new Date(now).toISOString(), location: () => location,
            pullRequestState: async url => states[url] ?? 'open',
            branchMerged: async (_url, branch) => mergedBranches.has(branch),
            hasScheduledWork: ids => ids.some(id => scheduled.has(id)),
            hasOpenTerminal: workspaceId => terminals.has(workspaceId),
        });
    });

    afterEach(() => {
        backgroundCommandsTracker.dispose();
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    async function make(urls: string[], title = 'Fix login') {
        const sandbox = await service.create({ title, repos: urls.map(url => ({ url })) }, { local: true });
        await service.waitForPrepared(sandbox.id);
        return (await service.get(sandbox.id))!;
    }

    async function chat(id: string, workspaceId: string, extra: Record<string, unknown> = {}) {
        await store.addProcess({ id, status: 'completed', startTime: new Date(now - 60_000), endTime: new Date(now - 30_000), metadata: { workspaceId }, ...extra } as never);
    }

    describe.each([
        ['macOS', ['Users', 'alice', 'Library', 'Application Support', 'coc', 'sandboxes']],
        ['Linux', ['home', 'alice', '.local', 'share', 'coc', 'sandboxes']],
    ])('%s-style sandbox paths', (_platform, components) => {
        beforeEach(() => {
            location = path.join(tmp, ...components);
        });

        it('does not park an idle sandbox with an ignored personal file', async () => {
            const sandbox = await make([URL_APP]);
            expect(sandbox.rootPath).toBe(path.join(location!, sandbox.id));
            const repo = sandbox.repos[0].path;
            fs.writeFileSync(path.join(repo, '.gitignore'), '.env\nbuild/\n');
            git(repo, 'add', '.gitignore');
            git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@test.com', 'commit', '-qm', 'ignore local files');
            fs.writeFileSync(path.join(repo, '.env'), 'secret\n');
            fs.mkdirSync(path.join(repo, 'build'));
            fs.writeFileSync(path.join(repo, 'build', 'output'), 'generated\n');
            await chat('c1', sandbox.workspaceId);
            now += 31 * 60 * 1000;

            expect(await service.releaseFinished()).toEqual([]);
            expect(fs.readFileSync(path.join(repo, '.env'), 'utf8')).toBe('secret\n');
            expect((await service.get(sandbox.id))?.error).toMatch(/ignored/i);
            expect((await service.overview()).find(row => row.id === sandbox.id)?.error).toMatch(/ignored/i);
            expect(await service.sweepIdle(0)).toEqual([]);
            fs.unlinkSync(path.join(repo, '.env'));
            expect(await service.releaseFinished()).toEqual([sandbox.id]);
        });

        it('does not park an idle sandbox with a tracked background command', async () => {
            const sandbox = await make([URL_APP]);
            expect(sandbox.rootPath).toBe(path.join(location!, sandbox.id));
            await chat('c1', sandbox.workspaceId);
            backgroundCommandsTracker.set('c1', [{ id: 'command', pid: process.pid }]);
            now += 31 * 60 * 1000;

            expect(await service.releaseFinished()).toEqual([]);
            expect(fs.existsSync(sandbox.rootPath)).toBe(true);
            expect(await service.sweepIdle(0)).toEqual([]);
            backgroundCommandsTracker.set('c1', []);
            expect(await service.releaseFinished()).toEqual([sandbox.id]);
        });

        it('does not park a sandbox with an open terminal', async () => {
            const sandbox = await make([URL_APP]);
            expect(sandbox.rootPath).toBe(path.join(location!, sandbox.id));
            await chat('c1', sandbox.workspaceId);
            terminals.add(sandbox.workspaceId);
            now += 31 * 60 * 1000;

            expect(await service.releaseFinished()).toEqual([]);
            expect(await service.sweepIdle(0)).toEqual([]);
            terminals.delete(sandbox.workspaceId);
            expect(await service.releaseFinished()).toEqual([sandbox.id]);
        });
    });

    it('keeps the sandbox when the ignored-file check fails', async () => {
        const sandbox = await make([URL_APP]);
        await chat('c1', sandbox.workspaceId);
        now += 31 * 60 * 1000;
        failIgnoredScan = true;

        expect(await service.releaseFinished()).toEqual([]);
        expect((await service.get(sandbox.id))?.error).toMatch(/could not check/i);
        expect(fs.existsSync(sandbox.rootPath)).toBe(true);
        failIgnoredScan = false;
        expect(await service.releaseFinished()).toEqual([sandbox.id]);
    });

    it('keeps files outside the managed worktrees', async () => {
        const sandbox = await make([URL_APP]);
        fs.writeFileSync(path.join(sandbox.rootPath, 'local.db'), 'local\n');
        await chat('c1', sandbox.workspaceId);
        now += 31 * 60 * 1000;

        expect(await service.releaseFinished()).toEqual([]);
        expect(fs.readFileSync(path.join(sandbox.rootPath, 'local.db'), 'utf8')).toBe('local\n');
    });

    it('does not mistake an ignored file named build for a generated directory', async () => {
        const sandbox = await make([URL_APP]);
        const repo = sandbox.repos[0].path;
        fs.writeFileSync(path.join(repo, '.gitignore'), 'build\n');
        fs.writeFileSync(path.join(repo, 'build'), 'personal\n');
        await chat('c1', sandbox.workspaceId);
        now += 31 * 60 * 1000;

        expect(await service.releaseFinished()).toEqual([]);
        expect(fs.readFileSync(path.join(repo, 'build'), 'utf8')).toBe('personal\n');
    });

    it('keeps ignored files in initialized submodules', async () => {
        const sandbox = await make([URL_APP]);
        const repo = sandbox.repos[0].path;
        git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', remotes[URL_LIB], 'lib');
        git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@test.com', 'commit', '-qm', 'add submodule');
        const submodule = path.join(repo, 'lib');
        fs.writeFileSync(path.join(submodule, '.gitignore'), '.env\n');
        git(submodule, 'add', '.gitignore');
        git(submodule, '-c', 'user.name=Test', '-c', 'user.email=test@test.com', 'commit', '-qm', 'ignore local files');
        git(repo, 'add', 'lib');
        git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@test.com', 'commit', '-qm', 'update submodule');
        fs.writeFileSync(path.join(submodule, '.env'), 'secret\n');
        await chat('c1', sandbox.workspaceId);
        now += 31 * 60 * 1000;

        expect(await service.releaseFinished()).toEqual([]);
        expect(fs.readFileSync(path.join(submodule, '.env'), 'utf8')).toBe('secret\n');
    });

    it('closes an idle sandbox once the PR its chat opened merges, keeping the branch and resolving the thread', async () => {
        const sandbox = await make([URL_APP]);
        commitIn(sandbox.repos[0].path, 'a.txt');
        git(sandbox.repos[0].path, 'push', '-q', 'origin', sandbox.branch);
        await chat('c1', sandbox.workspaceId);
        expect(recordSandboxRepoPullRequest(store, sandbox.workspaceId, 'app', { url: PR_APP, id: 12 })).toBe(true);
        expect((await service.get(sandbox.id))!.repos[0].pullRequest).toMatchObject({ url: PR_APP, id: 12, state: 'open' });

        // Open PR: nothing to release.
        await service.refreshPullRequestStates();
        expect(await service.releaseFinished()).toEqual([]);

        states[PR_APP] = 'merged';
        await service.refreshPullRequestStates();
        // A running chat (or one waiting on an answer) keeps it.
        await store.updateProcess('c1', { status: 'running' } as never);
        expect(await service.releaseFinished()).toEqual([]);
        await store.updateProcess('c1', { status: 'completed', pendingAskUser: [{ id: 'q' }] } as never);
        expect(await service.releaseFinished()).toEqual([]);
        await store.updateProcess('c1', { pendingAskUser: [] } as never);

        expect(await service.releaseFinished()).toEqual([sandbox.id]);
        const closed = (await service.get(sandbox.id))!;
        expect(closed.status).toBe('parked');
        expect(fs.existsSync(sandbox.rootPath)).toBe(false);
        expect(closed.chats?.[0].resolvedAt).toBeDefined();
        const clone = clonePath(service.sandboxesDir, URL_APP);
        expect(git(clone, 'log', '-1', '--format=%s', sandbox.branch)).toBe('add a.txt');
    });

    describe('a thread that is not finished', () => {
        /** A sandbox whose only recorded PR merged, its chat idle and its work pushed. */
        async function withMergedPr() {
            // The PR state refresh stamps the record with the real clock; keep the test clock beside it.
            now = Date.now();
            const sandbox = await make([URL_APP]);
            commitIn(sandbox.repos[0].path, 'a.txt');
            git(sandbox.repos[0].path, 'push', '-q', 'origin', sandbox.branch);
            await chat('c1', sandbox.workspaceId);
            recordSandboxRepoPullRequest(store, sandbox.workspaceId, 'app', { url: PR_APP, id: 12 });
            states[PR_APP] = 'merged';
            await service.refreshPullRequestStates();
            return sandbox;
        }

        it('keeps a sandbox while its chat has a pending wake-up or cron, and closes it once that is gone', async () => {
            const sandbox = await withMergedPr();
            scheduled.add('c1');
            expect(await service.releaseFinished()).toEqual([]);
            now += 2 * 60 * 60 * 1000;
            expect(await service.releaseFinished()).toEqual([]);
            expect(fs.existsSync(sandbox.rootPath)).toBe(true);
            scheduled.delete('c1');
            expect(await service.releaseFinished()).toEqual([sandbox.id]);
        });

        it('ignores scheduled work of a resolved thread', async () => {
            const sandbox = await withMergedPr();
            await store.updateProcess('c1', { metadata: { workspaceId: sandbox.workspaceId, threadResolution: { resolved: true, at: new Date(now).toISOString() } } } as never);
            scheduled.add('c1');
            expect(await service.releaseFinished()).toEqual([sandbox.id]);
        });

        it('keeps a sandbox whose chat ran after its PR merged until it has been idle, then closes it without resolving the thread', async () => {
            const sandbox = await withMergedPr();
            // The chat carried on (e.g. opened its next PR with gh, which CoC does not record).
            now += 60_000;
            await store.updateProcess('c1', { endTime: new Date(now), lastEventAt: new Date(now).toISOString() } as never);
            now += 20_000;
            expect(await service.releaseFinished()).toEqual([]);
            expect(fs.existsSync(sandbox.rootPath)).toBe(true);
            now += 30 * 60 * 1000;
            expect(await service.releaseFinished()).toEqual([sandbox.id]);
            const closed = (await service.get(sandbox.id))!;
            expect(closed.status).toBe('parked');
            expect(closed.chats?.[0].resolvedAt).toBeUndefined();
        });
    });

    describe('extra worktrees', () => {
        /** A sandbox whose PR merged, with a second worktree on a new branch inside it. */
        async function withExtraWorktree() {
            const sandbox = await make([URL_APP]);
            const main = sandbox.repos[0].path;
            commitIn(main, 'a.txt');
            git(main, 'push', '-q', 'origin', sandbox.branch);
            await chat('c1', sandbox.workspaceId);
            recordSandboxRepoPullRequest(store, sandbox.workspaceId, 'app', { url: PR_APP, id: 12 });
            states[PR_APP] = 'merged';
            await service.refreshPullRequestStates();
            const extra = path.join(sandbox.rootPath, 'next');
            git(main, 'worktree', 'add', '-q', '-b', 'coc/next', extra, sandbox.repos[0].baseSha!);
            git(extra, 'config', 'user.email', 'test@test.com');
            git(extra, 'config', 'user.name', 'Test');
            git(extra, 'config', 'commit.gpgsign', 'false');
            return { sandbox, extra };
        }

        it('keeps a sandbox whose extra worktree has uncommitted changes', async () => {
            const { sandbox, extra } = await withExtraWorktree();
            fs.writeFileSync(path.join(extra, 'wip.txt'), 'wip\n');
            expect(await service.releaseFinished()).toEqual([]);
            const check = await service.closeCheck(sandbox.id);
            expect(check.repos).toEqual([{ name: 'app (coc/next)', uncommitted: true, unpushedCommits: 0 }]);
        });

        it('keeps a sandbox whose extra worktree has commits on no remote branch', async () => {
            const { sandbox, extra } = await withExtraWorktree();
            commitIn(extra, 'b.txt');
            expect(await service.releaseFinished()).toEqual([]);
            expect((await service.closeCheck(sandbox.id)).repos).toEqual([{ name: 'app (coc/next)', uncommitted: false, unpushedCommits: 1 }]);
        });

        it('keeps a sandbox whose extra branch is pushed but not merged, and closes it once that PR merges', async () => {
            const { sandbox, extra } = await withExtraWorktree();
            commitIn(extra, 'b.txt');
            git(extra, 'push', '-q', 'origin', 'coc/next');
            expect(await service.releaseFinished()).toEqual([]);
            expect((await service.closeCheck(sandbox.id)).repos).toEqual([]);
            mergedBranches.add('coc/next');
            expect(await service.releaseFinished()).toEqual([sandbox.id]);
        });

        it('closes a sandbox whose extra worktree is clean and holds nothing new', async () => {
            const { sandbox } = await withExtraWorktree();
            expect(await service.releaseFinished()).toEqual([sandbox.id]);
            expect((await service.get(sandbox.id))!.status).toBe('parked');
        });

        it('keeps ignored personal files in an extra worktree', async () => {
            const { sandbox, extra } = await withExtraWorktree();
            git(extra, 'config', 'core.excludesFile', path.join(tmp, 'excludes'));
            fs.writeFileSync(path.join(tmp, 'excludes'), '.env\n');
            fs.writeFileSync(path.join(extra, '.env'), 'secret\n');
            expect(await service.releaseFinished()).toEqual([]);
            expect(fs.readFileSync(path.join(extra, '.env'), 'utf8')).toBe('secret\n');
        });

        it('ignores worktrees of other sandboxes that share the clone', async () => {
            const { sandbox } = await withExtraWorktree();
            const other = await make([URL_APP], 'Other');
            fs.writeFileSync(path.join(other.repos[0].path, 'wip.txt'), 'wip\n');
            expect(await service.releaseFinished()).toEqual([sandbox.id]);
        });

        it('on a person close, snapshots every worktree and names the branches that hold the work', async () => {
            const { sandbox, extra } = await withExtraWorktree();
            fs.writeFileSync(path.join(extra, 'wip.txt'), 'wip\n');
            await service.park(sandbox.id);
            const closed = (await service.get(sandbox.id))!;
            expect(closed.status).toBe('parked');
            expect(closed.keptBranches).toEqual(['coc/next']);
            const clone = clonePath(service.sandboxesDir, URL_APP);
            expect(git(clone, 'log', '-1', '--format=%s', 'coc/next')).toBe('coc: snapshot before cleanup');
            expect((await service.closeCheck(sandbox.id)).repos).toEqual([{ name: 'app (coc/next)', uncommitted: false, unpushedCommits: 1 }]);
        });

        it('names no kept branch when everything was pushed and merged', async () => {
            const { sandbox } = await withExtraWorktree();
            await service.park(sandbox.id);
            expect((await service.get(sandbox.id))!.keptBranches).toBeUndefined();
        });
    });

    it('keeps a sandbox whose other repo still holds work outside a PR', async () => {
        const sandbox = await make([URL_APP, URL_LIB]);
        commitIn(sandbox.repos[0].path, 'a.txt');
        commitIn(sandbox.repos[1].path, 'b.txt');
        await chat('c1', sandbox.workspaceId);
        recordSandboxRepoPullRequest(store, sandbox.workspaceId, 'app', { url: PR_APP, id: 12 });
        states[PR_APP] = 'closed';
        await service.refreshPullRequestStates();
        expect(await service.releaseFinished()).toEqual([]);
    });

    it('records PRs a chat opened with gh or the tool, newest per repo, matched by origin', async () => {
        const sandbox = await make([URL_APP, URL_LIB]);
        const turns = [{
            role: 'assistant',
            toolCalls: [
                { id: 't1', name: 'bash', args: { command: 'gh pr create --fill' }, result: 'https://github.com/acme/app/pull/12\n', status: 'completed' },
                { id: 't2', name: 'bash', args: { command: 'gh pr create --fill' }, result: 'https://github.com/acme/app/pull/15\n', status: 'completed' },
                { id: 't3', name: 'create_pull_request', args: {}, result: JSON.stringify({ success: true, url: 'https://github.com/acme/lib/pull/3', id: 3 }), status: 'completed' },
                { id: 't4', name: 'bash', args: { command: 'gh pr create --fill' }, result: 'https://github.com/other/thing/pull/9\n', status: 'completed' },
            ],
        }];
        const reader = { getDatabase: () => store.getDatabase(), getConversationTurns: async () => turns as never };
        expect(await recordDetectedSandboxPullRequests(reader, 'c1', sandbox.workspaceId)).toBe(2);
        const repos = (await service.get(sandbox.id))!.repos;
        expect(repos[0].pullRequest).toMatchObject({ url: 'https://github.com/acme/app/pull/15', id: 15, state: 'open' });
        expect(repos[1].pullRequest).toMatchObject({ url: 'https://github.com/acme/lib/pull/3', id: 3 });

        // Running again changes nothing; an older PR never replaces a newer one; other workspaces are ignored.
        expect(await recordDetectedSandboxPullRequests(reader, 'c1', sandbox.workspaceId)).toBe(0);
        expect(recordSandboxPullRequests(store, sandbox.workspaceId, [{ url: PR_APP, number: 12, provider: 'github', owner: 'acme', repo: 'app' }])).toBe(0);
        expect(await recordDetectedSandboxPullRequests(reader, 'c1', 'ws-plain')).toBe(0);
    });

    it('backfills PRs that chats opened before they were recorded, so the sandbox closes once they merge', async () => {
        const sandbox = await make([URL_APP]);
        commitIn(sandbox.repos[0].path, 'a.txt');
        git(sandbox.repos[0].path, 'push', '-q', 'origin', sandbox.branch);
        await chat('c1', sandbox.workspaceId);
        const turns = [{ role: 'assistant', toolCalls: [
            { id: 't1', name: 'bash', args: { command: 'gh pr create --fill' }, result: `${PR_APP}\n`, status: 'completed' },
        ] }];
        const backfillStore = Object.assign(Object.create(store), { getConversationTurns: async (id: string) => (id === 'c1' ? turns : []) as never });
        expect(await backfillSandboxPullRequests(service, backfillStore)).toBe(1);
        expect((await service.get(sandbox.id))!.repos[0].pullRequest).toMatchObject({ url: PR_APP, id: 12 });
        // Already recorded: nothing to scan again.
        expect(await backfillSandboxPullRequests(service, backfillStore)).toBe(0);
        states[PR_APP] = 'merged';
        await service.refreshPullRequestStates();
        expect(await service.releaseFinished()).toEqual([sandbox.id]);
    });

    it('binds PRs a sandbox chat opened with gh to that chat, keeping an existing owner', async () => {
        const sandbox = await make([URL_APP]);
        const turns = [{ role: 'assistant', toolCalls: [
            { id: 't1', name: 'bash', args: { command: 'gh pr create --fill' }, result: `${PR_APP}\n`, status: 'completed' },
        ] }];
        const reader = { getDatabase: () => store.getDatabase(), getConversationTurns: async () => turns as never };
        const originId = resolveCanonicalOriginId({ workspaceId: sandbox.workspaceId, remoteUrl: 'https://github.com/acme/app' });
        expect(await bindDetectedSandboxPullRequests(reader, 'queue_c1', sandbox.workspaceId)).toEqual([{ originId, prId: '12' }]);
        const bindings = new PullRequestChatBindingStore(store.getDatabase());
        expect(bindings.get(originId, '12')?.taskId).toBe('c1');
        // Another chat that reports the same PR does not take it over.
        expect(await bindDetectedSandboxPullRequests(reader, 'c2', sandbox.workspaceId)).toEqual([]);
        expect(bindings.get(originId, '12')?.taskId).toBe('c1');
        expect(await bindDetectedSandboxPullRequests(reader, 'c1', 'ws-plain')).toEqual([]);
    });

    it('lets a sandbox chat claim an unowned sandbox PR when it turns auto-fix on, but never another chat\'s', async () => {
        const sandbox = await make([URL_APP]);
        const originId = resolveCanonicalOriginId({ workspaceId: sandbox.workspaceId, remoteUrl: 'https://github.com/acme/app' });
        const validate = createPrRepairOwnerValidator(store as never, async () => sandbox.workspaceId);
        await validate(sandbox.workspaceId, 'c1', originId, '12');
        const bindings = new PullRequestChatBindingStore(store.getDatabase());
        expect(bindings.get(originId, '12')?.taskId).toBe('c1');
        await expect(validate(sandbox.workspaceId, 'c2', originId, '12')).rejects.toThrow('owner conversation');
        // A repo the sandbox does not hold is never claimed.
        await expect(validate(sandbox.workspaceId, 'c1', 'github_other_repo', '5')).rejects.toThrow('owner conversation');
    });

    it('closes a sandbox with no PR once its chats have been idle 30 minutes, leaving the thread unresolved', async () => {
        const sandbox = await make([URL_APP]);
        commitIn(sandbox.repos[0].path, 'a.txt');
        fs.writeFileSync(path.join(sandbox.repos[0].path, 'wip.txt'), 'x');
        await chat('c1', sandbox.workspaceId);
        // Just finished a turn: keep the folder.
        expect(await service.releaseFinished()).toEqual([]);
        now += 29 * 60 * 1000;
        expect(await service.releaseFinished()).toEqual([]);
        now += 2 * 60 * 1000;
        expect(await service.releaseFinished()).toEqual([sandbox.id]);
        const closed = (await service.get(sandbox.id))!;
        expect(closed.status).toBe('parked');
        expect(closed.chats?.[0].resolvedAt).toBeUndefined();
        // The work is kept on the branch (uncommitted changes as a snapshot commit).
        const clone = clonePath(service.sandboxesDir, URL_APP);
        expect(git(clone, 'log', '-1', '--format=%s', sandbox.branch)).toBe('coc: snapshot before cleanup');
        // A sandbox whose chat never started is left alone.
        const empty = await make([URL_LIB]);
        now += 60 * 60 * 1000;
        expect(await service.releaseFinished()).not.toContain(empty.id);
    });

    it('does not let a restarted failed run hold the sandbox once the thread is resolved', async () => {
        const sandbox = await make([URL_APP]);
        await chat('old', sandbox.workspaceId, { status: 'failed', metadata: { workspaceId: sandbox.workspaceId, restartedAs: { processId: 'queue_new' } } });
        const at = new Date(now).toISOString();
        await chat('new', sandbox.workspaceId, { metadata: { workspaceId: sandbox.workspaceId, threadResolution: { resolved: true, at } } });
        expect(await service.releaseFinished()).toEqual([sandbox.id]);
    });

    it('at the per-repo limit, closes finished sandboxes first, then names the ones holding a slot', async () => {
        maxPerRepo = 1;
        const done = await make([URL_APP], 'Merged work');
        commitIn(done.repos[0].path, 'a.txt');
        git(done.repos[0].path, 'push', '-q', 'origin', done.branch);
        await chat('c1', done.workspaceId);
        recordSandboxRepoPullRequest(store, done.workspaceId, 'app', { url: PR_APP, id: 12 });
        states[PR_APP] = 'merged';
        await service.refreshPullRequestStates();

        // The finished sandbox is closed to make room.
        const next = await make([URL_APP], 'Next task');
        expect(next.status).toBe('ready');
        expect((await service.get(done.id))!.status).toBe('parked');

        await chat('c2', next.workspaceId, { status: 'running' });
        now += 3 * 60 * 60 * 1000;
        let refusal: SandboxError | undefined;
        try {
            await service.create({ repos: [{ url: URL_APP }] }, { local: true });
        } catch (error) {
            refusal = error as SandboxError;
        }
        expect(refusal?.status).toBe(429);
        expect(refusal?.message).toContain('github.com/acme/app already has 1 sandboxes');
        expect(refusal?.message).toContain(`- "Next task" (${next.id}): running, no PR`);
        expect(refusal?.message).toContain('Resolve and close sandbox');
    });
});
