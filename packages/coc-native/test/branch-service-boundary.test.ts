/**
 * N-API boundary tests for `BranchService`.
 *
 * `rust/core/tests/branch_service.rs` replays the golden against the Rust
 * core; this replays the same steps through the TypeScript wrapper, so the
 * crossing (JSON envelope, key order, `null` answers, the one method that
 * rejects) is checked as callers see it. Also: network credentials and the
 * logger hook, which live in the wrapper.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
    BranchService,
    clearGitSafeDirectoryCache,
    ensureGitSafeDirectoryAsync,
    getGitNetworkEnvProvider,
    parsePorcelainV2BranchStatus,
    resolveGitSafeDirectory,
    setGitNetworkEnvProvider,
    setGitServiceLogger,
} from '../src/branch-service';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(
    readFileSync(join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'branch_service', 'golden.json'), 'utf8'),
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
            .replace(/\{\{rev:([^}]+)\}\}/g, (_, rev) => git(roots[repo], ['rev-parse', rev]).trim())
            .replace(/\{\{patches:([^}]+)\}\}/g, (_, revs: string) => revs.split(',').map(rev =>
                git(roots[repo], ['format-patch', '-1', '--stdout', '--no-stat', rev])).join('\n'));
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
        if (key === 'error' || key === 'message') {
            text = text.split('\n')[0].replace(/\\/g, '/').replace(/(tmp-[a-z-]+-)[A-Za-z0-9]{6}/g, '$1XXXXXX');
            const cut = text.indexOf(' failed: ');
            if (loose && cut >= 0) text = text.slice(0, cut + ' failed: '.length);
        }
        if (key === 'lastCommitDate') text = '<date>';
        // Newer git prints a UTC `%aI` as `Z` instead of `+00:00`; both
        // implementations pass git's text through.
        if (key === 'authorDate') text = text.replace(/\+00:00$/, 'Z');
        if (key === 'patch') text = text.replace(/\n-- \n[^\n]*\n+(?=From |$)/g, '\n-- \n<version>\n');
        return text;
    }
    if (Array.isArray(value)) return value.map(v => normalize(v, loose, key));
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalize(v, loose, k)]));
    }
    return value;
}

function invoke(service: BranchService, op: string, repoRoot: string, i: any): Promise<unknown> {
    if (op === 'parsePorcelainV2BranchStatus') return parsePorcelainV2BranchStatus(i.output);
    const args: Record<string, unknown[]> = {
        getRepositoryStatus: [], getLocalBranches: [], getRemoteBranches: [], getAllBranches: [],
        getBranchStatus: [i.hasUncommittedChanges],
        getLocalBranchCount: [i.searchPattern], getRemoteBranchCount: [i.searchPattern],
        getLocalBranchesPaginated: [i.options], getRemoteBranchesPaginated: [i.options],
        searchBranches: [i.searchPattern, i.limit],
        switchBranch: [i.branchName, i.options], createBranch: [i.branchName, i.checkout],
        deleteBranch: [i.branchName, i.force], renameBranch: [i.oldName, i.newName],
        mergeBranch: [i.branchName], push: [i.setUpstream], pushUpTo: [i.commitHash],
        pull: [i.rebase], pullCurrentBranch: [i.rebase], rebaseAutosquash: [],
        fetch: [i.remote], fetchCurrentBranch: [], stashChanges: [i.message],
        cherryPick: [i.hash, i.options], exportCommitPatch: [i.hash], exportCommitPatches: [i.hashes],
        applyCommitPatch: [i.patchBody, i.options], popStash: [], amendCommitMessage: [i.title, i.body],
        hasUncommittedChanges: [], getRepoState: [], rebaseContinue: [], rebaseAbort: [],
        mergeContinue: [], mergeAbort: [], rewordCommit: [i.hash, i.title], dropCommit: [i.hash],
    };
    return (service as any)[op](repoRoot, ...args[op]);
}

beforeAll(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'branch-boundary-')));
    roots = {};
    for (const name of ['work', 'origin', 'empty', 'plain']) {
        roots[name] = join(base, name);
        mkdirSync(roots[name]);
    }
    const globalConfig = join(base, 'gitconfig');
    writeFileSync(globalConfig, '');
    Object.assign(process.env, golden.env, { GIT_CONFIG_GLOBAL: globalConfig });
});

afterAll(() => {
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    setGitNetworkEnvProvider(undefined);
    setGitServiceLogger(undefined);
    rmSync(base, { recursive: true, force: true });
});

describe('BranchService through the addon', () => {
    it('answers every golden step like the TypeScript did', async () => {
        const loose = git(base, ['--version']).trim() !== golden.gitVersion;
        const service = new BranchService();
        let checked = 0;
        for (const step of golden.steps) {
            const repo = step.repo ?? 'work';
            if (step.git) {
                git(roots[repo], substitute(step.git, repo), step.allowFail);
                continue;
            }
            if (step.write) {
                writeFileSync(join(roots[repo], step.write), step.content);
                continue;
            }
            const input = substitute(step.input ?? {}, repo);
            let actual: unknown;
            try {
                actual = { ok: normalize(JSON.parse(JSON.stringify(await invoke(service, step.op, roots[repo], input) ?? null)), loose) };
            } catch (error) {
                actual = { throws: normalize((error as Error).message, loose, 'error') };
            }
            const expected = normalize(step.expected, loose);
            // Stringified, so key order is compared too.
            expect(JSON.stringify(actual), `${checked}: ${step.op} ${JSON.stringify(input)}`).toBe(JSON.stringify(expected));
            checked++;
        }
        expect(checked).toBe(158);
    }, 180_000); // ~200 git spawns; Windows runners take about a minute.

    it('layers the registered network credentials onto network commands only', async () => {
        const trace = join(base, 'trace.log');
        const seen: string[] = [];
        setGitNetworkEnvProvider(async repoRoot => {
            seen.push(repoRoot);
            return { GIT_TRACE: trace };
        });
        expect(getGitNetworkEnvProvider()).toBeDefined();
        const service = new BranchService();
        expect(await service.fetch(roots.work, 'origin')).toEqual({ success: true });
        expect(existsSync(trace)).toBe(true);
        await service.fetchCurrentBranch(roots.work);
        rmSync(trace);
        expect(await service.hasUncommittedChanges(roots.work)).toBe(false);
        expect(existsSync(trace)).toBe(false);
        expect(seen).toEqual([roots.work, roots.work]);

        setGitNetworkEnvProvider(async () => { throw new Error('no token'); });
        expect(await service.fetch(roots.work)).toEqual({ success: false, error: 'no token' });
        expect(await service.fetchCurrentBranch(roots.work)).toEqual({ success: false, error: 'no token' });
        setGitNetworkEnvProvider(undefined);
    });

    it('forwards what an operation logged to the registered logger', async () => {
        const lines: Array<[string, string, string | undefined]> = [];
        setGitServiceLogger((category, message, error) => lines.push([category, message, error?.message]));
        const result = await new BranchService().switchBranch(roots.work, 'no-such-branch-here');
        expect(result.success).toBe(false);
        expect(lines).toEqual([['Git', 'Failed to switch to branch no-such-branch-here', result.error]]);
        setGitServiceLogger(undefined);
    });

    it('resolves no safe.directory entry off Windows', async () => {
        clearGitSafeDirectoryCache();
        if (process.platform !== 'win32') {
            expect(await resolveGitSafeDirectory(String.raw`\\wsl$\Ubuntu\home\me\repo`)).toBeUndefined();
        }
        await expect(ensureGitSafeDirectoryAsync(roots.work)).resolves.toBeUndefined();
    });
});
