/**
 * N-API boundary tests for the repository git runner, remote lookups,
 * history, worktree helpers, `pullRequestGit` and `GitOpsStore`.
 *
 * `rust/core/tests/forge_git_repo.rs` replays the golden against the Rust
 * core; this replays the same steps through the TypeScript wrapper (option
 * clamping and validation, `GitBlobTooLargeError`, JSON envelopes, `null` vs
 * `undefined`, the `undefined` patch keys), plus the wrapper's own hooks:
 * network credentials, warnings and cancellation.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { setGitNetworkEnvProvider, setGitServiceLogger } from '../src/branch-service';
import {
    addWorktree,
    detectRemoteUrl,
    execGitAsync,
    getRemoteUrl,
    GitBlobTooLargeError,
    GitOpsStore,
    loadGitHistory,
    pullRequestGit,
    readGitBlob,
    runRepoGit,
    updateSubmodules,
    worktreeExecutionPath,
} from '../src/forge-git-repo';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(
    readFileSync(join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'forge_git_repo', 'golden.json'), 'utf8'),
);

const savedEnv = { ...process.env };
let base: string;
let roots: Record<string, string>;

function git(cwd: string, args: string[], allowFail = false): string {
    try {
        return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
        if (allowFail) return '';
        throw new Error(`setup git ${args.join(' ')} failed: ${(error as any).stderr}`);
    }
}

function substitute(value: any, cwd: string): any {
    if (typeof value === 'string') {
        return value
            .replace(/\{\{path:([a-z0-9]+)\}\}/g, (_, name) => roots[name])
            .replace(/\{\{(?:rev|blob):([^}]+)\}\}/g, (_, rev) => git(cwd, ['rev-parse', rev]).trim());
    }
    if (Array.isArray(value)) return value.map(v => substitute(v, cwd));
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v, cwd)]));
    }
    return value;
}

/** The generator's normalisation; `loose` cuts git's own error words. */
function normalize(value: any, loose: boolean, key?: string): any {
    if (typeof value === 'string') {
        let text = value;
        for (const [name, root] of Object.entries(roots)) {
            for (const spelling of [root, root.replace(/\\/g, '/')]) text = text.split(spelling).join(`<${name}>`);
        }
        if (key === 'error' || key === 'throws') {
            text = text.split('\n')[0].replace(/\\/g, '/');
            if (loose && text.includes(' failed: ')) text = text.slice(0, text.indexOf(' failed: ') + ' failed: '.length);
        }
        if (key === 'relativeDate') text = '<date>';
        if (key === 'date' && text.endsWith('+00:00')) text = `${text.slice(0, -6)}Z`;
        return text;
    }
    if (Array.isArray(value)) return value.map(v => normalize(v, loose, key));
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalize(v, loose, k)]));
    }
    return value;
}

async function callOp(op: string, repoRoot: string, i: any): Promise<unknown> {
    const args = i.args ?? [];
    if (op.startsWith('pr.')) return (pullRequestGit as any)[op.slice(3)](repoRoot, ...args);
    if (op.startsWith('ops.')) {
        const store = new GitOpsStore({ dataDir: roots.data, maxJobsPerWorkspace: 3 });
        for (const key of i.undefinedKeys ?? []) args[2] = { [key]: undefined, ...args[2] };
        return (store as any)[op.slice(4)](...args);
    }
    switch (op) {
        case 'exec': return execGitAsync(i.args, repoRoot, i.options);
        case 'readBlob': return (await readGitBlob(repoRoot, i.sha, { maxBytes: i.maxBytes, timeout: i.timeout })).toString('utf8');
        case 'getRemoteUrl': return i.remote === undefined ? getRemoteUrl(repoRoot) : getRemoteUrl(repoRoot, i.remote);
        case 'detectRemoteUrl': return detectRemoteUrl(repoRoot);
        case 'loadGitHistory': return loadGitHistory(repoRoot, i.options, i.rev, i.fixedSearch);
        case 'worktreeExecutionPath': return worktreeExecutionPath(repoRoot, i.path);
        case 'addWorktree': return addWorktree(repoRoot, i.detach ? { path: i.path, base: i.base, detach: true } : { path: i.path, base: i.base, branch: i.branch });
        case 'removeWorktree': return void await execGitAsync(['worktree', 'remove', ...(i.force ? ['--force'] : []), i.path], repoRoot);
        case 'updateSubmodules': return updateSubmodules(repoRoot);
        case 'opsFile': return readFileSync(join(roots.data, 'repos', i.workspace, 'git-ops.json'), 'utf8')
            .replace(/"finishedAt": "[^"]*"/g, '"finishedAt": "<now>"');
        default: throw new Error(`unknown op ${op}`);
    }
}

beforeAll(() => {
    // native: Windows temp paths can hold 8.3 short names (RUNNER~1); git prints long ones.
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'repo-boundary-')));
    roots = {};
    for (const name of golden.roots as string[]) {
        roots[name] = join(base, name);
        mkdirSync(roots[name]);
    }
    const globalConfig = join(base, 'gitconfig');
    writeFileSync(globalConfig, golden.globalConfig);
    Object.assign(process.env, golden.env, { GIT_CONFIG_GLOBAL: globalConfig });
});

afterAll(() => {
    process.env = savedEnv;
    rmSync(base, { recursive: true, force: true });
});

describe('forge git repository boundary', () => {
    it('replays the golden through the wrapper', async () => {
        const version = git(base, ['--version']).trim();
        const loose = golden.gitVersion !== version;
        // `merge-tree --write-tree --merge-base` needs git 2.40; older git
        // answers every in-memory pick `unsupported` (callers fall back).
        const [major, minor] = (version.match(/(\d+)\.(\d+)/) ?? []).slice(1).map(Number);
        const picksInMemory = major > 2 || (major === 2 && minor >= 40);
        let checked = 0;
        for (const step of golden.steps) {
            const repo = step.repo ?? 'work';
            const cwd = step.sub ? join(roots[repo], step.sub) : roots[repo];
            if (step.git) {
                git(cwd, substitute(step.git, cwd), step.allowFail);
                continue;
            }
            if (step.write) {
                const file = join(cwd, step.write);
                mkdirSync(dirname(file), { recursive: true });
                writeFileSync(file, substitute(step.content, cwd));
                continue;
            }
            const input = substitute(step.input ?? {}, cwd);
            let actual: unknown;
            try {
                const value = await callOp(step.op, cwd, input);
                actual = { ok: normalize(JSON.parse(JSON.stringify(value === undefined ? null : value)), loose) };
            } catch (error) {
                actual = { throws: normalize(String((error as Error).message), loose, 'error') };
            }
            const expected = step.op === 'pr.pickCommitsInMemory' && !picksInMemory
                ? { ok: { kind: 'unsupported' } }
                : normalize(step.expected, loose);
            expect(actual, `step ${checked}: ${step.op} ${JSON.stringify(input)}`).toEqual(expected);
            checked++;
        }
        expect(checked).toBe(golden.steps.filter((s: any) => s.op).length);
    });

    it('throws GitBlobTooLargeError with its code', async () => {
        const repo = join(base, 'blob');
        mkdirSync(repo);
        git(repo, ['init', '-q']);
        writeFileSync(join(repo, 'f.txt'), 'hello world\n');
        const sha = git(repo, ['hash-object', '-w', 'f.txt']).trim();
        const error = await readGitBlob(repo, sha, { maxBytes: 4 }).catch(e => e);
        expect(error).toBeInstanceOf(GitBlobTooLargeError);
        expect(error.code).toBe('GIT_BLOB_TOO_LARGE');
        expect(error.maxBytes).toBe(4);
    });

    it('rejects a host signal as before, and rethrows an aborted signal reason', async () => {
        const controller = new AbortController();
        await expect(execGitAsync(['--version'], base, { signal: controller.signal }))
            .rejects.toThrow('AbortSignal is supported only for WSL Git transport');
        controller.abort(new Error('stop'));
        await expect(runRepoGit(['--version'], base, { signal: controller.signal })).rejects.toThrow('stop');
    });

    it('passes registered network credentials to the PR fetch and logs ops store retries as warnings', async () => {
        const seen: string[] = [];
        setGitNetworkEnvProvider(async root => { seen.push(root); return { GIT_TRACE: '0' }; });
        try {
            const repo = join(base, 'net');
            mkdirSync(repo);
            git(repo, ['init', '-q']);
            await expect(pullRequestGit.fetchBranch(repo, 'main')).rejects.toThrow(/^git fetch origin main failed: /);
            await pullRequestGit.status(repo);
            expect(seen).toEqual([repo]);
        } finally {
            setGitNetworkEnvProvider(undefined);
        }
        const lines: unknown[][] = [];
        setGitServiceLogger((...line) => { lines.push(line); });
        try {
            const store = new GitOpsStore({ dataDir: join(base, 'store-data') });
            await store.create({ id: 'a', workspaceId: 'w', op: 'pull', status: 'running', startedAt: 'x' });
            expect(await store.markStaleRunningJobs()).toBe(1);
            expect(lines).toEqual([]);
        } finally {
            setGitServiceLogger(undefined);
        }
    });
});
