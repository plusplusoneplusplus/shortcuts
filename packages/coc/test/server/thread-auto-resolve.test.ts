/**
 * Project threads that resolve themselves: `set_thread_resolved` records a
 * request, and the background sweep resolves the thread once its turn has
 * ended and all its PRs merged, or drops the request when it can't.
 */
import { describe, it, expect } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { NativeDatabase as Database, ThreadResolveRequests } from '@plusplusoneplusplus/coc-native';
import { PullRequestSchema, PullRequestState, type PullRequest } from '@plusplusoneplusplus/coc-api';
import type { AIProcess } from '@plusplusoneplusplus/forge';
import {
    cancelThreadResolveRequest, createSetThreadResolvedTool, resolveRequestedThreads,
} from '../../src/server/processes/thread-auto-resolve';

const THREAD_RESOLVE_REQUEST_MAX_AGE_MS = 14 * 24 * 60 * 60_000;
const THREAD_RESOLVE_SETTLE_MS = 30_000;
const NOW = Date.parse('2026-12-18T12:00:00Z');
const ENDED = new Date(NOW - THREAD_RESOLVE_SETTLE_MS - 1000);

function pr(state: PullRequestState, number = 1): PullRequest {
    return create(PullRequestSchema, { number, url: `https://github.com/o/r/pull/${number}`, state });
}

function setup(processes: Record<string, Partial<AIProcess>>, prs: Record<string, PullRequest[]> = {}) {
    const db = new Database(':memory:');
    const procs = new Map(Object.entries(processes).map(([id, p]) => [id, { id, status: 'completed', endTime: ENDED, metadata: { type: 'chat' }, ...p } as AIProcess]));
    const store = {
        getDatabase: () => db,
        getProcess: async (id: string) => procs.get(id),
        updateProcess: async (id: string, update: Partial<AIProcess>) => { procs.set(id, { ...procs.get(id)!, ...update }); },
    };
    const deps = { store: store as never, pullRequests: async (id: string) => prs[id] ?? [], now: () => NOW };
    const tool = (processId: string) => createSetThreadResolvedTool({ processId, store, now: () => new Date(NOW - 60_000) });
    const resolution = (id: string) => (procs.get(id)?.metadata as { threadResolution?: { resolved: boolean; at: string } }).threadResolution;
    return { db, store, deps, tool, procs, resolution, requests: () => new ThreadResolveRequests(db).list().map(r => r.processId) };
}

async function call(tool: ReturnType<ReturnType<typeof setup>['tool']>, args: { resolved?: boolean }) {
    return (tool.handler as (a: typeof args, i: never) => Promise<unknown>)(args, {} as never);
}

describe('set_thread_resolved (project thread)', () => {
    it('records a request, and resolved: false cancels it', async () => {
        const t = setup({ p1: {} });
        expect(await call(t.tool('p1'), {})).toMatchObject({ resolved: 'pending' });
        expect(t.requests()).toEqual(['p1']);
        expect(await call(t.tool('p1'), { resolved: false })).toMatchObject({ resolved: 'cancelled' });
        expect(t.requests()).toEqual([]);
    });
});

describe('resolveRequestedThreads', () => {
    it('resolves a finished thread with no PRs, or with all its PRs merged', async () => {
        const t = setup({ none: {}, merged: {} }, { merged: [pr(PullRequestState.MERGED, 1), pr(PullRequestState.CLOSED, 2)] });
        await call(t.tool('none'), {});
        await call(t.tool('merged'), {});
        expect(await resolveRequestedThreads(t.deps)).toBe(2);
        expect(t.resolution('none')).toEqual({ resolved: true, at: new Date(NOW).toISOString() });
        expect(t.resolution('merged')?.resolved).toBe(true);
        expect(t.requests()).toEqual([]);
    });

    it('waits while a PR is open, the turn runs or just ended, or the user is asked something', async () => {
        const t = setup({
            open: {},
            running: { status: 'running' },
            justEnded: { endTime: new Date(NOW - 1000) },
            decision: { decisions: [{ id: 'dec_1', question: 'q', options: [], recommended: 0, state: 'open', createdAt: '' }] },
        }, { open: [pr(PullRequestState.MERGED, 1), pr(PullRequestState.OPEN, 2)] });
        for (const id of ['open', 'running', 'justEnded', 'decision']) await call(t.tool(id), {});
        expect(await resolveRequestedThreads(t.deps)).toBe(0);
        expect(t.requests().sort()).toEqual(['decision', 'justEnded', 'open', 'running']);
        expect(t.resolution('open')).toBeUndefined();
    });

    it('drops the request when every PR closed unmerged, the run failed, or it is too old', async () => {
        const t = setup({ closed: {}, failed: { status: 'failed' }, old: {} }, { closed: [pr(PullRequestState.CLOSED)], old: [pr(PullRequestState.OPEN)] });
        await call(t.tool('closed'), {});
        await call(t.tool('failed'), {});
        new ThreadResolveRequests(t.db).request('old', new Date(NOW - THREAD_RESOLVE_REQUEST_MAX_AGE_MS - 1).toISOString());
        new ThreadResolveRequests(t.db).request('gone', new Date(NOW).toISOString());
        expect(await resolveRequestedThreads(t.deps)).toBe(0);
        expect(t.requests()).toEqual([]);
        expect(t.resolution('closed')).toBeUndefined();
        expect(t.resolution('failed')).toBeUndefined();
    });

    it('leaves a thread alone once its request was cancelled (user message, manual Resolve / Reopen)', async () => {
        const t = setup({ p1: {} });
        await call(t.tool('p1'), {});
        cancelThreadResolveRequest(t.store, 'p1');
        expect(await resolveRequestedThreads(t.deps)).toBe(0);
        expect(t.resolution('p1')).toBeUndefined();
        // Without a database there is nothing to cancel or sweep.
        expect(() => cancelThreadResolveRequest({}, 'p1')).not.toThrow();
        expect(await resolveRequestedThreads({ ...t.deps, store: { ...t.store, getDatabase: undefined } as never })).toBe(0);
    });
});
