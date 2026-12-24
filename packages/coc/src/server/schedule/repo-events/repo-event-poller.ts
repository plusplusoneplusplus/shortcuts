/**
 * Polls GitHub for the repos whose schedules have event triggers and fires
 * those schedules when a matching event happens.
 *
 * One recurring job (`repo-events:poll`) walks every workspace with at least
 * one active schedule that has event triggers. Per workspace it reads only
 * the lists those triggers need (PRs, issues, releases, workflow runs), with
 * ETags, diffs them against the stored snapshot, and hands each event to the
 * matching schedules. A workspace with no such schedule is never polled.
 *
 * Safety:
 * - The first read of a list (or one not read for 10 minutes) only records a
 *   baseline, so enabling a trigger never replays old activity.
 * - A schedule only sees events that happened after its triggers were set.
 * - Each (schedule, event) fires at most once, across restarts (receipts).
 * - Loop guard: while a run fired for a PR or issue is going, and for two
 *   minutes after, further events on that same item are skipped for that
 *   schedule, so a "fix on synchronize" automation can't trigger itself.
 * - The hourly cap and the one-at-a-time queue live in ScheduleManager.
 * coc-native decides the first four (`RepoEventWatch`, `advanceRepoEventCursor`).
 * Every match that started no run is logged as a skip with its reason.
 */

import type { RepoEvent, RepoEventKind, RepoEventSkip, RepoEventSourceStatus } from '@plusplusoneplusplus/coc-shared/coc';
import {
    advanceRepoEventCursor, isRepoEventCursorStale, planRepoEventReads, repoEventRateLimitReason, repoEventSkip, RepoEventWatch,
    type RepoEventPage, type RepoEventSource, type RepoEventStore,
} from '@plusplusoneplusplus/coc-native';
import { getServerLogger } from '../../logging/server-logger';
import type { BackgroundScheduler } from '../background-scheduler';
import type { ScheduleEntry, ScheduleFire } from '../schedule-manager-types';
import { ScheduleFireError, type ScheduleFireResult } from '../schedule-manager';
import { readRepoEventPage } from './repo-event-source';

export const REPO_EVENT_JOB_ID = 'repo-events:poll';
export const DEFAULT_REPO_EVENT_POLL_MS = 60_000;
const PRUNE_EVERY_MS = 60 * 60_000;

export type RepoResolution =
    | { ok: true; source: RepoEventSource }
    | { ok: false; reason: string };

export interface RepoEventPollerDeps {
    scheduler: BackgroundScheduler;
    store: RepoEventStore<RepoEventSkip>;
    /** Every schedule in every workspace; the poller picks the active ones with event triggers. */
    listSchedules: () => Array<{ repoId: string; schedule: ScheduleEntry }>;
    fireEvent: (repoId: string, scheduleId: string, fire: ScheduleFire) => Promise<ScheduleFireResult>;
    resolveRepo: (repoId: string) => Promise<RepoResolution>;
    /** The token for this repo's account, or undefined when it is not signed in. */
    getToken: (source: RepoEventSource, repoId: string) => Promise<string | undefined>;
    fetch?: typeof fetch;
    intervalMs?: number;
    now?: () => number;
}

export class RepoEventPoller {
    private readonly now: () => number;
    private readonly statuses = new Map<string, RepoEventSourceStatus>();
    private readonly watch = new RepoEventWatch();
    private readonly retryAt = new Map<string, number>();
    private lastPruneAt = 0;

    constructor(private readonly deps: RepoEventPollerDeps) {
        this.now = deps.now ?? Date.now;
    }

    start(): void {
        this.deps.scheduler.register({
            id: REPO_EVENT_JOB_ID,
            when: { every: this.deps.intervalMs ?? DEFAULT_REPO_EVENT_POLL_MS },
            run: () => this.pollAll(),
        });
    }

    stop(): void {
        this.deps.scheduler.cancel(REPO_EVENT_JOB_ID);
    }

    /** Where this workspace's events come from, for the schedule detail view. */
    status(repoId: string): RepoEventSourceStatus {
        return this.statuses.get(repoId) ?? { state: 'idle' };
    }

    /** Events that matched a schedule's event kind but started no run, newest first. */
    skips(repoId: string, scheduleId: string): RepoEventSkip[] {
        return this.deps.store.listSkips(repoId, scheduleId);
    }

    /** One polling pass over every watched workspace. */
    async pollAll(): Promise<void> {
        const now = this.now();
        const { repos, dropped } = this.watch.begin(this.deps.listSchedules(), now);
        for (const repoId of dropped) {
            this.deps.store.retainCursors(repoId, new Set());
            this.statuses.delete(repoId);
            this.retryAt.delete(repoId);
        }

        for (const { repoId, schedules } of repos) {
            try {
                await this.pollRepo(repoId, schedules);
            } catch (err) {
                getServerLogger().warn({ err, repoId }, '[RepoEventPoller] Poll failed');
                this.statuses.set(repoId, { state: 'error', reason: 'Polling failed; see the server log' });
            }
        }

        if (now - this.lastPruneAt >= PRUNE_EVERY_MS) {
            this.lastPruneAt = now;
            this.deps.store.prune();
        }
    }

    private async pollRepo(repoId: string, schedules: ScheduleEntry[]): Promise<void> {
        if ((this.retryAt.get(repoId) ?? 0) > this.now()) return;
        const resolved = await this.deps.resolveRepo(repoId);
        if (!resolved.ok) {
            this.statuses.set(repoId, { state: 'unavailable', reason: resolved.reason });
            return;
        }
        const { source } = resolved;
        const { repo, kinds, unsupported, signIn } = planRepoEventReads(source, schedules.flatMap(s => s.events!.map(t => t.event)));
        const token = unsupported ? undefined : await this.deps.getToken(source, repoId);
        if (!token) {
            this.statuses.set(repoId, { state: 'unavailable', repo, reason: unsupported ?? signIn });
            return;
        }

        this.deps.store.retainCursors(repoId, new Set(kinds.map(kind => `${repo}:${kind}`)));
        for (const kind of kinds) {
            try {
                const read = await this.pollList(repoId, source, repo, kind, token);
                if (!Array.isArray(read)) {
                    if (read.status === 'rate-limited') this.retryAt.set(repoId, read.retryAt);
                    this.statuses.set(repoId, {
                        state: 'error', repo,
                        reason: read.status === 'rate-limited' ? repoEventRateLimitReason(read.message, read.retryAt) : read.message,
                    });
                    return;
                }
                for (const event of read) {
                    for (const schedule of schedules) await this.deliver(repoId, schedule, event);
                }
            } catch (err) {
                this.statuses.set(repoId, { state: 'error', repo, reason: err instanceof Error ? err.message : String(err) });
                return;
            }
        }
        this.statuses.set(repoId, { state: 'ok', repo, lastPolledAt: new Date(this.now()).toISOString() });
    }

    /** Read one list: its new events, oldest first, or why it could not be read. */
    private async pollList(
        repoId: string,
        source: RepoEventSource,
        repo: string,
        kind: RepoEventKind,
        token: string,
    ): Promise<RepoEvent[] | Extract<RepoEventPage, { status: 'rate-limited' | 'failed' }>> {
        const key = `${repo}:${kind}`;
        const now = this.now();
        const cursor = this.deps.store.getCursor(repoId, key);
        const page = await readRepoEventPage(source, kind, {
            token,
            etag: isRepoEventCursorStale(cursor, now) ? undefined : cursor?.etag,
            fetch: this.deps.fetch,
            now: this.now,
        });
        if (page.status === 'rate-limited' || page.status === 'failed') return page;
        const next = advanceRepoEventCursor({ kind, repo, cursor, page, now });
        this.deps.store.putCursor(repoId, key, next.cursor);
        return next.events;
    }

    private async deliver(repoId: string, schedule: ScheduleEntry, event: RepoEvent): Promise<void> {
        const { store } = this.deps;
        const verdict = this.watch.deliver(
            repoId, schedule, event, store.hasReceipt(repoId, schedule.id, event.dedupeKey), this.now());
        if (!verdict) return;
        if (verdict.skip) return store.addSkip(repoId, schedule.id, verdict.skip);

        const { guard } = verdict;
        const fire: ScheduleFire = {
            trigger: 'event',
            ...verdict.fire,
            event,
            onSettled: guard ? () => this.watch.release(guard, true, this.now()) : undefined,
        };
        try {
            await this.deps.fireEvent(repoId, schedule.id, fire);
        } catch (err) {
            if (guard) this.watch.release(guard, false, this.now());
            if (err instanceof ScheduleFireError) {
                const reason = err.code === 'rate-limited' ? 'cap' : err.code === 'queue-full' ? 'queue-full' : undefined;
                // Otherwise the schedule was removed or paused meanwhile.
                if (reason) store.addSkip(repoId, schedule.id, repoEventSkip(event, reason, this.now()));
                return;
            }
            getServerLogger().warn({ err, repoId, scheduleId: schedule.id }, '[RepoEventPoller] Failed to fire schedule');
            return;
        }
        store.putReceipt(repoId, schedule.id, event.dedupeKey);
    }
}
