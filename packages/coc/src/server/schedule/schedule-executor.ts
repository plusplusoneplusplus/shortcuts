/**
 * Owns the per-run lifecycle: enqueueing the appropriate task into the
 * queue manager based on schedule.targetType, tracking which schedules
 * have an in-flight run, and emitting `schedule-triggered` /
 * `schedule-run-complete` events.
 *
 * Pure execution — no timer or CRUD knowledge.  Run history is delegated
 * to `ScheduleRunHistory`; the failure callback lets the parent manager
 * apply onFailure='stop' semantics without reaching back into executor
 * state.
 */

import * as crypto from 'crypto';
import type { CreateTaskInput, QueuedTask, TaskQueueManager } from '@plusplusoneplusplus/forge';
import { toQueueProcessId } from '@plusplusoneplusplus/forge';
import {
    buildScheduleFollowUpTask,
    buildSchedulePrompt,
    buildSchedulePromptTask,
    buildScheduleScriptTask,
    isFailedRalphCompletionReason,
    repoEventItemKey,
    resolveScheduleExecutionKind,
    summarizeFire,
    type ScheduleTaskInput,
} from '@plusplusoneplusplus/coc-native';
import type { ChatPayload } from '../tasks/task-types';
import { getErrorMessage } from '../shared/fs-utils';
import {
    RALPH_DEFAULT_MAX_ITERATIONS,
    readRepoPreferences,
    resolveDefaultModel,
} from '../preferences-handler';
import { buildRalphIterationTask, RalphSessionStore } from '@plusplusoneplusplus/coc-native';
import { captureRalphBaselineSha } from '../ralph/capture-baseline-sha';
import type { RalphSessionCompleteEvent } from '../queue/queue-executor-bridge';
import type {
    ScheduleEntry,
    ScheduleFire,
    ScheduleRunRecord,
    ScheduleChangeEvent,
} from './schedule-manager-types';
import type { ScheduleRunHistory } from './schedule-run-history';
import {
    runtimeKeyMatchesSchedule,
    scheduleRuntimeKey,
    type ScheduleRuntimeKey,
} from './schedule-runtime-key';
import {
    awaitQueueTerminalOutcome,
    createScheduleQueueEventBus,
    getTerminalOutcome,
    ralphSessionCompleteSignal,
    taskCancelledSignal,
    taskCompletedSignal,
    taskFailedSignal,
    type QueueTerminalOutcome,
} from './schedule-queue-await';
import type { ScheduleItemChats } from './schedule-item-chats';

export type ScheduleEventEmit = (event: ScheduleChangeEvent) => void;

/** Invoked when a run fails on a schedule with `onFailure: 'stop'`. */
export type ScheduleFailureStopHandler = (repoId: string, scheduleId: string) => void;

export class ScheduleExecutor {
    private readonly runningSchedules = new Set<ScheduleRuntimeKey>();
    private readonly runningRunPromises = new Map<ScheduleRuntimeKey, Promise<ScheduleRunRecord>>();
    private itemChats: ScheduleItemChats | null = null;

    constructor(
        private readonly queueManager: TaskQueueManager | null,
        private readonly history: ScheduleRunHistory,
        private readonly emit: ScheduleEventEmit,
        private readonly onFailureStop: ScheduleFailureStopHandler,
        private readonly dataDir?: string,
    ) {}

    /** Where `one-per-item` schedules keep each PR's or issue's chat. Without it every run starts a chat. */
    setItemChats(itemChats: ScheduleItemChats | null): void {
        this.itemChats = itemChats;
    }

    /** True when this schedule has an in-flight run *in this workspace*. */
    isRunning(scheduleId: string, repoId: string): boolean {
        return this.runningSchedules.has(scheduleRuntimeKey(repoId, scheduleId));
    }

    /**
     * True when the schedule ID has an in-flight run in *any* workspace.
     *
     * Deliberately separate from `isRunning` so workspace-scoped callers
     * (REST serialization, timer skip checks) cannot reach it by accident and
     * report another workspace's run as their own.
     */
    isAnyRepoRunning(scheduleId: string): boolean {
        for (const key of this.runningSchedules) {
            if (runtimeKeyMatchesSchedule(key, scheduleId)) return true;
        }
        return false;
    }

    /**
     * Execute one run of the schedule and resolve when the queued task reaches
     * a terminal state. Errors during enqueue mark the run as failed and may
     * stop the schedule via `onFailureStop`.
     */
    async executeRun(repoId: string, schedule: ScheduleEntry, fire: ScheduleFire): Promise<ScheduleRunRecord> {
        return (await this.startRun(repoId, schedule, fire)).done;
    }

    /**
     * Start one run: resolves once the task is enqueued (so the run carries
     * its task and process ids), with `done` settling at the terminal state.
     */
    async startRun(
        repoId: string,
        schedule: ScheduleEntry,
        fire: ScheduleFire,
    ): Promise<{ run: ScheduleRunRecord; done: Promise<ScheduleRunRecord> }> {
        const runningKey = scheduleRuntimeKey(repoId, schedule.id);
        const run: ScheduleRunRecord = {
            id: 'run_' + crypto.randomBytes(6).toString('hex'),
            scheduleId: schedule.id,
            repoId,
            startedAt: new Date().toISOString(),
            status: 'running',
            trigger: fire.trigger,
            summary: summarizeFire(fire),
        };

        this.runningSchedules.add(runningKey);
        this.history.add(repoId, schedule.id, run);

        this.emit({
            type: 'schedule-triggered',
            repoId,
            scheduleId: schedule.id,
            schedule,
            run,
        });

        let enqueueError: unknown;
        const enqueued = this.enqueueTask(repoId, schedule, run, fire).catch((err: unknown) => {
            enqueueError = err ?? new Error('Failed to enqueue schedule run');
        });
        const done = enqueued.then(() => this.finishRun(repoId, schedule, run, runningKey, enqueueError));
        this.runningRunPromises.set(runningKey, done);
        await enqueued;
        return { run: { ...run }, done };
    }

    whenIdle(scheduleId: string, repoId: string): Promise<void> {
        const runPromise = this.runningRunPromises.get(scheduleRuntimeKey(repoId, scheduleId));
        if (!runPromise) return Promise.resolve();
        return runPromise.then(() => undefined, () => undefined);
    }

    recordMissedRun(repoId: string, schedule: ScheduleEntry, reason: string): ScheduleRunRecord {
        const now = new Date().toISOString();
        const run: ScheduleRunRecord = {
            id: 'run_' + crypto.randomBytes(6).toString('hex'),
            scheduleId: schedule.id,
            repoId,
            startedAt: now,
            completedAt: now,
            status: 'missed',
            trigger: 'cron',
            durationMs: 0,
            error: reason,
        };

        this.history.add(repoId, schedule.id, run);
        this.emit({
            type: 'schedule-run-complete',
            repoId,
            scheduleId: schedule.id,
            schedule,
            run,
        });
        return run;
    }

    private async finishRun(
        repoId: string,
        schedule: ScheduleEntry,
        run: ScheduleRunRecord,
        runningKey: ScheduleRuntimeKey,
        enqueueError: unknown,
    ): Promise<ScheduleRunRecord> {
        try {
            if (enqueueError !== undefined) throw enqueueError;
            if (!run.taskId) {
                finaliseRun(run, 'completed');
            } else {
                this.history.update(repoId, schedule.id, run);
                const outcome = run.ralphSessionId
                    ? await this.waitForRalphSessionTerminal({
                        taskId: run.taskId,
                        sessionId: run.ralphSessionId,
                        workspaceId: repoId,
                        scheduleRunId: run.id,
                    })
                    : await this.waitForTaskTerminal(run.taskId);
                if (outcome.status === 'completed') {
                    finaliseRun(run, 'completed');
                } else if (outcome.status === 'cancelled') {
                    finaliseRun(run, 'cancelled');
                } else {
                    finaliseRun(run, 'failed', outcome.error);
                    if (schedule.onFailure === 'stop') {
                        this.onFailureStop(repoId, schedule.id);
                    }
                }
            }
        } catch (err) {
            finaliseRun(run, 'failed', err);
            if (schedule.onFailure === 'stop') {
                this.onFailureStop(repoId, schedule.id);
            }
        } finally {
            this.runningSchedules.delete(runningKey);
            this.runningRunPromises.delete(runningKey);
            this.history.update(repoId, schedule.id, run);
        }

        this.emit({
            type: 'schedule-run-complete',
            repoId,
            scheduleId: schedule.id,
            schedule,
            run,
        });

        return run;
    }

    private waitForTaskTerminal(taskId: string): Promise<QueueTerminalOutcome> {
        const bus = createScheduleQueueEventBus(this.queueManager);
        if (!bus) return Promise.resolve({ status: 'completed' });

        const matchesTask = (task: QueuedTask) => task.id === taskId;
        return awaitQueueTerminalOutcome({
            bus,
            taskId,
            precheck: getTerminalOutcome,
            signals: [
                taskCompletedSignal(matchesTask),
                taskFailedSignal(matchesTask),
                taskCancelledSignal(matchesTask),
            ],
        });
    }

    private waitForRalphSessionTerminal(input: {
        taskId: string;
        sessionId: string;
        workspaceId: string;
        scheduleRunId: string;
    }): Promise<QueueTerminalOutcome> {
        const bus = createScheduleQueueEventBus(this.queueManager);
        if (!bus) return Promise.resolve({ status: 'completed' });

        const matchesScheduledTask = (task: QueuedTask) => matchesScheduledRalphTask(input, task);
        return awaitQueueTerminalOutcome({
            bus,
            taskId: input.taskId,
            // A completed queue task is not terminal for a Ralph schedule — the
            // session's final-check / gap-fix loop keeps running.  Only a
            // failed or cancelled queue task ends the run early; success arrives
            // via the `ralphSessionComplete` signal.
            precheck: task => {
                const outcome = getTerminalOutcome(task);
                return outcome && outcome.status !== 'completed' ? outcome : undefined;
            },
            signals: [
                ralphSessionCompleteSignal(
                    event => matchesRalphSession(input, event),
                    reason => isFailedRalphCompletionReason(reason)
                        ? { status: 'failed', error: reason }
                        : { status: 'completed' },
                ),
                taskFailedSignal(matchesScheduledTask),
                taskCancelledSignal(matchesScheduledTask),
            ],
        });
    }

    /**
     * Build the queue payload for this schedule and enqueue it, stamping the
     * resulting task/process IDs onto the run record.
     *
     * Payload construction lives in coc-native (`schedule-rules.ts`), except
     * the Ralph iteration's, which the Ralph loop shares; everything here is the side effect around it (default-model lookup, Ralph session
     * bootstrap, enqueue).
     */
    private async enqueueTask(
        repoId: string,
        schedule: ScheduleEntry,
        run: ScheduleRunRecord,
        fire: ScheduleFire,
    ): Promise<void> {
        if (!this.queueManager) return;

        const kind = resolveScheduleExecutionKind(schedule);
        if (!kind) return;

        const input: ScheduleTaskInput = {
            repoId,
            schedule,
            fire,
            defaultModel: kind === 'script' ? undefined : this.resolveModel(repoId, schedule),
        };

        if (kind === 'ralph') {
            const sessionId = createRalphSessionId();
            const originalGoal = buildSchedulePrompt(repoId, schedule, fire);
            const taskId = await startScheduleRalph(this.queueManager, this.dataDir, {
                repoId, schedule, run, sessionId, originalGoal, defaultModel: input.defaultModel,
            });
            run.taskId = taskId;
            run.processId = toQueueProcessId(taskId);
            run.ralphSessionId = sessionId;
            return;
        }

        if (kind === 'script') {
            const taskId = this.queueManager.enqueue(buildScheduleScriptTask(input) as CreateTaskInput);
            run.taskId = taskId;
            run.processId = toQueueProcessId(taskId);
            return;
        }

        const itemKey = schedule.chatPolicy === 'one-per-item' && fire.event && this.itemChats
            ? repoEventItemKey(fire.event)
            : undefined;
        const chatId = itemKey ? await this.itemChats!.find(repoId, schedule.id, itemKey) : undefined;
        const taskId = this.queueManager.enqueue(
            (chatId ? buildScheduleFollowUpTask(input, chatId) : buildSchedulePromptTask(input)) as CreateTaskInput,
        );
        run.taskId = taskId;
        run.processId = chatId ?? toQueueProcessId(taskId);
        if (itemKey) this.itemChats!.remember(repoId, schedule.id, itemKey, run.processId);
    }

    /** The schedule's pinned model, else the workspace's schedule default. */
    private resolveModel(repoId: string, schedule: ScheduleEntry): string | undefined {
        return schedule.model
            || (this.dataDir ? resolveDefaultModel(this.dataDir, repoId, 'schedule') : undefined)
            || undefined;
    }
}

/** Record a Ralph session for a schedule's run and enqueue its first iteration; resolves the task's id. */
export async function startScheduleRalph(
    queue: Pick<TaskQueueManager, 'enqueue'>,
    dataDir: string | undefined,
    { sessionId, originalGoal, ...ctx }: {
        repoId: string; schedule: ScheduleEntry; run: Pick<ScheduleRunRecord, 'id'>;
        sessionId: string; originalGoal: string; defaultModel?: string;
    },
): Promise<string> {
    const { repoId, schedule } = ctx;
    const maxIterations = (dataDir ? readRepoPreferences(dataDir, repoId).maxRalphIterations : undefined) ?? RALPH_DEFAULT_MAX_ITERATIONS;
    if (dataDir) {
        // Best-effort PR-submit baseline: schedules only know a checkout
        // path when the schedule params carry one.
        const baselineSha = await captureRalphBaselineSha({ workingDirectory: schedule.params?.workingDirectory });
        await new RalphSessionStore({ dataDir }).initSession(repoId, sessionId, { originalGoal, maxIterations, baselineSha });
    }
    return queue.enqueue(buildScheduleRalphTask(ctx, { sessionId, originalGoal, maxIterations, dataDir }));
}

/** The task of a Ralph-mode prompt schedule's first iteration. */
export function buildScheduleRalphTask(
    ctx: { repoId: string; schedule: ScheduleEntry; run: Pick<ScheduleRunRecord, 'id'>; defaultModel?: string },
    input: { sessionId: string; originalGoal: string; maxIterations: number; dataDir?: string },
): CreateTaskInput {
    const { repoId, schedule, run } = ctx;
    return {
        ...buildRalphIterationTask({
            workspaceId: repoId,
            workingDirectory: '',
            sessionId: input.sessionId,
            originalGoal: input.originalGoal,
            iteration: 1,
            maxIterations: input.maxIterations,
            dataDir: input.dataDir,
            displayName: `[Schedule:Ralph] ${schedule.name}`,
            provider: schedule.provider,
            extraContext: {
                scheduleId: schedule.id,
                scheduleRunId: run.id,
                scheduleParams: schedule.params,
            },
        }),
        config: { model: ctx.defaultModel },
    };
}

function createRalphSessionId(): string {
    return `ralph-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
}

function matchesRalphSession(
    input: { sessionId: string; workspaceId: string },
    event: RalphSessionCompleteEvent,
): boolean {
    return event.workspaceId === input.workspaceId && event.sessionId === input.sessionId;
}

function matchesScheduledRalphTask(
    input: { sessionId: string; scheduleRunId: string },
    task: QueuedTask | undefined,
): boolean {
    const payload = task?.payload as Partial<ChatPayload> | undefined;
    return payload?.context?.ralph?.sessionId === input.sessionId
        && payload.context.scheduleRunId === input.scheduleRunId;
}

/** Stamp completedAt, durationMs, and optionally error on a run record. */
function finaliseRun(
    run: ScheduleRunRecord,
    status: 'completed' | 'failed' | 'cancelled',
    error?: unknown,
): void {
    run.status = status;
    run.completedAt = new Date().toISOString();
    run.durationMs = new Date(run.completedAt).getTime() - new Date(run.startedAt).getTime();
    if (error !== undefined) {
        run.error = getErrorMessage(error);
    }
}
