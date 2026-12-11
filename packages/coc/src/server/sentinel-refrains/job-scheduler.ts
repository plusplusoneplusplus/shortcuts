import { nextCronTime } from '@plusplusoneplusplus/coc-client';
import type { BackgroundScheduler } from '../schedule/background-scheduler';
import type { SentinelTodoOwner } from '../sentinel-todos/sentinel-todo-store';
import type { RefrainRecord, SentinelRefrainStore } from './refrain-store';
import type { SentinelRefrainService } from './refrain-service';

/** Future-only local-server cron dates. Each job re-arms at admission, not completion. */
export class SentinelJobScheduler {
    private static readonly PREFIX = 'refrain:';
    private generation = 0;
    private disposed = false;
    constructor(private readonly deps: {
        jobs: SentinelRefrainStore;
        service: Pick<SentinelRefrainService, 'assertOwner' | 'tick'>;
        getEnabled: () => boolean;
        /** Shared background scheduler; each armed job is a `refrain:<owner,id>` one-shot. */
        scheduler: BackgroundScheduler;
        now?: () => Date;
    }) {}

    refreshAll(): void {
        const generation = ++this.generation;
        this.deps.scheduler.cancelPrefix(SentinelJobScheduler.PREFIX);
        if (this.disposed || !this.deps.getEnabled()) return;
        for (const { owner, job } of this.deps.jobs.all()) {
            if (job.enabled && job.cron) void this.arm(owner, job.id, generation).catch(error =>
                console.error('[sentinel-jobs] Could not arm job schedule:', error));
        }
    }

    dispose(): void { this.disposed = true; this.generation++; this.deps.scheduler.cancelPrefix(SentinelJobScheduler.PREFIX); }

    private current(generation: number): boolean {
        return !this.disposed && generation === this.generation && this.deps.getEnabled();
    }

    private async arm(owner: SentinelTodoOwner, id: string, generation: number, due?: Date): Promise<void> {
        try { await this.deps.service.assertOwner(owner); } catch { return; }
        if (!this.current(generation)) return;
        const job = this.deps.jobs.get(owner, id);
        if (!job.enabled || !job.cron) return;
        const now = this.deps.now?.() ?? new Date();
        const next = due ?? nextCronTime(job.cron, now);
        if (!next) return;
        const key = JSON.stringify([owner.workspaceId, owner.processId, id]);
        this.deps.scheduler.register({ id: SentinelJobScheduler.PREFIX + key, when: { after: next.getTime() - now.getTime() }, overlap: 'allow', run: () => {
            if (!this.current(generation)) return;
            if ((this.deps.now?.() ?? new Date()).getTime() < next.getTime()) {
                void this.arm(owner, id, generation, next);
                return;
            }
            // Re-arm independently of run completion, so overlaps remain observable.
            void this.arm(owner, id, generation);
            void this.deps.service.tick(owner, id, () => this.armed(owner, job)).catch(error =>
                console.error('[sentinel-jobs] Scheduled job admission failed:', error));
        } });
    }

    /**
     * Liveness of an admitted tick, scoped to its own job: refreshAll() and other jobs' changes never
     * cancel it, but its own edit, delete or schedule toggle, the jobs flag and disposal do.
     */
    private armed(owner: SentinelTodoOwner, armed: RefrainRecord): boolean {
        if (this.disposed || !this.deps.getEnabled()) return false;
        try {
            const job = this.deps.jobs.get(owner, armed.id);
            return job.revision === armed.revision && job.enabled && job.cron === armed.cron;
        } catch { return false; }
    }
}
