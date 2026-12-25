/**
 * What coc-server's schedules (`rust/server/src/schedule_runs.rs`) need of this
 * server while its queue goes first: a run's task goes into the queue here, a
 * Ralph run starts here, and the open pages hear of each change here.
 * coc-server hears from here when the repos changed, when a Ralph session
 * ended, and when to stop.
 * Schedules and tasks travel as JSON text, so their keys stay in order.
 */
import { internalChannel, openSchedules, type InternalChannelClient } from '@plusplusoneplusplus/coc-native';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import type { TaskQueueManager } from '@plusplusoneplusplus/forge';
import type { FrontRegistration } from '../front-events';
import type { RalphSessionCompleteEvent } from '../queue/queue-executor-bridge';
import { getErrorMessage } from '../shared/fs-utils';
import type { ProcessWebSocketServer } from '../streaming/websocket';
import { migrateSchedulesFromJson } from './schedule-json-migration';
import { startScheduleRalph } from './schedule-ralph';

export interface FireAnswer {
    status: number;
    /** JSON text. */
    body: string;
}

/** A fire reads the schedule and queues its task before it answers. */
const FIRE_TIMEOUT_MS = 2 * 60_000;

export class FrontSchedules {
    private readonly onRalphEnded = ({ sessionId, reason }: RalphSessionCompleteEvent) => { void this.tell('ralph_ended', { sessionId, reason }); };

    constructor(
        private readonly queue: TaskQueueManager,
        private readonly dataDir: string,
        private readonly channel: Pick<InternalChannelClient, 'call' | 'configured'> = internalChannel(),
    ) {
        queue.on('ralphSessionComplete' as never, this.onRalphEnded as never);
    }

    /** Tell coc-server where the schedules are, and hand it those of old versions. */
    async open(): Promise<void> {
        if (!this.channel.configured) {return;}
        try {
            await openSchedules(this.dataDir);
            await migrateSchedulesFromJson(this.dataDir);
        } catch (error) {
            getLogger().error(LogCategory.AI, `[Schedules] coc-server did not open the schedules: ${getErrorMessage(error)}`);
        }
    }

    /** The repos in the chat database changed: coc-server follows the schedules of those there now. */
    reposChanged(): Promise<void> {
        return this.tell('repos', {});
    }

    /** Start a schedule by its API trigger; coc-server checks the token. */
    fire(request: { path: string; authorization?: string; body: string }): Promise<FireAnswer> {
        return this.channel.call<FireAnswer>('schedule_runs', 'fire', request, FIRE_TIMEOUT_MS);
    }

    dispose(): void {
        this.queue.off('ralphSessionComplete' as never, this.onRalphEnded as never);
        void this.tell('stop', {});
    }

    front(getWsServer: () => Pick<ProcessWebSocketServer, 'broadcastProcessEvent'> | undefined): FrontRegistration {
        const show = (repoId: string) => getWsServer()?.broadcastProcessEvent({ type: 'schedules-changed', repoId });
        /** A failure is part of the answer: coc-server records it on the run. */
        const queued = async (queue: () => string | Promise<string>) => {
            try {
                return { id: await queue() };
            } catch (error) {
                return { error: getErrorMessage(error) };
            }
        };
        return {
            events: {
                'schedule-run': { fields: ['run'], handle: ({ run }) => show((JSON.parse(run) as { repoId: string }).repoId) },
                'schedule-changed': { fields: ['workspaceId'], handle: ({ workspaceId }) => show(workspaceId) },
                'repo-event-status': { fields: ['workspaceId'], handle: ({ workspaceId }) => show(workspaceId) },
            },
            queries: {
                'schedule-task': async ({ task }) => typeof task === 'string' ? queued(() => this.queue.enqueue(JSON.parse(task))) : undefined,
                'schedule-ralph': async ({ workspaceId, schedule, runId, sessionId, goal, model }) => {
                    if (![workspaceId, schedule, runId, sessionId, goal].every(value => typeof value === 'string')) {return undefined;}
                    return queued(() => startScheduleRalph(this.queue, this.dataDir, {
                        repoId: workspaceId as string, schedule: JSON.parse(schedule as string), runId: runId as string,
                        sessionId: sessionId as string, originalGoal: goal as string, defaultModel: model as string | undefined ?? undefined,
                    }));
                },
            },
        };
    }

    private async tell(op: string, body: object): Promise<void> {
        if (!this.channel.configured) {return;}
        try {
            await this.channel.call('schedule_runs', op, body);
        } catch (error) {
            getLogger().error(LogCategory.AI, `[Schedules] coc-server did not take ${op}: ${getErrorMessage(error)}`);
        }
    }
}
