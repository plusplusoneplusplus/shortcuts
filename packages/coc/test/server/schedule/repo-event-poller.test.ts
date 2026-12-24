/**
 * RepoEventPoller against a fake GitHub: baseline, diffing into fires,
 * filters, receipts, the loop guard, caps, ETags and source status.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { RepoEventTrigger } from '@plusplusoneplusplus/coc-shared/coc';
import {
    RepoEventPoller,
    REPO_EVENT_JOB_ID,
    type RepoResolution,
} from '../../../src/server/schedule/repo-events/repo-event-poller';
import { RepoEventStore } from '@plusplusoneplusplus/coc-native';
import { ScheduleFireError } from '../../../src/server/schedule/schedule-manager';
import type { ScheduleEntry, ScheduleFire } from '../../../src/server/schedule/schedule-manager-types';
import { createTestDatabase } from '../../helpers/test-database';
import { createSchedulerStub } from '../../helpers/background-scheduler-stub';

/** How long an item stays guarded after its run, and when a list is read afresh. */
const LOOP_GUARD_COOLDOWN_MS = 2 * 60_000;
const REBASELINE_AFTER_MS = 10 * 60_000;

const REPO_ID = 'ws-1';

function schedule(id: string, events: RepoEventTrigger[], status: ScheduleEntry['status'] = 'active'): ScheduleEntry {
    return { id, name: id, target: 'do.md', params: {}, onFailure: 'notify', status, createdAt: '', events };
}

function rawPr(number: number, over: Record<string, unknown> = {}) {
    return {
        number,
        html_url: `https://github.com/octo/app/pull/${number}`,
        created_at: '2026-12-11T09:00:00.000Z',
        updated_at: '2026-12-11T09:00:00.000Z',
        state: 'open',
        draft: false,
        merged_at: null,
        title: `PR ${number}`,
        body: 'body',
        user: { login: 'alice' },
        labels: [],
        base: { ref: 'main' },
        head: { ref: `feat-${number}`, sha: 'sha-a' },
        ...over,
    };
}

describe('RepoEventPoller', () => {
    let now: number;
    let pulls: unknown[];
    let etagVersion: number;
    let fetch: ReturnType<typeof vi.fn>;
    let schedules: Array<{ repoId: string; schedule: ScheduleEntry }>;
    let fires: Array<{ repoId: string; scheduleId: string; fire: ScheduleFire }>;
    let fireEvent: ReturnType<typeof vi.fn>;
    let resolution: RepoResolution;
    let token: string | undefined;
    let getToken: ReturnType<typeof vi.fn>;
    let store: RepoEventStore;
    let poller: RepoEventPoller;

    const iso = (ms: number) => new Date(ms).toISOString();
    /** Change the PR list; GitHub then hands out a new ETag. */
    const setPulls = (list: unknown[]) => { pulls = list; etagVersion++; };
    const tick = async (ms = 60_000) => { now += ms; await poller.pollAll(); };

    beforeEach(() => {
        now = Date.parse('2026-12-11T10:00:00.000Z');
        pulls = [];
        etagVersion = 1;
        fetch = vi.fn(async (url: string, init: RequestInit) => {
            const etag = `W/"${etagVersion}"`;
            if ((init.headers as Record<string, string>)['If-None-Match'] === etag) return new Response(null, { status: 304 });
            const body = url.includes('/pulls?') ? pulls : [];
            return new Response(JSON.stringify(body), { status: 200, headers: { etag } });
        });
        schedules = [{ repoId: REPO_ID, schedule: schedule('s1', [{ event: 'pull_request', actions: ['opened', 'synchronize'] }]) }];
        fires = [];
        fireEvent = vi.fn(async (repoId: string, scheduleId: string, fire: ScheduleFire) => {
            fires.push({ repoId, scheduleId, fire });
            return { status: 'started', run: { id: `run_${fires.length}` } };
        });
        resolution = { ok: true, source: { provider: 'github', owner: 'octo', repo: 'app' } };
        token = 'ghp_test';
        store = new RepoEventStore(createTestDatabase(), () => now);
        poller = new RepoEventPoller({
            scheduler: createSchedulerStub('repo-events:').scheduler,
            store,
            listSchedules: () => schedules,
            fireEvent: fireEvent as any,
            resolveRepo: async () => resolution,
            getToken: getToken = vi.fn(async () => token),
            fetch: fetch as any,
            now: () => now,
        });
    });

    it('registers one recurring job', () => {
        const stub = createSchedulerStub('');
        new RepoEventPoller({
            scheduler: stub.scheduler, store, listSchedules: () => [], fireEvent: fireEvent as any,
            resolveRepo: async () => resolution, getToken: async () => token,
        }).start();
        expect(stub.set).toHaveBeenCalledWith(REPO_EVENT_JOB_ID, expect.any(Function), 60_000);
    });

    it('records a baseline first, then fires for a new PR', async () => {
        setPulls([rawPr(1)]);
        await poller.pollAll();
        expect(fires).toEqual([]);

        setPulls([rawPr(2, { created_at: iso(now + 30_000), updated_at: iso(now + 30_000) }), rawPr(1)]);
        await tick();
        expect(fires).toHaveLength(1);
        const { fire } = fires[0];
        expect(fire.trigger).toBe('event');
        expect(fire.summary).toBe('PR #2 opened by alice: PR 2');
        expect(fire.event).toMatchObject({ event: 'pull_request', action: 'opened', number: 2, repo: 'octo/app' });
        expect(JSON.parse(fire.text!)).toMatchObject({ number: 2, title: 'PR 2', body: 'body' });
        expect(JSON.parse(fire.text!).dedupeKey).toBeUndefined();
        expect(poller.status(REPO_ID)).toMatchObject({ state: 'ok', repo: 'octo/app' });
    });

    it('sends the ETag and does no work on 304', async () => {
        setPulls([rawPr(1)]);
        await poller.pollAll();
        await tick();
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(((fetch.mock.calls[1] as any)[1].headers as Record<string, string>)['If-None-Match']).toBe('W/"2"');
        expect(fires).toEqual([]);
    });

    it('never polls a workspace without an active schedule that has events', async () => {
        schedules = [
            { repoId: REPO_ID, schedule: schedule('paused', [{ event: 'pull_request' }], 'paused') },
            { repoId: REPO_ID, schedule: { ...schedule('cron-only', []), events: undefined } },
        ];
        await poller.pollAll();
        expect(fetch).not.toHaveBeenCalled();
        expect(poller.status(REPO_ID)).toEqual({ state: 'idle' });
    });

    it('logs a filtered skip when kind and action match but a filter does not', async () => {
        schedules = [{ repoId: REPO_ID, schedule: schedule('s1', [{ event: 'pull_request', actions: ['opened'], filters: [{ field: 'base', op: 'equals', value: 'release' }] }]) }];
        await poller.pollAll();
        setPulls([rawPr(2, { created_at: iso(now + 1000), updated_at: iso(now + 1000) })]);
        await tick();
        expect(fires).toEqual([]);
        expect(poller.skips(REPO_ID, 's1')).toEqual([expect.objectContaining({
            reason: 'filtered', event: 'pull_request', action: 'opened', summary: 'PR #2 opened by alice: PR 2', url: 'https://github.com/octo/app/pull/2',
        })]);
    });

    it('ignores actions the schedule does not watch, without logging', async () => {
        setPulls([rawPr(1)]);
        await poller.pollAll();
        setPulls([rawPr(1, { title: 'Renamed', updated_at: iso(now + 1000) })]);
        await tick();
        expect(fires).toEqual([]);
        expect(poller.skips(REPO_ID, 's1')).toEqual([]);
    });

    it('fires each event once, even when a restarted poller sees it again', async () => {
        setPulls([rawPr(1)]);
        await poller.pollAll();
        setPulls([rawPr(1, { head: { ref: 'feat-1', sha: 'sha-b' }, updated_at: iso(now + 1000) })]);
        await tick();
        expect(fires).toHaveLength(1);

        // Same event again, as if the cursor write was lost before a restart.
        const cursor = store.getCursor(REPO_ID, 'octo/app:pull_request')!;
        store.putCursor(REPO_ID, 'octo/app:pull_request', {
            ...cursor, etag: undefined, items: { ...cursor.items, '1': { ...cursor.items['1'], headSha: 'sha-a', updatedAt: iso(now - 60_000) } },
        });
        now += LOOP_GUARD_COOLDOWN_MS * 3;
        fires[0].fire.onSettled?.();
        await tick();
        expect(fires).toHaveLength(1);
        expect(poller.skips(REPO_ID, 's1').map(s => s.reason)).toEqual(['duplicate']);
    });

    it('skips events on the same PR while its run is going and shortly after (loop guard)', async () => {
        setPulls([rawPr(1)]);
        await poller.pollAll();
        setPulls([rawPr(1, { head: { ref: 'feat-1', sha: 'sha-b' }, updated_at: iso(now + 1000) })]);
        await tick();
        expect(fires).toHaveLength(1);

        // The run pushes a fix: a new head SHA on the same PR.
        setPulls([rawPr(1, { head: { ref: 'feat-1', sha: 'sha-c' }, updated_at: iso(now + 1000) })]);
        await tick();
        expect(fires).toHaveLength(1);
        expect(poller.skips(REPO_ID, 's1')[0].reason).toBe('loop-guard');

        fires[0].fire.onSettled?.();
        setPulls([rawPr(1, { head: { ref: 'feat-1', sha: 'sha-d' }, updated_at: iso(now + 1000) })]);
        await tick(LOOP_GUARD_COOLDOWN_MS / 2);
        expect(fires).toHaveLength(1);

        setPulls([rawPr(1, { head: { ref: 'feat-1', sha: 'sha-e' }, updated_at: iso(now + LOOP_GUARD_COOLDOWN_MS) })]);
        await tick(LOOP_GUARD_COOLDOWN_MS);
        expect(fires).toHaveLength(2);
    });

    it('logs cap and queue-full refusals as skips', async () => {
        await poller.pollAll();
        fireEvent.mockRejectedValueOnce(new ScheduleFireError('rate-limited', 'cap'));
        fireEvent.mockRejectedValueOnce(new ScheduleFireError('queue-full', 'full'));
        setPulls([
            rawPr(3, { created_at: iso(now + 2000), updated_at: iso(now + 2000) }),
            rawPr(2, { created_at: iso(now + 1000), updated_at: iso(now + 1000) }),
        ]);
        await tick();
        expect(poller.skips(REPO_ID, 's1').map(s => s.reason)).toEqual(['queue-full', 'cap']);

        // Refused events left no receipt, so they are not "duplicates" later.
        for (const call of fireEvent.mock.calls) {
            expect(store.hasReceipt(REPO_ID, 's1', (call[2] as ScheduleFire).event!.dedupeKey)).toBe(false);
        }
    });

    it('does not replay events from before a schedule got its triggers', async () => {
        schedules = [];
        await poller.pollAll(); // first cycle passes with nothing watched
        schedules = [{ repoId: REPO_ID, schedule: schedule('s1', [{ event: 'pull_request', actions: ['opened'] }]) }];
        setPulls([rawPr(5, { created_at: iso(now - 5000), updated_at: iso(now - 5000) })]);
        await tick(1000); // baseline for the list
        setPulls([rawPr(6, { created_at: iso(now + 500), updated_at: iso(now + 500) }), rawPr(5, { created_at: iso(now - 5000), updated_at: iso(now - 5000) })]);
        await tick(1000);
        expect(fires.map(f => f.fire.event!.number)).toEqual([6]);
    });

    it('re-baselines a list it has not read for a while', async () => {
        setPulls([rawPr(1)]);
        await poller.pollAll();
        setPulls([rawPr(2, { created_at: iso(now + 1000), updated_at: iso(now + 1000) }), rawPr(1)]);
        await tick(REBASELINE_AFTER_MS + 1);
        expect(fires).toEqual([]);
    });

    it('reports why polling is unavailable', async () => {
        resolution = { ok: false, reason: 'Repo events need a github.com origin remote' };
        await poller.pollAll();
        expect(poller.status(REPO_ID)).toEqual({ state: 'unavailable', reason: 'Repo events need a github.com origin remote' });

        resolution = { ok: true, source: { provider: 'github', owner: 'octo', repo: 'app' } };
        token = undefined;
        await tick();
        expect(poller.status(REPO_ID)).toMatchObject({ state: 'unavailable', repo: 'octo/app', reason: expect.stringContaining('No GitHub account is connected') });
        expect(getToken).toHaveBeenLastCalledWith({ provider: 'github', owner: 'octo', repo: 'app' }, REPO_ID);
        expect(fetch).not.toHaveBeenCalled();
    });

    it('backs off on rate limits and reports errors', async () => {
        fetch.mockResolvedValueOnce(new Response('{}', { status: 429, headers: { 'retry-after': '600' } }));
        await poller.pollAll();
        expect(poller.status(REPO_ID)).toMatchObject({ state: 'error', reason: expect.stringContaining('rate limit') });
        await tick();
        expect(fetch).toHaveBeenCalledTimes(1);
        await tick(600_000);
        expect(fetch).toHaveBeenCalledTimes(2);

        fetch.mockResolvedValueOnce(new Response('{}', { status: 401 }));
        await tick();
        expect(poller.status(REPO_ID)).toMatchObject({ state: 'error', reason: expect.stringContaining('HTTP 401') });
    });

    describe('Azure DevOps', () => {
        let adoPrs: unknown[];
        const adoPr = (id: number, over: Record<string, unknown> = {}) => ({
            pullRequestId: id, status: 'active', creationDate: iso(now), title: `PR ${id}`, description: 'd',
            isDraft: false, createdBy: { uniqueName: 'alice@contoso.com' }, sourceRefName: `refs/heads/feat-${id}`,
            targetRefName: 'refs/heads/main', lastMergeSourceCommit: { commitId: 'c1' }, labels: [], ...over,
        });

        beforeEach(() => {
            adoPrs = [];
            resolution = { ok: true, source: { provider: 'ado', orgUrl: 'https://dev.azure.com/contoso', project: 'Web', repo: 'app' } };
            token = 'aad-token';
            fetch.mockImplementation(async (url: string) => {
                expect(url).toContain('https://dev.azure.com/contoso/Web/_apis/git/repositories/app/pullrequests?');
                return new Response(JSON.stringify({ value: adoPrs }), { status: 200 });
            });
            schedules = [{ repoId: REPO_ID, schedule: schedule('s1', [{ event: 'pull_request' }]) }];
        });

        it('turns pull request changes into GitHub-style events, dated when first seen', async () => {
            await poller.pollAll(); // baseline
            adoPrs = [adoPr(7, { isDraft: true })];
            await tick();
            expect(fires.map(f => f.fire.event?.action)).toEqual(['opened']);
            expect(fires[0].fire.event).toMatchObject({
                repo: 'Web/app', number: 7, url: 'https://dev.azure.com/contoso/Web/_git/app/pullrequest/7',
                author: 'alice@contoso.com', base: 'main', head: 'feat-7', draft: true,
            });

            fires[0].fire.onSettled?.();
            await tick(LOOP_GUARD_COOLDOWN_MS); // unchanged: nothing
            expect(fires).toHaveLength(1);

            // One change per poll: further events on the same PR in one poll hit the loop guard.
            const step = async (over: Record<string, unknown>): Promise<string | undefined> => {
                const before = fires.length;
                adoPrs = [adoPr(7, over)];
                await tick();
                const fire = fires[before]?.fire;
                fire?.onSettled?.();
                now += LOOP_GUARD_COOLDOWN_MS;
                return fire?.event?.action;
            };
            const seenAt = now + 60_000;
            expect(await step({ isDraft: false })).toBe('ready_for_review');
            expect(fires[1].fire.event?.occurredAt).toBe(iso(seenAt));
            expect(await step({ labels: [{ name: 'urgent', active: true }] })).toBe('labeled');
            expect(await step({ labels: [{ name: 'urgent', active: true }], lastMergeSourceCommit: { commitId: 'c2' } })).toBe('synchronize');
            expect(await step({ status: 'completed', labels: [{ name: 'urgent', active: true }], lastMergeSourceCommit: { commitId: 'c2' } })).toBe('merged');
            expect(poller.status(REPO_ID)).toMatchObject({ state: 'ok', repo: 'Web/app' });
        });

        it('reports kinds Azure DevOps cannot watch and a missing sign-in', async () => {
            schedules = [{ repoId: REPO_ID, schedule: schedule('s1', [{ event: 'issues' }]) }];
            await poller.pollAll();
            expect(poller.status(REPO_ID)).toMatchObject({ state: 'unavailable', reason: 'Azure DevOps repos support pull request events only' });

            schedules = [{ repoId: REPO_ID, schedule: schedule('s1', [{ event: 'pull_request' }]) }];
            token = undefined;
            await tick();
            expect(poller.status(REPO_ID)).toMatchObject({ state: 'unavailable', reason: expect.stringContaining('No Azure DevOps account is signed in') });
            expect(fetch).not.toHaveBeenCalled();
        });
    });

    it('drops cursors for lists and workspaces no longer watched', async () => {
        await poller.pollAll();
        expect(store.getCursor(REPO_ID, 'octo/app:pull_request')).toBeDefined();
        schedules = [{ repoId: REPO_ID, schedule: schedule('s1', [{ event: 'issues' }]) }];
        await tick();
        expect(store.getCursor(REPO_ID, 'octo/app:pull_request')).toBeUndefined();
        expect(store.getCursor(REPO_ID, 'octo/app:issues')).toBeDefined();
        schedules = [];
        await tick();
        expect(store.getCursor(REPO_ID, 'octo/app:issues')).toBeUndefined();
        expect(poller.status(REPO_ID)).toEqual({ state: 'idle' });
    });
});

describe('RepoEventStore', () => {
    it('keeps the newest 200 skips per schedule, prunes after 7 days and forgets removed schedules', () => {
        let now = Date.parse('2026-12-11T00:00:00Z');
        const store = new RepoEventStore(createTestDatabase(), () => now);
        const skip = (i: number) => ({
            at: new Date(now + i).toISOString(), event: 'issues' as const, action: 'opened', summary: `#${i}`, url: 'u', reason: 'filtered' as const,
        });
        for (let i = 0; i < 205; i++) store.addSkip('ws', 'a', skip(i));
        store.addSkip('ws', 'b', skip(0));
        const skips = store.listSkips('ws', 'a');
        expect(skips).toHaveLength(200);
        expect(skips[0].summary).toBe('#204');

        store.putReceipt('ws', 'a', 'k1');
        store.removeSchedule('ws', 'a');
        expect(store.listSkips('ws', 'a')).toEqual([]);
        expect(store.hasReceipt('ws', 'a', 'k1')).toBe(false);
        expect(store.listSkips('ws', 'b')).toHaveLength(1);

        now += 8 * 24 * 60 * 60 * 1000;
        store.prune();
        expect(store.listSkips('ws', 'b')).toEqual([]);
    });
});
