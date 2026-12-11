import type { SentinelTodoOwner } from '../sentinel-todos/sentinel-todo-store';
import { nextCronTime } from '@plusplusoneplusplus/coc-client';
import type { BackgroundScheduler } from '../schedule/background-scheduler';
import { validateScrubCron } from './coda-model';
import type { CodaRunService } from './coda-runs';
import type { CodaStore } from './coda-store';

/** Future-only, owner-scoped cron ticks. RunService owns overlap and unchanged skips. */
export class ScrubberScheduler {
    private static readonly PREFIX = 'coda:';
    private readonly generations = new Map<string, { validated: boolean }>();
    private disposed = false;

    constructor(private readonly deps: {
        scrubber: Pick<CodaStore, 'getConfig' | 'listEnabledOwners'>;
        runs: Pick<CodaRunService, 'start'>;
        getEnabled: () => boolean;
        assertOwner: (owner: SentinelTodoOwner) => Promise<void>;
        /** Shared background scheduler; each owner's next scrub is a `coda:<owner>` one-shot. */
        scheduler: BackgroundScheduler;
        now?: () => Date;
    }) {}

    refreshAll(): void {
        this.deps.scheduler.cancelPrefix(ScrubberScheduler.PREFIX);
        this.generations.clear();
        if (this.disposed || !this.deps.getEnabled()) return;
        for (const owner of this.deps.scrubber.listEnabledOwners()) this.refresh(owner);
    }

    refresh(owner: SentinelTodoOwner): void {
        const key = JSON.stringify([owner.workspaceId, owner.processId]);
        this.deps.scheduler.cancel(ScrubberScheduler.PREFIX + key);
        this.generations.delete(key);
        if (this.disposed || !this.deps.getEnabled()) return;
        const config = this.deps.scrubber.getConfig(owner);
        if (!config.enabled || config.paused || validateScrubCron(config.cron, this.now())) return;
        const generation = { validated: false };
        this.generations.set(key, generation);
        void this.arm(owner, key, generation).catch(error => {
            console.error('[sentinel-scrubber] Could not arm schedule:', error);
        });
    }

    dispose(): void {
        this.disposed = true;
        this.deps.scheduler.cancelPrefix(ScrubberScheduler.PREFIX);
        this.generations.clear();
    }

    /** Snapshot admission must still belong to a current, validated owner timer. */
    canStart(owner: SentinelTodoOwner): boolean {
        const key = JSON.stringify([owner.workspaceId, owner.processId]);
        const generation = this.generations.get(key);
        return !!generation?.validated && this.current(key, generation);
    }

    private current(key: string, generation: object): boolean {
        return !this.disposed && this.deps.getEnabled() && this.generations.get(key) === generation;
    }

    private async arm(owner: SentinelTodoOwner, key: string, generation: { validated: boolean }): Promise<void> {
        try { await this.deps.assertOwner(owner); }
        catch { if (this.current(key, generation)) this.generations.delete(key); return; }
        if (!this.current(key, generation)) return;
        generation.validated = true;
        const config = this.deps.scrubber.getConfig(owner);
        if (!config.enabled || config.paused) return;
        const next = nextCronTime(config.cron, this.now());
        if (!next) return;
        this.deps.scheduler.register({ id: ScrubberScheduler.PREFIX + key, when: { after: next.getTime() - this.now().getTime() }, overlap: 'allow', run: () => {
            // A timer can fire a moment early. Re-arm the same due date.
            if (this.now().getTime() < next.getTime()) {
                if (this.current(key, generation)) void this.arm(owner, key, generation);
                return;
            }
            void this.tick(owner, key, generation);
        } });
    }

    private async tick(owner: SentinelTodoOwner, key: string, generation: { validated: boolean }): Promise<void> {
        try {
            await this.deps.assertOwner(owner);
            if (!this.current(key, generation)) return;
            const config = this.deps.scrubber.getConfig(owner);
            if (!config.enabled || config.paused) return;
            await this.deps.runs.start(owner, { trigger: 'schedule' });
        } catch (error) {
            console.error('[sentinel-scrubber] Could not start scheduled run:', error);
        } finally {
            if (this.current(key, generation)) this.refresh(owner);
        }
    }

    private now(): Date { return this.deps.now?.() ?? new Date(); }
}
