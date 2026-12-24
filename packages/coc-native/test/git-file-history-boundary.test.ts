/**
 * N-API boundary tests for a file's history, blame and the working-tree path
 * rules.
 *
 * `rust/core/tests/git_file_history.rs` pins the Rust core against the
 * TypeScript it replaced. This replays the same golden through the wrapper:
 * the path helpers in both flavours (win32 requests whose answer depends on
 * the process's own cwd — rooted without a drive, or drive-relative — are
 * left to the Rust replay, which pins a drive-letter cwd), and the scenarios
 * on rebuilt repositories, with 400s arriving as `RuleError`. Git's
 * own error words are compared only up to ` failed: `.
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
    loadNativeGitFileHistory,
    resolveWorkingTreePath,
    toRepoRelative,
} from '../src/git-file-history';
import { readGit } from '../src/git-reads';
import { RuleError } from '../src/rules';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'git_file_history', 'golden.json'), 'utf8'),
);

const loose = (message: string): string => {
    const at = message.indexOf(' failed: ');
    return at < 0 ? message : message.slice(0, at);
};

function expected(c: any): unknown {
    if (typeof c.badRequest === 'string') return { badRequest: loose(c.badRequest) };
    if (typeof c.error === 'string') return { error: loose(c.error) };
    return { result: c.result };
}

/** A commit's file diff answers the patch as `diff`, and every failure as a 400 that names the read. */
function renamed(c: any): unknown {
    const failure = c.badRequest ?? c.error;
    return typeof failure === 'string'
        ? { badRequest: loose(`Failed to get commit file diff: ${failure}`) }
        : { result: c.result };
}

async function outcome(fn: () => Promise<unknown>): Promise<unknown> {
    try {
        return { result: JSON.parse(JSON.stringify(await fn())) };
    } catch (err) {
        if (err instanceof RuleError) return { badRequest: loose(err.message) };
        return { error: loose((err as Error).message) };
    }
}

describe('git file history capability', () => {
    it('loads', () => {
        expect(typeof loadNativeGitFileHistory().gitResolveWorkingTreePath).toBe('function');
    });
});

describe('working-tree paths', () => {
    const cwdDependent = (request: string) => /^[\\/](?![\\/])/.test(request) || /^[A-Za-z]:(?![\\/])/.test(request);

    for (const [flavour, platform] of [['posix', 'linux'], ['win32', 'win32']] as const) {
        it(`resolve like path.${flavour}`, () => {
            for (const c of golden.paths[flavour].resolve) {
                if (flavour === 'win32' && cwdDependent(c.request)) continue;
                expect(resolveWorkingTreePath(c.root, c.request, platform), `${c.root} ${JSON.stringify(c.request)}`).toBe(c.result);
            }
        });

        it(`relative like path.${flavour}`, () => {
            for (const c of golden.paths[flavour].relative) {
                expect(toRepoRelative(c.root, c.abs, platform), `${c.root} ${c.abs}`).toBe(c.result);
            }
        });
    }
});

describe('scenarios', () => {
    let tmp: string;
    const roots = new Map<string, string>();

    beforeAll(() => {
        tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'git-file-history-boundary-')));
        const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(tmp, 'gitconfig-none') };
        for (const scenario of golden.scenarios) {
            const root = path.join(tmp, scenario.name);
            fs.mkdirSync(root);
            roots.set(scenario.name, root);
            if (scenario.noRepo) continue;
            const run = (args: string[], extra: Record<string, string> = {}) =>
                execFileSync('git', args, { cwd: root, env: { ...env, ...extra }, stdio: 'pipe' });
            run(['init', '-q', '-b', 'main']);
            for (const [k, v] of [['core.autocrlf', 'false'], ['user.name', 'Dev Tester'], ['user.email', 'dev@example.com'], ['commit.gpgsign', 'false']]) {
                run(['config', k, v]);
            }
            let n = 0;
            for (const step of scenario.steps) {
                const date = `${golden.baseTime + n * 3600} +0200`;
                if (step.write) {
                    fs.mkdirSync(path.dirname(path.join(root, step.write)), { recursive: true });
                    fs.writeFileSync(path.join(root, step.write), step.content);
                } else if (step.git) {
                    run(step.git, { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
                    n++;
                } else if (step.commit) {
                    run(['add', '-A']);
                    run(['commit', '-q', '-m', step.commit], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
                    n++;
                }
            }
        }
    }, 120_000);

    afterAll(() => {
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    const request = (root: string, q: any): string => (q.abs !== undefined ? path.join(root, q.abs) : q.path);

    it('replays history, blame and renamed patches', async () => {
        for (const scenario of golden.scenarios) {
            const root = roots.get(scenario.name)!;
            const repo = { id: scenario.name, rootPath: root };
            for (const q of scenario.history) {
                const got = await outcome(() => readGit(repo, 'fileHistory', { path: request(root, q), limit: q.limit, skip: q.skip }));
                expect(got, `${scenario.name} history ${JSON.stringify(q.path ?? q.abs)}`).toEqual(expected(q));
            }
            for (const q of scenario.blame) {
                const got = await outcome(() => readGit(repo, 'blame', { path: request(root, q) }));
                expect(got, `${scenario.name} blame ${JSON.stringify(q.path ?? q.abs)}`).toEqual(expected(q));
                if (q.result) {
                    const blame = (got as any).result;
                    expect(Object.keys(blame.commits)).toEqual(Object.keys(q.result.commits));
                }
            }
            for (const q of scenario.renamedPatch) {
                const hash = q.hash ?? execFileSync('git', ['rev-parse', q.rev], { cwd: root, encoding: 'utf8' }).trim();
                const got = await outcome(() => readGit(repo, 'commitFileDiff', { hash, oldPath: q.oldPath, path: q.path }));
                expect(got, `${scenario.name} renamed patch ${q.oldPath} -> ${q.path}`).toEqual(renamed(q));
            }
        }
    }, 120_000);
});
