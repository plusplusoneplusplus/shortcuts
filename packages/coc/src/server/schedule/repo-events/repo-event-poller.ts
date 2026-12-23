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
 * Every match that started no run is logged as a skip with its reason.
 */

import { type RepoEvent, type RepoEventKind, type RepoEventSkip, type RepoEventSkipReason, type RepoEventSourceStatus } from '@plusplusoneplusplus/coc-shared/coc';
import {
    diffRepoItems, matchesRepoEventTrigger, REPO_EVENT_SNAPSHOT_RETENTION_MS, repoEventItemKey, summarizeRepoEvent,
} from '@plusplusoneplusplus/coc-native';
import { getServerLogger } from '../../logging/server-logger';
import type { BackgroundScheduler } from '../background-scheduler';
import type { ScheduleFire } from '../schedule-fire';
import type { ScheduleEntry } from '../schedule-manager-types';
import { ScheduleFireError, type ScheduleFireResult } from '../schedule-manager';
import { fetchGitHubRepoItems } from './github-repo-event-source';
import { fetchAdoPullRequests } from './ado-repo-event-source';
import {
    REPO_SOURCE_KINDS,
    REPO_SOURCE_LABELS,
    RepoEventRateLimitError,
    repoSourceName,
    type ListOptions,
    type ListPageResult,
    type RepoSource,
    type RepoSourceProvider,
} from './repo-event-source';
import type { RepoEventStore } from '@plusplusoneplusplus/coc-native';

export const REPO_EVENT_JOB_ID = 'repo-events:poll';
export const DEFAULT_REPO_EVENT_POLL_MS = 60_000;
/** A list not read for this long is re-baselined instead of diffed. */
export const REBASELINE_AFTER_MS = 10 * 60_000;
/** How long after a run ends its item stays guarded. */
export const LOOP_GUARD_COOLDOWN_MS = 2 * 60_000;
const PRUNE_EVERY_MS = 60 * 60_000;

export type RepoResolution =
    | { ok: true; source: RepoSource }
    | { ok: false; reason: string };

/** Read one list page from the workspace's provider. */
function fetchRepoItems(source: RepoSource, kind: RepoEventKind, options: ListOptions): Promise<ListPageResult> {
    return source.provider === 'github'
        ? fetchGitHubRepoItems(source, kind, options)
        : fetchAdoPullRequests(source, options);
}

const SIGN_IN_HINTS: Record<RepoSourceProvider, string> = {
    github: 'No GitHub account is connected for this repo on this server (Settings > Accounts)',
    ado: 'No Azure DevOps account is signed in for this repo on this server (Settings > Accounts)',
};

export interface RepoEventPollerDeps {
    scheduler: BackgroundScheduler;
    store: RepoEventStore<RepoEventSkip>;
    /** Every schedule in every workspace; the poller picks the active ones with event triggers. */
    listSchedules: () => Array<{ repoId: string; schedule: ScheduleEntry }>;
    fireEvent: (repoId: string, scheduleId: string, fire: ScheduleFire) => Promise<ScheduleFireResult>;
    resolveRepo: (repoId: string) => Promise<RepoResolution>;
    /** The token for this repo's account, or undefined when it is not signed in. */
    getToken: (source: RepoSource, repoId: string) => Promise<string | undefined>;
    fetch?: typeof fetch;
    intervalMs?: number;
    now?: () => number;
}

interface GuardState {
    inFlight: number;
    until: number;
}

export class RepoEventPoller {
    private readonly now: () => number;
    private readonly statuses = new Map<string, RepoEventSourceStatus>();
    /** Per schedule: its event-trigger signature and when that was first seen. */
    private readonly armed = new Map<string, { signature: string; at: number }>();
    private readonly guards = new Map<string, GuardState>();
    private readonly retryAt = new Map<string, number>();
    private polledRepos = new Set<string>();
    private firstCycle = true;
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
        const byRepo = new Map<string, ScheduleEntry[]>();
        const seen = new Set<string>();
        for (const { repoId, schedule } of this.deps.listSchedules()) {
            if (schedule.status !== 'active' || !schedule.events?.length) continue;
            const key = `${repoId}|${schedule.id}`;
            seen.add(key);
            const signature = JSON.stringify(schedule.events);
            if (this.armed.get(key)?.signature !== signature) {
                // Schedules present at startup keep catching up from the stored
                // cursor; ones set up later only see events from now on.
                this.armed.set(key, { signature, at: this.firstCycle ? 0 : now });
            }
            byRepo.set(repoId, [...(byRepo.get(repoId) ?? []), schedule]);
        }
        for (const key of this.armed.keys()) if (!seen.has(key)) this.armed.delete(key);
        this.firstCycle = false;

        for (const repoId of this.polledRepos) {
            if (byRepo.has(repoId)) continue;
            this.deps.store.retainCursors(repoId, new Set());
            this.statuses.delete(repoId);
            this.retryAt.delete(repoId);
        }
        this.polledRepos = new Set(byRepo.keys());

        for (const [repoId, schedules] of byRepo) {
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
        const repo = repoSourceName(source);
        const label = REPO_SOURCE_LABELS[source.provider];
        const watched = new Set<RepoEventKind>(schedules.flatMap(s => s.events!.map(t => t.event)));
        const kinds = REPO_SOURCE_KINDS[source.provider].filter(kind => watched.has(kind));
        if (kinds.length === 0) {
            this.statuses.set(repoId, {
                state: 'unavailable', repo,
                reason: `${label} repos support ${REPO_SOURCE_KINDS[source.provider].map(k => k.replace('_', ' ')).join(', ')} events only`,
            });
            return;
        }
        const token = await this.deps.getToken(source, repoId);
        if (!token) {
            this.statuses.set(repoId, { state: 'unavailable', repo, reason: SIGN_IN_HINTS[source.provider] });
            return;
        }

        this.deps.store.retainCursors(repoId, new Set(kinds.map(kind => `${repo}:${kind}`)));
        for (const kind of kinds) {
            try {
                const events = await this.pollList(repoId, source, repo, kind, token);
                for (const event of events) {
                    for (const schedule of schedules) await this.deliver(repoId, schedule, event);
                }
            } catch (err) {
                if (err instanceof RepoEventRateLimitError) {
                    this.retryAt.set(repoId, err.retryAt);
                    this.statuses.set(repoId, {
                        state: 'error', repo, reason: `${err.message}; retrying after ${new Date(err.retryAt).toISOString()}`,
                    });
                    return;
                }
                this.statuses.set(repoId, { state: 'error', repo, reason: err instanceof Error ? err.message : String(err) });
                return;
            }
        }
        this.statuses.set(repoId, { state: 'ok', repo, lastPolledAt: new Date(this.now()).toISOString() });
    }

    /** Read one list and return its new events, oldest first. */
    private async pollList(
        repoId: string,
        source: RepoSource,
        repo: string,
        kind: RepoEventKind,
        token: string,
    ): Promise<RepoEvent[]> {
        const key = `${repo}:${kind}`;
        const now = this.now();
        const nowIso = new Date(now).toISOString();
        const cursor = this.deps.store.getCursor(repoId, key);
        const stale = !cursor || now - Date.parse(cursor.lastPolledAt) > REBASELINE_AFTER_MS;

        const page = await fetchRepoItems(source, kind, {
            token,
            etag: stale ? undefined : cursor.etag,
            fetch: this.deps.fetch,
            now: this.now,
        });
        if (page.status === 'not-modified') {
            this.deps.store.putCursor(repoId, key, { ...cursor!, lastPolledAt: nowIso });
            return [];
        }
        if (stale) {
            const baseline = diffRepoItems({ kind, repo, previous: {}, page: page.items, newSince: '￿', nowMs: now });
            this.deps.store.putCursor(repoId, key, { etag: page.etag, baselineAt: nowIso, lastPolledAt: nowIso, items: baseline.snapshot });
            return [];
        }

        const retentionStart = new Date(now - REPO_EVENT_SNAPSHOT_RETENTION_MS).toISOString();
        const newSince = cursor.baselineAt > retentionStart ? cursor.baselineAt : retentionStart;
        const { events, snapshot } = diffRepoItems({ kind, repo, previous: cursor.items, page: page.items, newSince, nowMs: now });
        this.deps.store.putCursor(repoId, key, { ...cursor, etag: page.etag, lastPolledAt: nowIso, items: snapshot });
        return events.sort((a, b) => (a.occurredAt < b.occurredAt ? -1 : a.occurredAt > b.occurredAt ? 1 : 0));
    }

    private async deliver(repoId: string, schedule: ScheduleEntry, event: RepoEvent): Promise<void> {
        const triggers = (schedule.events ?? []).filter(t => t.event === event.event && (!t.actions || t.actions.includes(event.action)));
        if (triggers.length === 0) return;
        const armedAt = this.armed.get(`${repoId}|${schedule.id}`)?.at ?? 0;
        if (Date.parse(event.occurredAt) < armedAt) return;

        const skip = (reason: RepoEventSkipReason): void => {
            this.deps.store.addSkip(repoId, schedule.id, {
                at: new Date(this.now()).toISOString(),
                event: event.event,
                action: event.action,
                summary: summarizeRepoEvent(event),
                url: event.url,
                reason,
            });
        };

        if (!triggers.some(t => matchesRepoEventTrigger(t, event))) return skip('filtered');
        if (this.deps.store.hasReceipt(repoId, schedule.id, event.dedupeKey)) return skip('duplicate');
        const guardKey = this.guardKey(repoId, schedule.id, event);
        if (guardKey && this.isGuarded(guardKey)) return skip('loop-guard');

        const { dedupeKey: _key, ...payload } = event;
        const fire: ScheduleFire = {
            trigger: 'event',
            text: JSON.stringify(payload, null, 2),
            summary: summarizeRepoEvent(event),
            event,
            onSettled: guardKey ? () => this.release(guardKey) : undefined,
        };
        if (guardKey) this.hold(guardKey);
        try {
            await this.deps.fireEvent(repoId, schedule.id, fire);
        } catch (err) {
            if (guardKey) this.release(guardKey, false);
            if (err instanceof ScheduleFireError) {
                if (err.code === 'rate-limited') return skip('cap');
                if (err.code === 'queue-full') return skip('queue-full');
                return; // removed or paused meanwhile
            }
            getServerLogger().warn({ err, repoId, scheduleId: schedule.id }, '[RepoEventPoller] Failed to fire schedule');
            return;
        }
        this.deps.store.putReceipt(repoId, schedule.id, event.dedupeKey);
    }

    private guardKey(repoId: string, scheduleId: string, event: RepoEvent): string | undefined {
        const item = repoEventItemKey(event);
        return item ? `${repoId}|${scheduleId}|${item}` : undefined;
    }

    private isGuarded(key: string): boolean {
        const state = this.guards.get(key);
        if (!state) return false;
        if (state.inFlight > 0 || state.until > this.now()) return true;
        this.guards.delete(key);
        return false;
    }

    private hold(key: string): void {
        const state = this.guards.get(key) ?? { inFlight: 0, until: 0 };
        state.inFlight++;
        this.guards.set(key, state);
    }

    /** A fire finished (`cooldown`) or never started. */
    private release(key: string, cooldown = true): void {
        const state = this.guards.get(key);
        if (!state) return;
        state.inFlight = Math.max(0, state.inFlight - 1);
        if (cooldown) state.until = this.now() + LOOP_GUARD_COOLDOWN_MS;
        if (state.inFlight === 0 && state.until <= this.now()) this.guards.delete(key);
    }
}
