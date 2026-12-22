/**
 * N-API boundary tests for `WorkingTreeService`, `GitRangeService` and the
 * local patch loaders.
 *
 * `rust/core/tests/forge_git_services.rs` replays the golden against the Rust
 * core; this replays the same steps through the TypeScript wrapper, so the
 * crossing (JSON envelope, key order, `Map`s, rejections, forwarded log
 * lines) is checked as callers see it. Also: cancellation and the
 * default-branch cache, which live in the wrapper.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { setGitServiceLogger } from '../src/branch-service';
import {
    GitRangeService,
    loadCommitFiles,
    loadCommitPatch,
    loadCommitShowPatch,
    loadComparisonPatch,
    loadRangePatch,
    loadWorkingTreePatch,
    parseFullDiffAsync,
    WorkingTreeService,
} from '../src/forge-git-services';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(
    readFileSync(join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'forge_git_services', 'golden.json'), 'utf8'),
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

function substitute(value: any, repo: string): any {
    if (typeof value === 'string') {
        return value
            .replace(/\{\{path:([a-z]+)\}\}/g, (_, name) => roots[name])
            .replace(/\{\{diff:([^}]+)\}\}/g, (_, range) => git(roots[repo], ['diff', '--no-color', range]));
    }
    if (Array.isArray(value)) return value.map(v => substitute(v, repo));
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v, repo)]));
    }
    return value;
}

/** `generate-golden.cjs`'s normalisation; `loose` cuts git's own words. */
function normalize(value: any, loose: boolean, key?: string): any {
    if (typeof value === 'string') {
        let text = value;
        for (const [name, root] of Object.entries(roots)) {
            for (const spelling of [root, root.replace(/\\/g, '/')]) text = text.split(spelling).join(`<${name}>`);
        }
        if (key === 'filePath' || key === 'originalPath' || key === 'repositoryRoot') text = text.replace(/\\/g, '/');
        if (key === 'error' || key === 'message' || key === 'errors' || key === 'logs' || key === 'throws') {
            text = text.split('\n')[0].replace(/\\/g, '/');
            const cut = text.indexOf(' failed: ');
            if (loose && cut >= 0) text = text.slice(0, cut + ' failed: '.length);
        }
        return text;
    }
    if (Array.isArray(value)) return value.map(v => normalize(v, loose, key));
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalize(v, loose, k)]));
    }
    return value;
}

const patchAnswer = (result: any) => ({
    files: result.files,
    contentByPath: Object.fromEntries(result.contentByPath),
    content: result.content,
    summary: result.summary,
});

async function invoke(op: string, repoRoot: string, i: any): Promise<unknown> {
    const [family, method] = op.split('.');
    if (family === 'wt') {
        const service = new WorkingTreeService() as any;
        const args: Record<string, unknown[]> = {
            getAllChanges: [i.options], stageFile: [i.filePath], stageFiles: [i.filePaths],
            unstageFile: [i.filePath], unstageFiles: [i.filePaths], discardChanges: [i.filePath],
            discardAll: [], getFileDiff: [i.filePath, i.staged], deleteUntrackedFile: [i.filePath],
            revertChange: [i.request], getCommitContext: [], commitChanges: [i.message],
        };
        return service[method](repoRoot, ...args[method]);
    }
    if (family === 'range') {
        const service = new GitRangeService(i.config) as any;
        const args: Record<string, unknown[]> = {
            getCurrentBranch: [], getDefaultRemoteBranch: [], getUpstreamBranch: [],
            getMergeBase: [i.ref1, i.ref2], countCommitsAhead: [i.baseRef, i.headRef],
            getChangedFiles: [i.baseRef, i.headRef], getDiffStats: [i.baseRef, i.headRef],
            resolveBaseRef: [i.baseMode], detectCommitRange: [i.options],
            getFileDiff: [i.baseRef, i.headRef, i.filePath], getFileAtRef: [i.ref, i.filePath],
            getRangeDiff: [i.baseRef, i.headRef],
        };
        return service[method](repoRoot, ...args[method]);
    }
    switch (method) {
        case 'loadRangePatch': return patchAnswer(await loadRangePatch(repoRoot, i.base, i.head, i.filePath, i.options));
        case 'loadComparisonPatch': return patchAnswer(await loadComparisonPatch(repoRoot, i.base, i.head, i.filePath, i.options));
        case 'loadCommitPatch': return patchAnswer(await loadCommitPatch(repoRoot, i.commit, i.filePath, i.options));
        case 'loadCommitShowPatch': return patchAnswer(await loadCommitShowPatch(repoRoot, i.commit, i.filePath, i.options));
        case 'loadWorkingTreePatch': return patchAnswer(await loadWorkingTreePatch(repoRoot, i.scope, i.filePath, i.options));
        case 'loadCommitFiles': return loadCommitFiles(repoRoot, i.commit);
        case 'parseFullDiffAsync': {
            const parsed = await parseFullDiffAsync(i.raw);
            return { files: parsed.files, contentByPath: Object.fromEntries(parsed.contentByPath) };
        }
    }
    throw new Error(`unknown op ${op}`);
}

beforeAll(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'git-services-boundary-')));
    roots = {};
    for (const name of ['work', 'origin', 'empty', 'plain']) {
        roots[name] = join(base, name);
        mkdirSync(roots[name]);
    }
    roots.missing = join(base, 'missing');
    const globalConfig = join(base, 'gitconfig');
    writeFileSync(globalConfig, '');
    Object.assign(process.env, golden.env, { GIT_CONFIG_GLOBAL: globalConfig });
});

afterAll(() => {
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    setGitServiceLogger(undefined);
    rmSync(base, { recursive: true, force: true });
});

describe('git services through the addon', () => {
    it('answers and logs every golden step like the TypeScript did', async () => {
        const loose = git(base, ['--version']).trim() !== golden.gitVersion;
        let logs: unknown[][] = [];
        setGitServiceLogger((category, message, error, level) => {
            logs.push(error ? [level ?? 'error', category, message, error.message] : [level ?? 'error', category, message]);
        });
        let checked = 0;
        for (const step of golden.steps) {
            const repo = step.repo ?? 'work';
            const at = (rel: string) => join(roots[repo], rel);
            if (step.git) {
                git(roots[repo], substitute(step.git, repo), step.allowFail);
                continue;
            }
            if (step.write) {
                mkdirSync(dirname(at(step.write)), { recursive: true });
                writeFileSync(at(step.write), step.content);
                continue;
            }
            if (step.mkdir) {
                mkdirSync(at(step.mkdir), { recursive: true });
                continue;
            }
            if (step.rm) {
                rmSync(at(step.rm), { recursive: true, force: true });
                continue;
            }
            const input = substitute(step.input ?? {}, repo);
            logs = [];
            let actual: any;
            try {
                actual = { ok: normalize(JSON.parse(JSON.stringify(await invoke(step.op, roots[repo], input) ?? null)), loose) };
            } catch (error) {
                actual = { throws: normalize((error as Error).message, loose, 'error') };
            }
            actual.logs = normalize(logs, loose, 'message');
            const expected = normalize(step.expected, loose);
            // Stringified, so key order is compared too.
            expect(JSON.stringify(actual), `${checked}: ${step.op} ${JSON.stringify(input)}`).toBe(JSON.stringify(expected));
            checked++;
        }
        expect(checked).toBe(145);
        setGitServiceLogger(undefined);
    }, 240_000); // several hundred git spawns; Windows runners are slow.

    it('rejects with the signal reason once aborted, without running git', async () => {
        const controller = new AbortController();
        const reason = new Error('stop');
        controller.abort(reason);
        await expect(loadRangePatch(roots.work, 'HEAD~1', 'HEAD', undefined, { signal: controller.signal })).rejects.toBe(reason);
        await expect(new GitRangeService().detectCommitRange(roots.work, { signal: controller.signal })).rejects.toBe(reason);
        await expect(new GitRangeService().getRangeDiff(roots.work, 'HEAD~1', 'HEAD', controller.signal)).rejects.toBe(reason);
    });

    it('caches a remote default branch per instance until invalidated', async () => {
        const service = new GitRangeService();
        expect(await service.getDefaultRemoteBranch(roots.work)).toBe('origin/main');
        git(roots.work, ['update-ref', '-d', 'refs/remotes/origin/main']);
        expect(await service.getDefaultRemoteBranch(roots.work)).toBe('origin/main');
        expect(await new GitRangeService().getDefaultRemoteBranch(roots.work)).not.toBe('origin/main');
        service.invalidateCache(roots.work);
        expect(await service.getDefaultRemoteBranch(roots.work)).not.toBe('origin/main');
        expect(await service.getDefaultRemoteBranch(roots.missing)).toBeNull();
    });
});
