/**
 * Schedules when coc-server starts them
 * (`COC_STORE_OWNER_SCHEDULE_RUNS=server`, `rust/server/src/schedule_runs.rs`).
 *
 * Here the schedules are still listed and changed, and each change is then
 * named to coc-server, which reads the files, keeps the clocks, builds each
 * run's task and writes the run rows. This process puts the task into its
 * queue, starts Ralph sessions and tells the pages of each run. coc-server
 * also watches the repos (`repo_events.rs`) and says here how that goes.
 * Schedules, runs and tasks travel as JSON text, so their keys stay in order.
 */
import * as crypto from 'crypto';
import { internalChannel, type InternalChannelClient } from '@plusplusoneplusplus/coc-native';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import type { CreateTaskInput, TaskQueueManager } from '@plusplusoneplusplus/forge';
import type { RepoEventSourceStatus } from '@plusplusoneplusplus/coc-shared/coc';
import type { FrontRegistration } from '../front-events';
import type { RalphSessionCompleteEvent } from '../queue/queue-executor-bridge';
import { serverTimeZone } from '../rpc/server-service';
import { startScheduleRalph } from './schedule-executor';
import { ScheduleFireError, ScheduleManager, type RepoScheduleReloadResult, type ScheduleFireResult } from './schedule-manager';
import type { ScheduleChangeEvent, ScheduleEntry, ScheduleFire, ScheduleRunRecord, ScheduleRunStore } from './schedule-manager-types';

/** A Ralph run reads its repo's git state before it is queued. */
const FIRE_TIMEOUT_MS = 2 * 60_000;

type FireAnswer =
    | { run: ScheduleRunRecord }
    | { position: number }
    | { refused: { code: ScheduleFireError['code']; message: string } };

export class FrontScheduleManager extends ScheduleManager {
    /** The runs in progress, by id. */
    private readonly going = new Map<string, ScheduleRunRecord>();
    /** What to call once a fire is over, by the name coc-server knows it by. */
    private readonly fires = new Map<string, () => void>();
    private readonly eventSources = new Map<string, RepoEventSourceStatus>();
    private readonly queue: TaskQueueManager;
    private readonly channel: Pick<InternalChannelClient, 'call'>;
    private readonly onRalphEnded = ({ sessionId, reason }: RalphSessionCompleteEvent) => this.tell('ralph_ended', { sessionId, reason });

    constructor(
        [persistence, queue, ...rest]: ConstructorParameters<typeof ScheduleManager>,
        private readonly dir: string,
        channel?: Pick<InternalChannelClient, 'call'>,
    ) {
        super(persistence, queue, ...rest);
        this.queue = queue!;
        this.channel = channel ?? internalChannel();
        this.queue.on('ralphSessionComplete' as never, this.onRalphEnded as never);
    }

    override async restore(): Promise<void> {
        await super.restore();
        for (const repoId of new Set(this.listAllSchedules().map(entry => entry.repoId))) {this.changed(repoId);}
    }

    /** coc-server writes the rows. */
    override restoreRunHistory(persistence: ScheduleRunStore): void {
        super.restoreRunHistory({ loadAll: () => persistence.loadAll(), upsert: () => {}, trim: () => {} } as unknown as ScheduleRunStore);
    }

    override async reloadRepoSchedules(repoId: string): Promise<RepoScheduleReloadResult> {
        const result = await super.reloadRepoSchedules(repoId);
        this.changed(repoId);
        return result;
    }

    /** Resolves when the run finishes. */
    override async triggerRun(repoId: string, scheduleId: string, text?: string): Promise<ScheduleRunRecord> {
        let settle = () => {};
        const settled = new Promise<void>(resolve => { settle = resolve; });
        const answer = await this.send(repoId, scheduleId, { trigger: 'manual', text, onSettled: settle });
        if (!('run' in answer)) {throw new Error('Schedule not found');}
        await settled;
        return this.getRunHistory(repoId, scheduleId).find(run => run.id === answer.run.id) ?? answer.run;
    }

    override isRunning(scheduleId: string, repoId: string): boolean {
        return [...this.going.values()].some(run => run.scheduleId === scheduleId && run.repoId === repoId);
    }

    override isAnyRepoRunning(scheduleId: string): boolean {
        return [...this.going.values()].some(run => run.scheduleId === scheduleId);
    }

    override dispose(): void {
        this.queue.off('ralphSessionComplete' as never, this.onRalphEnded as never);
        this.tell('stop', {});
        for (const name of [...this.fires.keys()]) {this.settled(name);}
        super.dispose();
    }

    protected override async acceptFire(repoId: string, scheduleId: string, fire: ScheduleFire): Promise<ScheduleFireResult> {
        const answer = await this.send(repoId, scheduleId, fire);
        if ('refused' in answer) {throw new ScheduleFireError(answer.refused.code, answer.refused.message);}
        return 'run' in answer ? { status: 'started', run: answer.run } : { status: 'queued', position: answer.position };
    }

    protected override scheduleNextRun(): void {}

    protected override adopt(repoId: string, schedule: ScheduleEntry): void {
        super.adopt(repoId, schedule);
        this.changed(repoId);
    }

    protected override drop(repoId: string, scheduleId: string): void {
        super.drop(repoId, scheduleId);
        this.changed(repoId);
    }

    /** A run of coc-server started, got its task, or ended. */
    ran(type: string, run: ScheduleRunRecord): void {
        const { id, repoId, scheduleId } = run;
        if (type === 'schedule-triggered' || run.status === 'missed') {this.history.add(repoId, scheduleId, run);}
        else {this.history.update(repoId, scheduleId, run);}
        if (run.status === 'running') {this.going.set(id, run);}
        else {this.going.delete(id);}
        if (type === 'schedule-run-queued') {return;}
        this.emit('change', { type, repoId, scheduleId, schedule: this.getSchedule(repoId, scheduleId), run } as ScheduleChangeEvent);
    }

    settled(name: string): void {
        const settle = this.fires.get(name);
        this.fires.delete(name);
        settle?.();
    }

    /** Where a workspace's repo events come from, as coc-server last said. */
    repoEventStatus(repoId: string): RepoEventSourceStatus {
        return this.eventSources.get(repoId) ?? { state: 'idle' };
    }

    setRepoEventStatus(repoId: string, status: RepoEventSourceStatus): void {
        this.eventSources.set(repoId, status);
    }

    queueTask(task: CreateTaskInput): string {
        return this.queue.enqueue(task);
    }

    startRalph(input: Parameters<typeof startScheduleRalph>[2]): Promise<string> {
        return startScheduleRalph(this.queue, this.dir, input);
    }

    private async send(repoId: string, scheduleId: string, { onSettled, ...fire }: ScheduleFire): Promise<FireAnswer> {
        const name = crypto.randomUUID();
        if (onSettled) {this.fires.set(name, onSettled);}
        const body = { workspaceId: repoId, scheduleId, fire, name: onSettled && name };
        try {
            const answer = await this.channel.call<FireAnswer>('schedule_runs', 'fire', body, FIRE_TIMEOUT_MS);
            if ('refused' in answer) {this.fires.delete(name);}
            return answer;
        } catch (error) {
            this.settled(name);
            throw error;
        }
    }

    /** The files are written already, so coc-server reads them at its next start even if this call is lost. */
    private changed(workspaceId: string): void {
        this.tell('changed', { workspaceId, rootPath: this.getWorkspacePath(workspaceId), timeZone: serverTimeZone() });
    }

    private tell(op: string, body: object): void {
        this.channel.call('schedule_runs', op, body).catch(error => {
            getLogger().error(LogCategory.AI, `[Schedules] coc-server did not take ${op}: ${message(error)}`);
        });
    }
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** What coc-server's schedules tell and ask this process. */
export function scheduleRunsFrontRegistration({ scheduleManager }: { scheduleManager: ScheduleManager }): FrontRegistration {
    const schedules = () => {
        if (!(scheduleManager instanceof FrontScheduleManager)) {throw new Error('coc-server does not start the schedules');}
        return scheduleManager;
    };
    /** A failure is part of the answer: coc-server records it on the run. */
    const queued = async (queue: () => string | Promise<string>) => {
        try {
            return { id: await queue() };
        } catch (error) {
            return { error: message(error) };
        }
    };
    return {
        events: {
            'schedule-run': { fields: ['type', 'run'], handle: ({ type, run }) => schedules().ran(type, JSON.parse(run)) },
            'repo-event-status': { fields: ['workspaceId', 'status'], handle: ({ workspaceId, status }) => schedules().setRepoEventStatus(workspaceId, JSON.parse(status)) },
            'schedule-settled': { fields: ['name'], handle: ({ name }) => schedules().settled(name) },
        },
        queries: {
            'schedule-task': async ({ task }) => typeof task === 'string' ? queued(() => schedules().queueTask(JSON.parse(task))) : undefined,
            'schedule-ralph': async ({ workspaceId, schedule, runId, sessionId, goal, model }) => {
                if (![workspaceId, schedule, runId, sessionId, goal].every(value => typeof value === 'string')) {return undefined;}
                return queued(() => schedules().startRalph({
                    repoId: workspaceId as string, schedule: JSON.parse(schedule as string), run: { id: runId as string },
                    sessionId: sessionId as string, originalGoal: goal as string, defaultModel: model as string | undefined ?? undefined,
                }));
            },
        },
    };
}
