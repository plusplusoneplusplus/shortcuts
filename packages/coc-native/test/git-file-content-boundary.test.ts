/**
 * N-API boundary tests for the full-text diff content reads.
 *
 * `rust/core/tests/git_file_content.rs` pins the Rust core against the
 * TypeScript it replaced. This replays the same golden through the wrapper on
 * repositories rebuilt by the shared `scenarios.cjs` (400s arrive as
 * `GitFileRequestError`, 404s as `GitFileNotFoundError`), then checks the
 * caller-owned cache: one entry per working-tree file, misses after a disk
 * edit or a re-stage, commit and range snapshots rechecked against the disk.
 * Git's own error words are compared only up to ` failed: `.
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
    buildProviderFileContent,
    GitFileNotFoundError,
    loadBranchRangeFileDiffContent,
    loadCommitFileDiffContent,
    loadNativeGitFileContent,
    loadPullRequestLocalFileContent,
    loadWorkingTreeFileContent,
    type FileContentCache,
    type WorkingTreeContentStage,
} from '../src/git-file-content';
import { GitFileRequestError, resolveWorkingTreePath, toRepoRelative } from '../src/git-file-history';

/* eslint-disable @typescript-eslint/no-explicit-any */
const fixtures = path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'git_file_content');
const golden: any = JSON.parse(fs.readFileSync(path.join(fixtures, 'golden.json'), 'utf8'));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { build, scrub, bytesOf } = require(path.join(fixtures, 'scenarios.cjs'));

const loose = (message: string): string => {
    const at = message.indexOf(' failed: ');
    return at < 0 ? message : message.slice(0, at);
};

function expected(c: any): unknown {
    for (const key of ['badRequest', 'notFound']) if (c[key] !== undefined) return { [key]: c[key] };
    if (typeof c.error === 'string') return { error: loose(c.error) };
    return { result: c.result };
}

class MapCache implements FileContentCache {
    readonly map = new Map<string, unknown>();
    hits = 0;
    get<T>(key: string): T | undefined {
        if (this.map.has(key)) this.hits++;
        return this.map.get(key) as T | undefined;
    }
    set(key: string, value: unknown): void { this.map.set(key, value); }
    deletePrefix(prefix: string): void {
        for (const key of [...this.map.keys()]) if (key.startsWith(prefix)) this.map.delete(key);
    }
}

let tmp: string;
beforeAll(() => {
    tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'git-file-content-boundary-')));
});
afterAll(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
});

describe('git file content capability', () => {
    it('loads', () => {
        expect(typeof loadNativeGitFileContent().gitResolveWorkingTreeContent).toBe('function');
    });
});

describe('golden replay', () => {
    for (const scenario of golden.scenarios) {
        it(`matches the TypeScript on ${scenario.name}`, async () => {
            const root = path.join(tmp, scenario.name);
            fs.mkdirSync(root);
            const run = build(root, scenario);
            const outcome = async (fn: () => Promise<unknown>): Promise<unknown> => {
                try {
                    return { result: scrub(JSON.parse(JSON.stringify(await fn())), root) };
                } catch (err) {
                    if (err instanceof GitFileRequestError) return { badRequest: err.message };
                    if (err instanceof GitFileNotFoundError) return { notFound: err.resource };
                    return { error: loose(scrub((err as Error).message, root)) };
                }
            };
            const request = (q: any): string => (q.abs !== undefined ? path.join(root, q.abs) : q.path);

            for (const q of scenario.wt) {
                const rel = q.abs ?? q.path;
                const got = await outcome(() => loadWorkingTreeFileContent({
                    requestPath: request(q), absPath: path.join(root, rel), baseAbsPath: path.join(root, q.base ?? rel),
                    repoRoot: root, stage: q.stage as WorkingTreeContentStage,
                }));
                expect(got, `wt ${JSON.stringify(q)}`).toEqual(expected(q));
            }
            for (const q of scenario.commit) {
                const hash = q.hash ?? run(['rev-parse', q.rev]);
                const got = await outcome(() => loadCommitFileDiffContent(root, 'ws', hash, request(q), new MapCache()));
                expect(got, `commit ${JSON.stringify(q)}`).toEqual(expected(q));
            }
            for (const q of scenario.range) {
                const got = await outcome(() => loadBranchRangeFileDiffContent(root, 'ws', 'upstream', q.baseRev, request(q), new MapCache()));
                expect(got, `range ${JSON.stringify(q)}`).toEqual(expected(q));
            }
            for (const q of scenario.pr) {
                if (q.prError !== undefined) continue; // the provider orchestration stays in coc
                const baseSha = q.baseSha ?? run(['rev-parse', q.baseRev]);
                const headSha = q.headSha ?? run(['rev-parse', q.headRev]);
                const got = await outcome(async () => {
                    const abs = resolveWorkingTreePath(root, request(q));
                    if (!abs) throw new GitFileRequestError('Path is outside the workspace or invalid');
                    const local = await loadPullRequestLocalFileContent(root, request(q), toRepoRelative(root, abs), baseSha, headSha);
                    if (local) {
                        expect(q.providerCalled).toBe(false);
                        return local;
                    }
                    expect(q.providerCalled).toBe(true);
                    const p = q.provider;
                    return buildProviderFileContent(request(q), baseSha, headSha,
                        p.status === 'added' ? null : bytesOf(p.base), p.status === 'deleted' ? null : bytesOf(p.head));
                });
                expect(got, `pr ${JSON.stringify(q)}`).toEqual(expected(q));
            }
        }, 120_000);
    }
});

describe('caller-owned cache', () => {
    let repo: string;
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
    const write = (rel: string, text: string) => fs.writeFileSync(path.join(repo, rel), text);
    const wt = (rel: string, stage: WorkingTreeContentStage, cache: MapCache, workspaceId = 'ws1') => loadWorkingTreeFileContent(
        { requestPath: rel, absPath: path.join(repo, rel), baseAbsPath: path.join(repo, rel), repoRoot: repo, stage },
        { service: cache, workspaceId },
    );

    beforeAll(() => {
        repo = path.join(tmp, 'cache');
        fs.mkdirSync(repo);
        git('init', '-q', '-b', 'main');
        for (const [k, v] of [['core.autocrlf', 'false'], ['user.name', 'T'], ['user.email', 't@example.com'], ['commit.gpgsign', 'false']]) git('config', k, v);
        write('c.txt', 'one\n');
        git('add', '-A');
        git('commit', '-q', '-m', 'init');
    });

    it('serves a repeat request from cache, echoes the caller path and keeps one entry per file', async () => {
        write('c.txt', 'two\n');
        const cache = new MapCache();
        const first = await wt('c.txt', 'unstaged', cache);
        expect(first.head.content).toBe('two\n');
        const second = await loadWorkingTreeFileContent(
            { requestPath: path.join(repo, 'c.txt'), absPath: path.join(repo, 'c.txt'), baseAbsPath: path.join(repo, 'c.txt'), repoRoot: repo, stage: 'unstaged' },
            { service: cache, workspaceId: 'ws1' },
        );
        expect(cache.hits).toBe(1);
        expect(second.path).toBe(path.join(repo, 'c.txt'));

        write('c.txt', 'three, longer\n');
        expect((await wt('c.txt', 'unstaged', cache)).head.content).toBe('three, longer\n');
        expect(cache.map.size).toBe(1);

        const stamp = new Date(Date.now() + 60_000);
        fs.utimesSync(path.join(repo, 'c.txt'), stamp, stamp);
        await wt('c.txt', 'unstaged', cache);
        expect(cache.hits).toBe(1);
    });

    it('misses after re-staging without a disk change, and keeps stages and workspaces apart', async () => {
        write('c.txt', 'index\n');
        git('add', 'c.txt');
        write('c.txt', 'disk\n');
        const cache = new MapCache();
        expect((await wt('c.txt', 'unstaged', cache)).base.content).toBe('index\n');
        git('add', 'c.txt');
        const after = await wt('c.txt', 'unstaged', cache);
        expect(after.base.content).toBe('disk\n');
        expect(cache.hits).toBe(0);
        await wt('c.txt', 'staged', cache);
        await wt('c.txt', 'unstaged', cache, 'ws2');
        expect(cache.map.size).toBe(3);
    });

    it('rechecks a cached commit snapshot against the disk', async () => {
        write('c.txt', 'committed\n');
        git('add', '-A');
        git('commit', '-q', '-m', 'next');
        const hash = git('rev-parse', 'HEAD');
        const cache = new MapCache();
        expect((await loadCommitFileDiffContent(repo, 'ws', hash, 'c.txt', cache)).modifiedMatchesWorkingCopy).toBe(true);
        write('c.txt', 'edited\n');
        const cached = await loadCommitFileDiffContent(repo, 'ws', hash, path.join(repo, 'c.txt'), cache);
        expect(cache.hits).toBe(1);
        expect(cached.path).toBe(path.join(repo, 'c.txt'));
        expect(cached.modifiedMatchesWorkingCopy).toBe(false);
        expect([...cache.map.values()].every((v: any) => v.modifiedMatchesWorkingCopy === undefined)).toBe(true);
    });
});
