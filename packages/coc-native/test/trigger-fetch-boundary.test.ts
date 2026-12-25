/**
 * N-API boundary tests for coc's pull request reads.
 *
 * `rust/core/tests/trigger_fetch.rs` pins the Rust core against the
 * TypeScript it replaced (`pr-settled-wake`, `pr-status-fetcher`). This
 * replays its part of the golden through the wrapper, so the shapes callers
 * see (optional fields and their key order) are checked as callers see them.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
    branchMergedTarget,
    pickPrSettledWake,
    prRepoName,
    prServicePlan,
    prStatusSnapshot,
} from '../src/index';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const golden: any = JSON.parse(
    readFileSync(join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'trigger_fetch', 'golden.json'), 'utf8'),
);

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
