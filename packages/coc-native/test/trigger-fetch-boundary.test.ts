/**
 * N-API boundary tests for coc's PR trigger fetchers.
 *
 * `rust/core/tests/trigger_fetch.rs` pins the Rust core against the
 * TypeScript it replaced (`ci-log-fetcher`, `pr-settled-wake`,
 * `pr-status-fetcher`). This replays the same golden through the wrapper
 * with a mock `fetch`, so the host transport, the requests (order, method,
 * headers) and the shapes callers see (optional fields and their key order)
 * are checked as callers see them.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
    branchMergedTarget,
    collectFailingRuns,
    fetchCiFailureLogs,
    pickPrSettledWake,
    prRepoName,
    prServicePlan,
    prStatusSnapshot,
    rerunCiFailedJobs,
    type AccountsFetch,
} from '../src/index';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const golden: any = JSON.parse(
    readFileSync(join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'trigger_fetch', 'golden.json'), 'utf8'),
);

/** Answers from the recorded responses (404 otherwise) and records each call as the golden did. */
function mockFetch(responses: Record<string, { status?: number; body?: string; error?: string }>) {
    const calls: Array<{ method: string; url: string; headers: Record<string, string> }> = [];
    const fetch: AccountsFetch = async (url, init = {}) => {
        calls.push({ method: init.method ?? 'GET', url, headers: { ...(init.headers ?? {}) } });
        const entry = responses[url] ?? { status: 404, body: 'Not Found' };
        if (entry.error) throw new Error(entry.error);
        return {
            ok: entry.status! >= 200 && entry.status! < 300,
            status: entry.status!,
            headers: { get: () => null },
            text: async () => entry.body!,
            json: async () => JSON.parse(entry.body!),
        };
    };
    return { fetch, calls };
}

/** The token coc resolves for a run; `THROW`, null, empty and missing skip it. */
function tokenFor(tokens: Record<string, string | null>, run: { host: string; owner: string; repo: string }): string | undefined {
    const token = tokens[`https://${run.host}/${run.owner}/${run.repo}`];
    return token && token !== 'THROW' ? token : undefined;
}

describe('fetchCiFailureLogs', () => {
    it.each(golden.logs.map((c: { name: string }) => [c.name, c]))('%s', async (_name, c: any) => {
        const { fetch, calls } = mockFetch(c.responses);
        const runs = collectFailingRuns(c.checks).flatMap(run => {
            const token = tokenFor(c.tokens, run);
            return token ? [{ run, token }] : [];
        });
        const { logs } = await fetchCiFailureLogs(runs, {
            fetch,
            ...(c.maxLines !== undefined ? { maxLines: c.maxLines } : {}),
            ...(c.maxJobLines !== undefined ? { maxJobLines: c.maxJobLines } : {}),
        });
        expect(calls).toEqual(c.calls);
        // JSON text: the key order callers see is the old one.
        expect(JSON.stringify(logs ?? null)).toBe(JSON.stringify(c.result));
    });

    it('resolves undefined without runs and reports a failing run for the debug log', async () => {
        await expect(fetchCiFailureLogs([])).resolves.toEqual({ debug: [] });
        const { fetch } = mockFetch({});
        const found = await fetchCiFailureLogs([{ run: { host: 'github.com', owner: 'o', repo: 'r', runId: '9' }, token: 't' }], { fetch });
        expect(found).toEqual({
            debug: ['[CiLogFetcher] run 9 logs failed: GET https://api.github.com/repos/o/r/actions/runs/9/jobs?filter=latest&per_page=100 returned 404'],
        });
    });
});

describe('rerunCiFailedJobs', () => {
    it.each(golden.reruns.map((c: { name: string }) => [c.name, c]))('%s', async (_name, c: any) => {
        const { fetch, calls } = mockFetch(c.responses);
        const token = tokenFor(c.tokens, c.run);
        const ok = token ? (await rerunCiFailedJobs(c.run, token, { fetch })) === undefined : false;
        expect(calls).toEqual(c.calls);
        expect(ok).toBe(c.result);
    });
});

describe('pickPrSettledWake', () => {
    it.each(golden.wakes.map((c: { name: string }) => [c.name, c]))('%s', (_name, c: any) => {
        const wake = pickPrSettledWake(c.wakeups.filter((w: { agent: boolean }) => w.agent), c.settled);
        expect(wake ? [wake] : []).toEqual(c.fired);
    });
});

describe('prStatusSnapshot', () => {
    it.each(golden.snapshots.map((c: unknown, i: number) => [i, c]))('case %i', (_i, c: any) => {
        const mergedAt = c.mergedAt === undefined ? undefined
            : 'date' in c.mergedAt ? new Date(c.mergedAt.date === null ? NaN : c.mergedAt.date) : c.mergedAt.other;
        const snapshot = prStatusSnapshot(c.pr, {
            status: c.status,
            ...(c.title !== undefined ? { title: c.title } : {}),
            ...(c.raw !== undefined ? { raw: c.raw } : {}),
            ...(mergedAt !== undefined ? { mergedAt } : {}),
        });
        expect(JSON.stringify(snapshot)).toBe(JSON.stringify(c.snapshot));
    });
});

describe('PR service plan', () => {
    it('reads GitHub with the owner and repo, ADO in the PR organization', () => {
        expect(prServicePlan({ provider: 'github', host: 'github.com', repoPath: 'o/r' }))
            .toEqual({ remoteUrl: 'https://github.com/o/r', provider: 'github', owner: 'o', repo: 'r' });
        expect(prServicePlan({ provider: 'ado', host: 'dev.azure.com', repoPath: 'my org/proj/repo' })).toEqual({
            remoteUrl: 'https://dev.azure.com/my org/proj/_git/repo', provider: 'ado',
            orgUrl: 'https://dev.azure.com/my%20org', project: 'proj', repo: 'repo',
        });
        expect(prServicePlan({ provider: 'ado', host: 'contoso.visualstudio.com', repoPath: 'contoso/proj/repo' }))
            .toMatchObject({ orgUrl: 'https://contoso.visualstudio.com', remoteUrl: 'https://dev.azure.com/contoso/proj/_git/repo' });
        expect(prRepoName('org/proj/repo')).toBe('repo');
    });

    it('finds the repository of a branch-merged lookup', () => {
        expect(branchMergedTarget('https://github.com/o/r.git')).toMatchObject({ pr: { provider: 'github', repoPath: 'o/r' }, repo: 'o/r' });
        expect(branchMergedTarget('https://dev.azure.com/org/proj/_git/repo/')).toMatchObject({ pr: { provider: 'ado', repoPath: 'org/proj/repo' }, repo: 'repo' });
        expect(branchMergedTarget('https://gitlab.com/o/r')).toBeNull();
    });
});
