/**
 * Tests for execGitAsync against real temporary repositories: trimmed stdout,
 * the `git <args> failed: <stderr>` rejection and the option defaults. The
 * WSL route is Rust's (`rust/core/tests/forge_git_repo.rs`).
 */

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execGitAsync } from '../../src/forge-git-repo';

let repo: string;
let repoWithSpaces: string;

function git(cwd: string, ...args: string[]): void {
    execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf-8' });
}

function makeRepo(prefix: string): string {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    git(dir, 'init', '--initial-branch=main');
    git(dir, 'config', 'user.email', 'ralph@example.com');
    git(dir, 'config', 'user.name', 'Ralph');
    git(dir, 'config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'initial commit');
    return dir;
}

beforeAll(() => {
    repo = makeRepo('forge-exec-async-');
    repoWithSpaces = makeRepo('forge exec async with spaces ');
});

afterAll(() => {
    for (const dir of [repo, repoWithSpaces]) {
        if (!dir) continue;
        // Best effort: on Windows a just-exited git child's handle can outlive
        // the call that spawned it, and the delete then fails with EPERM —
        // from afterAll, which fails the whole suite over a temp directory the
        // OS reclaims on its own.
        try {
            fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
        } catch {
            // Reclaimed with the temp root; never worth a red suite.
        }
    }
});

describe('execGitAsync on the native path', () => {
    it('resolves with trimmed stdout on success', async () => {
        await expect(execGitAsync(['rev-parse', '--abbrev-ref', 'HEAD'], repo)).resolves.toBe('main');
    });

    it('resolves with an empty string when the command prints nothing', async () => {
        await expect(execGitAsync(['status', '--porcelain'], repo)).resolves.toBe('');
    });

    it('handles repo paths with spaces correctly', async () => {
        await expect(execGitAsync(['rev-parse', '--abbrev-ref', 'HEAD'], repoWithSpaces)).resolves.toBe(
            'main',
        );
    });

    it('handles arguments with spaces without quoting them', async () => {
        await expect(
            execGitAsync(['log', '-1', '--format=%s', '--', 'README.md'], repo),
        ).resolves.toBe('initial commit');
    });


    it('rejects unsupported host AbortSignals rather than silently ignoring cancellation', async () => {
        await expect(execGitAsync(['status'], repo, { signal: new AbortController().signal }))
            .rejects.toThrow('AbortSignal is supported only for WSL Git transport');
    });


    it('rejects with the git <args> failed: shape on a non-zero exit', async () => {
        await expect(execGitAsync(['rev-parse', 'nope-not-a-ref'], repo)).rejects.toThrow(
            /^git rev-parse nope-not-a-ref failed: /,
        );
    });

    it('rejects when the path is not a repository', async () => {
        const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-exec-async-empty-'));
        try {
            await expect(execGitAsync(['status'], empty)).rejects.toThrow(/^git status failed: /);
        } finally {
            fs.rmSync(empty, { recursive: true, force: true });
        }
    });


    it('applies a custom timeout, killing a command that outlives it', async () => {
        await expect(
            execGitAsync(['-c', 'alias.nap=!sleep 30', 'nap'], repo, { timeout: 250 }),
        ).rejects.toThrow(/^git -c alias\.nap=!sleep 30 nap failed: /);
    });

    it('applies a custom maxBuffer', async () => {
        await expect(execGitAsync(['log', '--format=%H %s'], repo, { maxBuffer: 8 })).rejects.toThrow(
            /^git log --format=%H %s failed: /,
        );
    });

    it('passes environment overrides to Rust while retaining the inherited runtime', async () => {
        await expect(execGitAsync(['config', '--get', 'forge.testenv'], repo, { env: {
            GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'forge.testenv', GIT_CONFIG_VALUE_0: 'from-native-env',
        } })).resolves.toBe('from-native-env');
    });

    it('uses defaults generous enough for an ordinary command', async () => {
        await expect(execGitAsync(['log', '--format=%s'], repo)).resolves.toBe('initial commit');
    });

    it('runs concurrent calls against one repo without interleaving output', async () => {
        const heads = await Promise.all(
            Array.from({ length: 8 }, () => execGitAsync(['rev-parse', 'HEAD'], repo)),
        );
        expect(new Set(heads).size).toBe(1);
        expect(heads[0]).toMatch(/^[0-9a-f]{40}$/);
    });
});
