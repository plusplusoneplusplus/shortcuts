/**
 * GitWorktrees: the worktrees CoC makes for isolated runs, against real git in
 * throwaway repos. Creating uses committed objects only and never touches the
 * source checkout; removing keeps the branch and refuses a dirty checkout.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { GitWorktrees } from '@plusplusoneplusplus/coc-native';
import { sharedTestDatabase } from '../../helpers/test-database';

function git(repoRoot: string, ...args: string[]): string {
    return execFileSync('git', ['-C', repoRoot, ...args], { encoding: 'utf-8' }).replace(/\r?\n$/, '');
}

/**
 * Normalize an absolute path for cross-platform comparison against git output.
 * `git worktree list --porcelain` prints POSIX separators and the canonical
 * (long) name, while Windows temp dirs can surface 8.3 short names (RUNNER~1)
 * and OS-native backslashes — realpath + forward slashes reconcile both, and
 * Windows paths compare case-insensitively.
 */
function normalizePath(p: string): string {
    const real = fs.realpathSync.native(p).replace(/\\/g, '/');
    return process.platform === 'win32' ? real.toLowerCase() : real;
}

/** Absolute worktree paths registered in a repo's `worktree list` output. */
function listedWorktreePaths(repoRoot: string): string[] {
    return git(repoRoot, 'worktree', 'list', '--porcelain')
        .split(/\r?\n/)
        .filter(line => line.startsWith('worktree '))
        .map(line => normalizePath(line.slice('worktree '.length)));
}

function initRepo(dir: string): void {
    git(dir, 'init', '-q');
    git(dir, 'config', 'user.email', 'test@test.com');
    git(dir, 'config', 'user.name', 'Test');
    git(dir, 'config', 'commit.gpgsign', 'false');
}

function commitFile(dir: string, name: string, contents: string, message: string): string {
    fs.writeFileSync(path.join(dir, name), contents, 'utf-8');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', message);
    return git(dir, 'rev-parse', '--verify', 'HEAD^{commit}');
}

describe('GitWorktrees', () => {
    let dataDir: string;
    let sourceRepo: string;
    let service: GitWorktrees;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-svc-data-'));
        sourceRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-svc-src-'));
        initRepo(sourceRepo);
        commitFile(sourceRepo, 'README.md', 'hello\n', 'init');

        service = new GitWorktrees(sharedTestDatabase(dataDir), dataDir);
    });

    afterEach(() => {
        // Prune any dangling worktree registrations before removing dirs.
        try { git(sourceRepo, 'worktree', 'prune'); } catch { /* ignore */ }
        fs.rmSync(dataDir, { recursive: true, force: true });
        fs.rmSync(sourceRepo, { recursive: true, force: true });
    });

    describe('createWorktree from current HEAD', () => {
        it('creates an isolated checkout on a coc/ branch based on HEAD', async () => {
            const headSha = git(sourceRepo, 'rev-parse', '--verify', 'HEAD^{commit}');
            const metadata = await service.create(sourceRepo, { workspaceId: 'ws-a', runId: 'run-1', slug: 'My Work Item!' });

            expect(metadata.id).toBe('run-1');
            expect(metadata.workspaceId).toBe('ws-a');
            expect(metadata.baseSha).toBe(headSha);
            expect(metadata.baseRef).toBeUndefined();
            expect(metadata.status).toBe('active');
            expect(metadata.sourceDirty).toBe(false);
            expect(Math.abs(Date.now() - Date.parse(metadata.createdAt))).toBeLessThan(60_000);
            expect(metadata.sourceDirtyWarning).toBeUndefined();

            // Branch shape: coc/<slug>-<8 hex>.
            expect(metadata.branch).toMatch(/^coc\/my-work-item-[0-9a-f]{8}$/);

            // Checkout lives under the repo-scoped data root and has the file.
            expect(metadata.path).toBe(
                path.join(dataDir, 'repos', 'ws-a', 'git-worktrees', 'run-1'),
            );
            expect(fs.existsSync(path.join(metadata.path, 'README.md'))).toBe(true);

            // Registered as a worktree of the source repo.
            expect(listedWorktreePaths(sourceRepo)).toContain(normalizePath(metadata.path));

            // Persisted to the index.
            const stored = service.list('ws-a').find(w => w.id === 'run-1');
            expect(stored?.branch).toBe(metadata.branch);
        });

        it('does not switch the source checkout branch or change its HEAD/dirty state', async () => {
            const branchBefore = git(sourceRepo, 'rev-parse', '--abbrev-ref', 'HEAD');
            const headBefore = git(sourceRepo, 'rev-parse', 'HEAD');

            await service.create(sourceRepo, { workspaceId: 'ws-a', runId: 'run-1' });

            expect(git(sourceRepo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(branchBefore);
            expect(git(sourceRepo, 'rev-parse', 'HEAD')).toBe(headBefore);
            expect(git(sourceRepo, 'status', '--porcelain').trim()).toBe('');
        });
    });

    describe('createWorktree from an explicit baseRef', () => {
        it('resolves a branch name to its commit and records the requested ref', async () => {
            const firstSha = git(sourceRepo, 'rev-parse', '--verify', 'HEAD^{commit}');
            git(sourceRepo, 'branch', 'feature-base');
            commitFile(sourceRepo, 'second.txt', 'two\n', 'second');

            const metadata = await service.create(sourceRepo, { workspaceId: 'ws-a', runId: 'run-2', baseRef: 'feature-base' });

            expect(metadata.baseRef).toBe('feature-base');
            expect(metadata.baseSha).toBe(firstSha);
            // Worktree was based on the first commit → no second.txt.
            expect(fs.existsSync(path.join(metadata.path, 'second.txt'))).toBe(false);
        });

        it('accepts a raw commit SHA as the base', async () => {
            const firstSha = git(sourceRepo, 'rev-parse', '--verify', 'HEAD^{commit}');
            commitFile(sourceRepo, 'second.txt', 'two\n', 'second');

            const metadata = await service.create(sourceRepo, { workspaceId: 'ws-a', runId: 'run-3', baseRef: firstSha });

            expect(metadata.baseSha).toBe(firstSha);
        });

        it('peels an annotated tag to its commit', async () => {
            const sha = git(sourceRepo, 'rev-parse', 'HEAD');
            git(sourceRepo, 'tag', '-a', 'v1', '-m', 'one');
            const metadata = await service.create(sourceRepo, { workspaceId: 'ws-a', runId: 'run-4', baseRef: ' v1 ' });
            expect(metadata).toMatchObject({ baseRef: 'v1', baseSha: sha });
        });

        it('rejects an invalid ref before creating a worktree or branch', async () => {
            await expect(
                service.create(sourceRepo, { workspaceId: 'ws-a', runId: 'run-bad', baseRef: 'no-such-ref' }),
            ).rejects.toThrow(/does not resolve/i);

            // Nothing persisted, no worktree dir, source still has only its main worktree.
            expect(service.list('ws-a')).toEqual([]);
            expect(fs.existsSync(path.join(dataDir, 'repos', 'ws-a', 'git-worktrees', 'run-bad'))).toBe(false);
            const list = git(sourceRepo, 'worktree', 'list', '--porcelain');
            expect(list).not.toContain('run-bad');
        });
    });

    describe('non-Git and failure handling', () => {
        it('rejects a non-Git source folder with a clear error and creates nothing', async () => {
            const plainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-plain-'));
            try {
                await expect(
                    service.create(plainDir, { workspaceId: 'ws-a', runId: 'run-x' }),
                ).rejects.toThrow(/Not a Git repository/i);
                expect(service.list('ws-a')).toEqual([]);
            } finally {
                fs.rmSync(plainDir, { recursive: true, force: true });
            }
        });
    });

    describe('dirty source checkout', () => {
        it('warns but still creates the worktree, leaving source changes in place', async () => {
            fs.writeFileSync(path.join(sourceRepo, 'dirty.txt'), 'uncommitted\n', 'utf-8');

            const metadata = await service.create(sourceRepo, { workspaceId: 'ws-a', runId: 'run-dirty' });

            expect(metadata.sourceDirty).toBe(true);
            expect(metadata.sourceDirtyWarning).toMatch(/uncommitted changes/i);

            // Worktree created; excluded uncommitted file is not present.
            expect(fs.existsSync(metadata.path)).toBe(true);
            expect(fs.existsSync(path.join(metadata.path, 'dirty.txt'))).toBe(false);

            // Source dirty file untouched.
            expect(fs.existsSync(path.join(sourceRepo, 'dirty.txt'))).toBe(true);
            expect(git(sourceRepo, 'status', '--porcelain')).toContain('dirty.txt');
        });
    });

    describe('workspace path scoping', () => {
        it('keeps records + checkouts separate per workspace', async () => {
            await service.create(sourceRepo, { workspaceId: 'ws-a', runId: 'run-a' });
            await service.create(sourceRepo, { workspaceId: 'ws-b', runId: 'run-b' });

            expect(service.list('ws-a').map(r => r.id)).toEqual(['run-a']);
            expect(service.list('ws-b').map(r => r.id)).toEqual(['run-b']);
            expect(fs.existsSync(path.join(dataDir, 'repos', 'ws-a', 'git-worktrees', 'run-a'))).toBe(true);
            expect(fs.existsSync(path.join(dataDir, 'repos', 'ws-b', 'git-worktrees', 'run-b'))).toBe(true);
        });
    });

    it('lists the newest first, and the same after a restart', async () => {
        await service.create(sourceRepo, { workspaceId: 'ws-a', runId: 'a-first' });
        await new Promise(resolve => setTimeout(resolve, 5));
        await service.create(sourceRepo, { workspaceId: 'ws-a', runId: 'b-second' });
        const restarted = new GitWorktrees(sharedTestDatabase(dataDir), dataDir);
        expect(restarted.list('ws-a').map(w => w.id)).toEqual(['b-second', 'a-first']);
    });

    describe('removeWorktree', () => {
        it('removes the checkout, preserves the branch, and marks the record cleaned', async () => {
            const metadata = await service.create(sourceRepo, { workspaceId: 'ws-a', runId: 'run-1' });

            const result = await service.remove('ws-a', 'run-1', sourceRepo);

            expect(result.alreadyCleaned).toBe(false);
            expect(result.worktree.status).toBe('cleaned');
            expect(Date.parse(result.worktree.cleanedAt!)).toBeGreaterThanOrEqual(Date.parse(metadata.createdAt));

            // Checkout gone; branch preserved.
            expect(fs.existsSync(metadata.path)).toBe(false);
            const branches = git(sourceRepo, 'branch', '--list', metadata.branch);
            expect(branches).toContain(metadata.branch);

            // Record retained (history) with cleaned status.
            const stored = service.list('ws-a').find(w => w.id === 'run-1');
            expect(stored?.status).toBe('cleaned');
        });

        it('refuses (non-destructively) to remove a worktree with uncommitted changes', async () => {
            const metadata = await service.create(sourceRepo, { workspaceId: 'ws-a', runId: 'run-1' });
            fs.writeFileSync(path.join(metadata.path, 'scratch.txt'), 'wip\n', 'utf-8');

            await expect(service.remove('ws-a', 'run-1', sourceRepo)).rejects.toThrow();

            // Checkout still present, record still active.
            expect(fs.existsSync(metadata.path)).toBe(true);
            const stored = service.list('ws-a').find(w => w.id === 'run-1');
            expect(stored?.status).toBe('active');
        });

        it('is idempotent when the worktree is already cleaned', async () => {
            await service.create(sourceRepo, { workspaceId: 'ws-a', runId: 'run-1' });
            await service.remove('ws-a', 'run-1', sourceRepo);
            const second = await service.remove('ws-a', 'run-1', sourceRepo);
            expect(second.alreadyCleaned).toBe(true);
        });

        it('throws for an unknown worktree id', async () => {
            await expect(service.remove('ws-a', 'nope', sourceRepo)).rejects.toThrow(/not found/i);
        });
    });
});

describe('GitWorktrees submodules', () => {
    let root: string;
    let sourceRepo: string;
    let libRepo: string;
    let service: GitWorktrees;
    const allowedProtocols = process.env.GIT_ALLOW_PROTOCOL;

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-svc-sub-'));
        libRepo = path.join(root, 'lib');
        sourceRepo = path.join(root, 'app');
        fs.mkdirSync(libRepo);
        fs.mkdirSync(sourceRepo);
        initRepo(libRepo);
        commitFile(libRepo, 'lib.txt', 'lib\n', 'lib');
        initRepo(sourceRepo);
        commitFile(sourceRepo, 'README.md', 'hello\n', 'init');
        // Local submodule URLs need file transport, which git blocks by default.
        process.env.GIT_ALLOW_PROTOCOL = 'file';
        service = new GitWorktrees(sharedTestDatabase(root), path.join(root, 'data'));
    });

    afterEach(() => {
        if (allowedProtocols === undefined) {delete process.env.GIT_ALLOW_PROTOCOL;} else {process.env.GIT_ALLOW_PROTOCOL = allowedProtocols;}
        fs.rmSync(root, { recursive: true, force: true });
    });

    function addSubmodule(url: string): void {
        git(sourceRepo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', url, 'vendor/lib');
        git(sourceRepo, 'commit', '-q', '-m', 'add lib');
    }

    it('inits submodules in the new worktree', async () => {
        addSubmodule(libRepo);
        const metadata = await service.create(sourceRepo, { workspaceId: 'ws-a', runId: 'run-1' });
        expect(fs.readFileSync(path.join(metadata.path, 'vendor', 'lib', 'lib.txt'), 'utf-8')).toBe('lib\n');
    });

    it('still creates the worktree when the submodule cannot be fetched', async () => {
        const gone = path.join(root, 'gone');
        fs.cpSync(libRepo, gone, { recursive: true });
        addSubmodule(gone);
        fs.rmSync(gone, { recursive: true, force: true });
        const metadata = await service.create(sourceRepo, { workspaceId: 'ws-a', runId: 'run-2' });
        expect(metadata.status).toBe('active');
        expect(fs.existsSync(path.join(metadata.path, 'README.md'))).toBe(true);
    });
});
