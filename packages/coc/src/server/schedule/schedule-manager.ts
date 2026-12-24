/**
 * Thin orchestrator over four focused collaborators:
 *
 *   - BackgroundScheduler    — shared; one `schedule:<repoId,scheduleId>` job per active schedule
 *   - ScheduleRunHistory     — owns runHistory map + SQLite persistence
 *   - RepoScheduleWatcher    — owns a native watch subscription
 *   - ScheduleExecutor       — owns executeRun, runningSchedules
 *
 * Manager itself handles user-schedule CRUD, repo-schedule loading,
 * schedule-move operations, and the EventEmitter bus.  Files change only
 * through the `schedules` store (coc-native's NativeScheduleStore), which may
 * belong to coc-server; the maps here follow what it answers.
 */

import { EventEmitter } from 'events';
import type { TaskQueueManager } from '@plusplusoneplusplus/forge';
import { getErrorMessage } from '../shared/fs-utils';
import { getServerLogger } from '../logging/server-logger';
import { ScheduleYamlPersistence } from './schedule-yaml-persistence';
import { loadRepoSchedulesAsync, getRepoScheduleDir } from './repo-schedule-loader';
import type { RepoScheduleOverrideStore, ScheduleRunStore } from './schedule-manager-types';
import { inspectCron, localTimeZone, type NativeScheduleStore, type ScheduleScope } from '@plusplusoneplusplus/coc-native';
import { BackgroundScheduler } from './background-scheduler';

const SCHEDULE_JOB_PREFIX = 'schedule:';
const REPO_SCHEDULE_PREFIX = 'repo:';
import { scheduleRuntimeKey, type ScheduleRuntimeKey } from './schedule-runtime-key';
import { ScheduleRunHistory } from './schedule-run-history';
import { RepoScheduleWatcher } from './repo-schedule-watcher';
import type { ScheduleItemChats } from './schedule-item-chats';
import { ScheduleExecutor } from './schedule-executor';
import {
    EVENT_FIRES_PER_HOUR,
    FireRateLimiter,
    MAX_PENDING_FIRES,
    createApiToken,
} from '@plusplusoneplusplus/coc-native';
import type { NativeWatchServiceLike } from '../shared/native-watch-service';
import type {
    ScheduleEntry,
    ScheduleFire,
    ScheduleRunRecord,
    ScheduleChangeEvent,
} from './schedule-manager-types';

type ScheduleMutableFields = Pick<ScheduleEntry, 'name' | 'target' | 'cron' | 'events' | 'params' | 'onFailure' | 'status' | 'targetType' | 'outputFolder' | 'model' | 'mode' | 'provider' | 'chatPolicy'>;
/** `cron: null` / `events: null` remove those triggers. */
type ScheduleUpdates = Partial<Omit<ScheduleMutableFields, 'cron' | 'events'>> & {
    cron?: string | null;
    events?: ScheduleEntry['events'] | null;
};

/** Outcome of an API fire that was accepted. */
export type ScheduleFireResult =
    | { status: 'started'; run: ScheduleRunRecord }
    | { status: 'queued'; position: number };

/** Why a fire was refused; the REST layer maps each code to a status. */
export class ScheduleFireError extends Error {
    constructor(readonly code: 'not-found' | 'inactive' | 'rate-limited' | 'queue-full', message: string) {
        super(message);
        this.name = 'ScheduleFireError';
    }
}
export interface RepoScheduleReloadResult {
    ok: boolean;
    loaded: number;
    error?: string;
}

/** Whether the schedule still has the trigger a fire came from. */
function canFire(schedule: ScheduleEntry, fire: ScheduleFire): boolean {
    if (fire.trigger === 'api') return !!schedule.api;
    if (fire.trigger === 'event') return !!schedule.events?.length;
    return true;
}

const byCreatedAt = ({ createdAt: a = '' }: ScheduleEntry, { createdAt: b = '' }: ScheduleEntry): number => a < b ? -1 : Number(a > b);

// Cron parsing and timing are native (coc-native's cron capability).
export { describeCron, inspectCron, nextCronTime, validateCronExpression } from '@plusplusoneplusplus/coc-native';
export { slugifyName } from '@plusplusoneplusplus/coc-native';

// Re-export shared types for backward compatibility
export type {
    ScheduleEntry,
    ScheduleRunRecord,
    ScheduleChangeEvent,
    ScheduleStatus,
    ScheduleOnFailure,
} from './schedule-manager-types';

export class ScheduleManager extends EventEmitter {
    // repoId → scheduleId → ScheduleEntry (user-managed)
    private readonly schedules = new Map<string, Map<string, ScheduleEntry>>();
    // repoId → scheduleId → ScheduleEntry (repo-managed, from .github/schedules/)
    private readonly repoSchedules = new Map<string, Map<string, ScheduleEntry>>();
    // repoId → workspace rootPath
    private readonly workspacePaths = new Map<string, string>();
    // Collaborators
    private readonly jobs: BackgroundScheduler;
    protected readonly history = new ScheduleRunHistory();
    private readonly watcher: RepoScheduleWatcher;
    private readonly executor: ScheduleExecutor;
    // Dependencies
    private readonly persistence: ScheduleYamlPersistence;
    private readonly store: NativeScheduleStore<ScheduleEntry>;
    private readonly changeQueues = new Map<string, Promise<void>>();
    private readonly overrideStore: RepoScheduleOverrideStore | null;
    private readonly repoReloadQueues = new Map<string, Promise<RepoScheduleReloadResult>>();
    private readonly fireLimiter = new FireRateLimiter();
    private readonly eventLimiter = new FireRateLimiter(EVENT_FIRES_PER_HOUR);
    // Fires waiting for the schedule's current run to finish, oldest first.
    private readonly pendingFires = new Map<ScheduleRuntimeKey, ScheduleFire[]>();
    private disposed = false;

    constructor(
        persistence: ScheduleYamlPersistence,
        queueManager: TaskQueueManager | null = null,
        overrideStore: RepoScheduleOverrideStore | null = null,
        dataDir?: string,
        watchService?: NativeWatchServiceLike,
        scheduler: BackgroundScheduler = new BackgroundScheduler(),
    ) {
        super();
        this.jobs = scheduler;
        this.persistence = persistence;
        this.store = persistence.store;
        this.overrideStore = overrideStore;
        this.watcher = new RepoScheduleWatcher(watchService);
        this.executor = new ScheduleExecutor(
            queueManager,
            this.history,
            (event) => this.emit('change', event as ScheduleChangeEvent),
            (repoId, scheduleId) => this.handleFailureStop(repoId, scheduleId),
            dataDir,
        );
    }

    /**
     * Restore schedules from persistence and start timers for active ones.
     */
    async restore(): Promise<void> {
        const allSchedules = await this.persistence.loadAll();
        let total = 0;
        for (const [repoId, entries] of allSchedules) {
            const map = new Map<string, ScheduleEntry>();
            for (const entry of entries) {
                // Purge orphan memory-promote schedules from V1 system
                if ((entry as any).targetType === 'memory-promote') continue;
                map.set(entry.id, entry);
                if (entry.status === 'active') {
                    this.scheduleNextRun(repoId, entry);
                }
                total++;
            }
            this.schedules.set(repoId, map);
        }
        if (total > 0) {
            getServerLogger().info({ count: total }, '[ScheduleManager] Restored schedules');
        }
    }

    /**
     * Restore run history from persistence and inject into in-memory runHistory map.
     * Must be called after restore().
     */
    /** Let `one-per-item` schedules continue each PR's or issue's chat. */
    useItemChats(itemChats: ScheduleItemChats): void {
        this.executor.setItemChats(itemChats);
    }

    restoreRunHistory(persistence: ScheduleRunStore): void {
        const restoredCount = this.history.restore(persistence);
        if (restoredCount > 0) {
            getServerLogger().info({ count: restoredCount }, '[ScheduleManager] Restored run history');
        }
    }

    /**
     * Get all schedules for a repo: the user's, oldest first (as coc-server
     * lists them too), then the repo's.
     */
    getSchedules(repoId: string): ScheduleEntry[] {
        const result = [...this.schedules.get(repoId)?.values() ?? []].sort(byCreatedAt);
        const repoMap = this.repoSchedules.get(repoId);
        if (repoMap) result.push(...repoMap.values());
        return result;
    }

    /** Every schedule in every workspace (user and repo-defined). */
    listAllSchedules(): Array<{ repoId: string; schedule: ScheduleEntry }> {
        const result: Array<{ repoId: string; schedule: ScheduleEntry }> = [];
        for (const maps of [this.schedules, this.repoSchedules]) {
            for (const [repoId, map] of maps) {
                for (const schedule of map.values()) result.push({ repoId, schedule });
            }
        }
        return result;
    }

    /**
     * Get a single schedule (checks user schedules first, then repo schedules).
     */
    getSchedule(repoId: string, scheduleId: string): ScheduleEntry | undefined {
        return this.schedules.get(repoId)?.get(scheduleId)
            ?? this.repoSchedules.get(repoId)?.get(scheduleId);
    }

    /**
     * Create a new schedule.
     */
    async addSchedule(repoId: string, entry: Omit<ScheduleEntry, 'id' | 'createdAt'>): Promise<ScheduleEntry> {
        const schedule = await this.change(repoId, async () => {
            const created = await this.store.create(repoId, entry);
            this.adopt(repoId, created);
            return created;
        });
        this.emitChange('schedule-added', repoId, schedule);
        return schedule;
    }

    /**
     * Update an existing schedule.
     * For repo-sourced schedules, field changes are written back to the YAML file.
     */
    async updateSchedule(repoId: string, scheduleId: string, updates: ScheduleUpdates): Promise<ScheduleEntry | undefined> {
        return this.applyChange(repoId, () => this.store.update(this.scope(repoId), scheduleId, updates));
    }

    /**
     * Remove a user schedule.
     * For repo schedules, use removeRepoSchedule() instead.
     */
    async removeSchedule(repoId: string, scheduleId: string): Promise<boolean> {
        // Block removal of repo schedules — use removeRepoSchedule() instead
        if (this.repoSchedules.get(repoId)?.has(scheduleId)) return false;
        return this.change(repoId, async () => {
            if (!await this.store.remove(this.scope(repoId), scheduleId)) return false;
            this.drop(repoId, scheduleId);
            return true;
        });
    }

    /**
     * Remove a repo schedule by deleting its backing YAML file from
     * .github/schedules/ and unregistering it from the in-memory map.
     *
     * @returns true if the file was deleted successfully.
     * @throws if the workspace path is not registered, the schedule is not a
     *   repo schedule, or the backing file does not exist.
     */
    async removeRepoSchedule(repoId: string, scheduleId: string): Promise<boolean> {
        return this.change(repoId, async () => {
            await this.store.remove(this.scope(repoId), scheduleId);
            this.drop(repoId, scheduleId);
            await this.reloadRepoSchedules(repoId);
            return true;
        });
    }

    /**
     * Take over a change coc-server made to a schedule's files: read the
     * schedule again, set its timer and tell the pages.
     */
    async refreshSchedule(repoId: string, scheduleId: string): Promise<void> {
        await this.change(repoId, async () => {
            const known = this.getSchedule(repoId, scheduleId) !== undefined;
            if (scheduleId.startsWith(REPO_SCHEDULE_PREFIX)) {
                await this.reloadRepoSchedules(repoId);
            } else {
                const stored = (await this.persistence.loadRepoSchedules(repoId)).find(entry => entry.id === scheduleId);
                if (stored) this.adopt(repoId, stored);
                else this.schedules.get(repoId)?.delete(scheduleId);
            }
            const schedule = this.getSchedule(repoId, scheduleId);
            if (schedule) this.emitChange(known ? 'schedule-updated' : 'schedule-added', repoId, schedule);
            else this.drop(repoId, scheduleId);
        });
    }

    /**
     * Run a schedule now, by hand, and resolve when the run finishes.
     * `text` is optional run-specific context, passed as untrusted data.
     */
    async triggerRun(repoId: string, scheduleId: string, text?: string): Promise<ScheduleRunRecord> {
        const schedule = this.getSchedule(repoId, scheduleId);
        if (!schedule) throw new Error('Schedule not found');

        return this.executor.executeRun(repoId, schedule, { trigger: 'manual', text });
    }

    /**
     * Fire a schedule from its API trigger. The caller has already checked
     * the token. Starts a run, or queues the fire behind the running one.
     */
    fire(repoId: string, scheduleId: string, text?: string): Promise<ScheduleFireResult> {
        return this.acceptFire(repoId, scheduleId, { trigger: 'api', text }, this.fireLimiter);
    }

    /**
     * Fire a schedule for a repo event that matched one of its event
     * triggers. Same queueing as API fires, with its own hourly cap.
     */
    fireEvent(repoId: string, scheduleId: string, fire: ScheduleFire): Promise<ScheduleFireResult> {
        return this.acceptFire(repoId, scheduleId, { ...fire, trigger: 'event' }, this.eventLimiter);
    }

    protected async acceptFire(
        repoId: string,
        scheduleId: string,
        fire: ScheduleFire,
        limiter: FireRateLimiter,
    ): Promise<ScheduleFireResult> {
        const schedule = this.getSchedule(repoId, scheduleId);
        if (!schedule || !canFire(schedule, fire)) throw new ScheduleFireError('not-found', 'Schedule not found');
        if (schedule.status !== 'active') {
            throw new ScheduleFireError('inactive', `Schedule is ${schedule.status}`);
        }
        const key = scheduleRuntimeKey(repoId, scheduleId);
        const pending = this.pendingFires.get(key) ?? [];
        if (this.executor.isRunning(scheduleId, repoId) && pending.length >= MAX_PENDING_FIRES) {
            throw new ScheduleFireError('queue-full', 'Too many fires are already waiting for this schedule');
        }
        if (!limiter.tryAcquire(key)) {
            throw new ScheduleFireError('rate-limited', 'Fire rate limit reached for this schedule; try again later');
        }

        if (this.executor.isRunning(scheduleId, repoId)) {
            pending.push(fire);
            this.pendingFires.set(key, pending);
            if (pending.length === 1) this.drainFiresWhenIdle(repoId, scheduleId);
            return { status: 'queued', position: pending.length };
        }
        return { status: 'started', run: await this.startFire(repoId, schedule, fire) };
    }

    /**
     * Turn on the API trigger, or rotate its token. Returns the new token,
     * which is never stored or shown again.
     */
    async createApiToken(repoId: string, scheduleId: string): Promise<string> {
        const { token, api } = createApiToken();
        await this.setApiTrigger(repoId, scheduleId, api);
        return token;
    }

    /** Turn off the API trigger. */
    async deleteApiToken(repoId: string, scheduleId: string): Promise<void> {
        await this.setApiTrigger(repoId, scheduleId, undefined);
    }

    /**
     * Get run history for a schedule in a workspace.
     */
    getRunHistory(repoId: string, scheduleId: string): ScheduleRunRecord[] {
        return this.history.get(repoId, scheduleId);
    }

    /**
     * Check if a schedule is currently running in this workspace.
     */
    isRunning(scheduleId: string, repoId: string): boolean {
        return this.executor.isRunning(scheduleId, repoId);
    }

    /**
     * Check if a schedule ID is running in *any* workspace.
     *
     * Only for global inspection (diagnostics, shutdown drains).  Workspace
     * -scoped callers must use `isRunning(scheduleId, repoId)` so a repo
     * schedule running in one clone is not reported as running in another.
     */
    isAnyRepoRunning(scheduleId: string): boolean {
        return this.executor.isAnyRepoRunning(scheduleId);
    }

    /**
     * Dispose all timers and clean up.
     */
    dispose(): void {
        this.disposed = true;
        for (const key of [...this.pendingFires.keys()]) this.dropFires(key);
        this.jobs.cancelPrefix(SCHEDULE_JOB_PREFIX);
        this.watcher.dispose();
        this.removeAllListeners();
    }

    // ========================================================================
    // Public — move schedule between user and repo sections
    // ========================================================================

    /**
     * Expose the workspace root path for a given repoId.
     */
    getWorkspacePath(repoId: string): string | undefined {
        return this.workspacePaths.get(repoId);
    }

    /**
     * Move a schedule between user and repo sections.
     *
     * user→repo: writes YAML to .github/schedules/<slug>.yaml, removes from user schedules.
     * repo→user: creates a user schedule via addSchedule, deletes the YAML file.
     */
    async moveSchedule(repoId: string, scheduleId: string, destination: 'user' | 'repo'): Promise<ScheduleEntry> {
        return this.change(repoId, async () => {
            const moved = await this.store.move(this.scope(repoId), scheduleId, destination);
            this.drop(repoId, scheduleId);
            await this.reloadRepoSchedules(repoId);
            this.adopt(repoId, moved);
            this.emitChange('schedule-added', repoId, moved);
            return moved;
        });
    }

    // ========================================================================
    // Private — timer management
    // ========================================================================

    protected scheduleNextRun(repoId: string, schedule: ScheduleEntry): void {
        if (this.disposed || !schedule.cron) return;

        // Never throws: a schedule saved with a wrong expression just never runs.
        const next = inspectCron(schedule.cron, new Date(), localTimeZone()).next;
        if (!next) return;

        const delayMs = next.getTime() - Date.now();
        if (delayMs < 0) return;

        this.jobs.register({ id: this.jobId(repoId, schedule.id), when: { after: delayMs }, overlap: 'allow', run: () => {
            if (this.disposed) return;
            const current = this.getSchedule(repoId, schedule.id);
            if (!current || current.status !== 'active') return;

            // Timer may fire slightly early due to JS timer imprecision.
            // If we haven't reached the target time yet, reschedule.
            if (Date.now() < next.getTime()) {
                this.scheduleNextRun(repoId, current);
                return;
            }

            if (this.executor.isRunning(schedule.id, repoId)) {
                const missedReason = 'Previous schedule run still active';
                this.executor.recordMissedRun(repoId, current, missedReason);
                getServerLogger().info(
                    { scheduleName: schedule.name, scheduleId: schedule.id },
                    '[ScheduleManager] Skipped run: previous run still active',
                );
                this.executor.whenIdle(schedule.id, repoId).then(() => {
                    const latest = this.getSchedule(repoId, schedule.id);
                    if (latest && latest.status === 'active') {
                        this.scheduleNextRun(repoId, latest);
                    }
                });
                return;
            }

            this.executor.executeRun(repoId, current, { trigger: 'cron' }).finally(() => {
                // Schedule next run after completion (success or failure)
                const latest = this.getSchedule(repoId, schedule.id);
                if (latest && latest.status === 'active') {
                    this.scheduleNextRun(repoId, latest);
                }
            });
        } });
    }

    private async startFire(repoId: string, schedule: ScheduleEntry, fire: ScheduleFire): Promise<ScheduleRunRecord> {
        let started: Awaited<ReturnType<ScheduleExecutor['startRun']>>;
        try {
            started = await this.executor.startRun(repoId, schedule, fire);
        } catch (err) {
            fire.onSettled?.();
            throw err;
        }
        if (fire.onSettled) void started.done.then(fire.onSettled, fire.onSettled);
        return started.run;
    }

    /** Start the oldest waiting fire once the schedule's current run ends. */
    private drainFiresWhenIdle(repoId: string, scheduleId: string): void {
        void this.executor.whenIdle(scheduleId, repoId).then(async () => {
            const key = scheduleRuntimeKey(repoId, scheduleId);
            const pending = this.pendingFires.get(key);
            if (!pending?.length || this.disposed) return;
            const schedule = this.getSchedule(repoId, scheduleId);
            if (!schedule || schedule.status !== 'active') {
                this.dropFires(key);
                return;
            }
            if (!this.executor.isRunning(scheduleId, repoId)) {
                const next = pending.shift()!;
                if (pending.length === 0) this.pendingFires.delete(key);
                if (!canFire(schedule, next)) {
                    next.onSettled?.();
                } else {
                    try {
                        await this.startFire(repoId, schedule, next);
                    } catch (err) {
                        getServerLogger().warn({ err, repoId, scheduleId }, 'ScheduleManager: failed to start a queued fire');
                        this.dropFires(key);
                        return;
                    }
                }
            }
            if (this.pendingFires.get(key)?.length) this.drainFiresWhenIdle(repoId, scheduleId);
        });
    }

    /** Discard a schedule's waiting fires, telling each one it will not run. */
    private dropFires(key: ScheduleRuntimeKey): void {
        const pending = this.pendingFires.get(key);
        this.pendingFires.delete(key);
        for (const fire of pending ?? []) fire.onSettled?.();
    }

    private forgetFires(repoId: string, scheduleId: string): void {
        const key = scheduleRuntimeKey(repoId, scheduleId);
        this.dropFires(key);
        this.fireLimiter.forget(key);
        this.eventLimiter.forget(key);
    }

    private async setApiTrigger(repoId: string, scheduleId: string, api: ScheduleEntry['api']): Promise<void> {
        const updated = await this.applyChange(repoId, () => this.store.setApi(this.scope(repoId), scheduleId, api));
        if (!updated) throw new Error('Schedule not found');
    }

    private scope(repoId: string): ScheduleScope {
        return { repoId, rootPath: this.workspacePaths.get(repoId) };
    }

    /**
     * Run one change of a repo's schedules after those before it, so what
     * this server keeps in memory follows the files in order.
     */
    private change<T>(repoId: string, operation: () => Promise<T>): Promise<T> {
        const current = (this.changeQueues.get(repoId) ?? Promise.resolve()).then(operation);
        const settled = current.then(() => undefined, () => undefined);
        this.changeQueues.set(repoId, settled);
        void settled.then(() => {
            if (this.changeQueues.get(repoId) === settled) this.changeQueues.delete(repoId);
        });
        return current;
    }

    /** Take over the schedule `edit` answers, if there was one to edit. */
    private applyChange(repoId: string, edit: () => Promise<ScheduleEntry | undefined>): Promise<ScheduleEntry | undefined> {
        return this.change(repoId, async () => {
            const schedule = await edit();
            if (!schedule) return undefined;
            this.adopt(repoId, schedule);
            this.emitChange('schedule-updated', repoId, schedule);
            return schedule;
        });
    }

    /** Keep a schedule as it is stored now, and set its timer. */
    protected adopt(repoId: string, schedule: ScheduleEntry): void {
        const maps = schedule.source === 'repo' ? this.repoSchedules : this.schedules;
        let map = maps.get(repoId);
        if (!map) maps.set(repoId, map = new Map());
        map.set(schedule.id, schedule);
        this.jobs.cancel(this.jobId(repoId, schedule.id));
        if (schedule.status === 'active') this.scheduleNextRun(repoId, schedule);
    }

    /** Forget a schedule that is gone, and say so. */
    protected drop(repoId: string, scheduleId: string): void {
        this.jobs.cancel(this.jobId(repoId, scheduleId));
        this.forgetFires(repoId, scheduleId);
        this.history.delete(repoId, scheduleId);
        for (const maps of [this.schedules, this.repoSchedules]) {
            const map = maps.get(repoId);
            if (map?.delete(scheduleId) && map.size === 0) maps.delete(repoId);
        }
        this.emit('change', { type: 'schedule-removed', repoId, scheduleId } as ScheduleChangeEvent);
    }

    private emitChange(type: 'schedule-added' | 'schedule-updated', repoId: string, schedule: ScheduleEntry): void {
        this.emit('change', { type, repoId, scheduleId: schedule.id, schedule } as ScheduleChangeEvent);
    }

    /** Job id per (repo, schedule): repo schedules share ids across workspaces. */
    private jobId(repoId: string, scheduleId: string): string {
        return SCHEDULE_JOB_PREFIX + scheduleRuntimeKey(repoId, scheduleId);
    }

    private handleFailureStop(repoId: string, scheduleId: string): void {
        const schedule = this.schedules.get(repoId)?.get(scheduleId);
        if (!schedule) return;
        schedule.status = 'stopped';
        this.jobs.cancel(this.jobId(repoId, scheduleId));
        this.change(repoId, async () => {
            const stopped = await this.store.update(this.scope(repoId), scheduleId, { status: 'stopped' });
            if (stopped) this.adopt(repoId, stopped);
        }).catch(err => {
            getServerLogger().warn(
                { err, repoId, scheduleId },
                'ScheduleManager: failed to persist stopped schedule after failure',
            );
        });
    }

    // ========================================================================
    // Public — repo schedule management
    // ========================================================================

    /**
     * Register a workspace root path for a repo and load repo-defined schedules
     * from <rootPath>/.github/schedules/.  Sets up a file watcher for live reload.
     * Safe to call multiple times (idempotent — re-registers path and refreshes).
     */
    async registerWorkspacePath(repoId: string, rootPath: string): Promise<RepoScheduleReloadResult> {
        this.workspacePaths.set(repoId, rootPath);
        const result = await this.reloadRepoSchedules(repoId);
        if (rootPath) {
            const scheduleDir = getRepoScheduleDir(rootPath);
            await this.watcher.watch(repoId, scheduleDir, async () => { await this.reloadRepoSchedules(repoId); });
        } else {
            this.watcher.unwatch(repoId);
        }
        return result;
    }

    /**
     * Reload repo-defined schedules for a workspace from disk.
     * Called automatically by the file watcher.
     */
    async reloadRepoSchedules(repoId: string): Promise<RepoScheduleReloadResult> {
        const previous = this.repoReloadQueues.get(repoId);
        const current = (previous ?? Promise.resolve({ ok: true, loaded: 0 }))
            .catch(() => ({ ok: false, loaded: this.repoSchedules.get(repoId)?.size ?? 0 }))
            .then(() => this.reloadRepoSchedulesNow(repoId));
        this.repoReloadQueues.set(repoId, current);
        void current.finally(() => {
            if (this.repoReloadQueues.get(repoId) === current) {
                this.repoReloadQueues.delete(repoId);
            }
        });
        return current;
    }

    private async reloadRepoSchedulesNow(repoId: string): Promise<RepoScheduleReloadResult> {
        const rootPath = this.workspacePaths.get(repoId);
        if (!rootPath) return { ok: true, loaded: 0 };

        const overrides = this.overrideStore?.load(repoId) ?? {};
        let entries: ScheduleEntry[];
        try {
            entries = await loadRepoSchedulesAsync(rootPath, overrides);
        } catch (err) {
            const loaded = this.repoSchedules.get(repoId)?.size ?? 0;
            const message = getErrorMessage(err, 'Failed to reload repo schedules');
            getServerLogger().warn(
                { err, repoId, rootPath, preserved: loaded },
                'ScheduleManager: failed to reload repo schedules; preserving previous schedules',
            );
            return { ok: false, loaded, error: message };
        }

        const newMap = new Map<string, ScheduleEntry>();
        for (const entry of entries) {
            newMap.set(entry.id, entry);
        }

        // Cancel timers for schedules that were removed or are no longer active
        const oldMap = this.repoSchedules.get(repoId);
        if (oldMap) {
            for (const [id, old] of oldMap) {
                const updated = newMap.get(id);
                if (!updated || updated.status !== 'active') {
                    this.jobs.cancel(this.jobId(repoId, id));
                } else if (updated.cron !== old.cron) {
                    // Cron changed — reschedule
                    this.jobs.cancel(this.jobId(repoId, id));
                }
            }
        }

        if (newMap.size > 0) {
            this.repoSchedules.set(repoId, newMap);
        } else {
            this.repoSchedules.delete(repoId);
        }

        for (const entry of newMap.values()) {
            if (entry.status === 'active' && !this.jobs.has(this.jobId(repoId, entry.id))) {
                this.scheduleNextRun(repoId, entry);
            }
        }

        return { ok: true, loaded: newMap.size };
    }
}
