/**
 * N-API boundary tests for the full-text diff content reads.
 *
 * `rust/core/tests/git_file_content.rs` pins the Rust core against the
 * TypeScript it replaced. This replays the golden's commits and pull requests
 * through the wrappers on repositories rebuilt by the shared `scenarios.cjs`,
 * then checks the native cache: working-tree files miss after a disk edit or
 * a re-stage, and commit and range snapshots are rechecked against the disk.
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
    loadNativeGitFileContent,
    loadPullRequestLocalFileContent,
} from '../src/git-file-content';
import { GitFileRequestError, resolveWorkingTreePath, toRepoRelative } from '../src/git-file-history';
import { forgetGitReads, readGit } from '../src/git-reads';
import { RuleError } from '../src/rules';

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

let tmp: string;
beforeAll(() => {
    tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'git-file-content-boundary-')));
});
afterAll(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
});

describe('git file content capability', () => {
    it('loads', () => {
        expect(typeof loadNativeGitFileContent().gitLoadChangedFileContent).toBe('function');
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
                    if (err instanceof RuleError) return err.status === 404 ? { notFound: err.message.replace(/ not found$/, '') } : { badRequest: err.message };
                    if (err instanceof GitFileRequestError) return { badRequest: err.message };
                    if (err instanceof GitFileNotFoundError) return { notFound: err.resource };
                    return { error: loose(scrub((err as Error).message, root)) };
                }
            };
            const request = (q: any): string => (q.abs !== undefined ? path.join(root, q.abs) : q.path);

            for (const q of scenario.commit) {
                const hash = q.hash ?? run(['rev-parse', q.rev]);
                const got = await outcome(() => readGit({ id: scenario.name, rootPath: root }, 'commitFileDiffContent', { hash, path: request(q) }));
                expect(got, `commit ${JSON.stringify(q)}`).toEqual(expected(q));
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

describe('native cache', () => {
    let repo: string;
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
    const write = (rel: string, text: string) => fs.writeFileSync(path.join(repo, rel), text);
    const ws = () => ({ id: 'cache', rootPath: repo });
    const wt = (stage: string, file = 'c.txt') => readGit(ws(), 'workingTreeFileContent', { path: file, stage });

    beforeAll(() => {
        repo = path.join(tmp, 'cache');
        fs.mkdirSync(repo);
        git('init', '-q', '-b', 'main');
        for (const [k, v] of [['core.autocrlf', 'false'], ['user.name', 'T'], ['user.email', 't@example.com'], ['commit.gpgsign', 'false']]) git('config', k, v);
        write('c.txt', 'one\n');
        git('add', '-A');
        git('commit', '-q', '-m', 'init');
    });

    it('reads a working-tree file again after an edit or a re-stage', async () => {
        write('c.txt', 'two\n');
        expect((await wt('unstaged')).head.content).toBe('two\n');
        const absolute = path.join(repo, 'c.txt');
        expect(await wt('unstaged', absolute)).toMatchObject({ path: absolute, head: { content: 'two\n' } });
        write('c.txt', 'three, longer\n');
        expect((await wt('unstaged')).head.content).toBe('three, longer\n');

        git('add', 'c.txt');
        write('c.txt', 'disk\n');
        expect((await wt('unstaged')).base.content).toBe('three, longer\n');
        expect(await wt('staged')).toMatchObject({ base: { content: 'one\n' }, head: { content: 'three, longer\n' } });
    });

    it('rechecks cached commit and range snapshots against the disk', async () => {
        git('checkout', '-q', '-b', 'feature');
        write('c.txt', 'committed\n');
        git('commit', '-q', '-am', 'next');
        const reads = (file: string) => [
            readGit(ws(), 'commitFileDiffContent', { hash: git('rev-parse', 'HEAD'), path: file }),
            readGit(ws(), 'branchRangeFileDiffContent', { baseMode: 'default-branch', path: file }),
        ];
        for (const content of await Promise.all(reads('c.txt'))) {expect(content).toMatchObject({ base: { content: 'one\n' }, modifiedMatchesWorkingCopy: true });}
        write('c.txt', 'edited\n');
        const absolute = path.join(repo, 'c.txt');
        for (const content of await Promise.all(reads(absolute))) {
            expect(content).toMatchObject({ path: absolute, head: { content: 'committed\n' }, modifiedMatchesWorkingCopy: false });
        }
    });

    it('keeps the commit list until the workspace is forgotten or refreshed', async () => {
        const subjects = async (refresh?: boolean) =>
            (await readGit(ws(), 'listCommits', { limit: 10, skip: 0, refresh })).commits.map(c => c.subject);
        expect(await subjects()).toEqual(['next', 'init']);
        git('commit', '-q', '-am', 'third');
        expect(await subjects()).toEqual(['next', 'init']);
        forgetGitReads('another');
        expect(await subjects()).toEqual(['next', 'init']);
        forgetGitReads('cache');
        expect(await subjects()).toEqual(['third', 'next', 'init']);
        git('commit', '-q', '--allow-empty', '-m', 'fourth');
        expect((await subjects(true))[0]).toBe('fourth');
        git('commit', '-q', '--allow-empty', '-m', 'fifth');
        forgetGitReads();
        expect((await subjects())[0]).toBe('fifth');
    });

    it('rejects with the reason of an aborted signal', async () => {
        const controller = new AbortController();
        controller.abort(new Error('client left'));
        await expect(readGit(ws(), 'commitDiff', { hash: 'HEAD' }, controller.signal)).rejects.toThrow('client left');
    });
});
