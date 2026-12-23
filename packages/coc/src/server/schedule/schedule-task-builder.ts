/**
 * Pure transformations from a `(repoId, ScheduleEntry, run)` triple into the
 * queue payload that executes it.  Kept free of queue, disk, and timer side
 * effects so the prompt / Ralph / script payload shapes can be fixture-tested
 * without a TaskQueueManager.
 *
 * `ScheduleExecutor` owns the side effects: it calls these builders, then
 * enqueues the returned descriptor and records the resulting task ID.
 */

import type { CreateTaskInput } from '@plusplusoneplusplus/forge';
import { buildRalphIterationTask } from '@plusplusoneplusplus/coc-native';
import { normalizeChatMode } from '../tasks/task-types';
import { TaskDefs } from '@plusplusoneplusplus/coc-native';
import type { ScheduleEntry, ScheduleRunRecord } from './schedule-manager-types';
import { buildFirePayloadBlock, type ScheduleFire } from './schedule-fire';

/** The three payload shapes a schedule can execute as. */
export type ScheduleExecutionKind = 'prompt' | 'ralph' | 'script';

/** Common inputs every builder needs. */
export interface ScheduleTaskContext {
    repoId: string;
    schedule: ScheduleEntry;
    run: ScheduleRunRecord;
    /** What started the run, with any untrusted text it carried. */
    fire: ScheduleFire;
    /** Resolved default model when the schedule does not pin one. */
    defaultModel?: string;
}

/**
 * Decide which payload shape a schedule executes as.
 *
 * `targetType` selects prompt vs. script; within `prompt`, `mode: 'ralph'`
 * selects the Ralph iteration loop.  Unknown target types return undefined so
 * the executor can no-op rather than guess.
 */
export function resolveScheduleExecutionKind(schedule: ScheduleEntry): ScheduleExecutionKind | undefined {
    if (!schedule.targetType || schedule.targetType === 'prompt') {
        return normalizeChatMode(schedule.mode) === 'ralph' ? 'ralph' : 'prompt';
    }
    if (schedule.targetType === 'script') return 'script';
    return undefined;
}

/** The output folder a run writes to, falling back to the workspace task dir. */
export function resolveScheduleOutputFolder(repoId: string, schedule: ScheduleEntry): string {
    return schedule.outputFolder || `~/.coc/repos/${repoId}/tasks`;
}

/**
 * The instruction prompt handed to the agent: output-folder preamble, the
 * instruction file, the structured repo event (if one fired the run), then
 * any fire text wrapped as untrusted data.
 */
export function buildSchedulePrompt(repoId: string, schedule: ScheduleEntry, fire?: ScheduleFire): string {
    return `Output folder: ${resolveScheduleOutputFolder(repoId, schedule)}\n\n`
        + `Follow the instruction ${schedule.target}.`
        + buildFireEventLine(fire)
        + buildFirePayloadBlock(fire);
}

/**
 * The repo event's identifying fields, which CoC derived itself and the
 * agent may rely on. Titles, bodies and branch names stay in the payload.
 */
function buildFireEventLine(fire: ScheduleFire | undefined): string {
    const event = fire?.event;
    if (!event) return '';
    return `\n\nThis run was started by the repo event ${event.event}.${event.action} `
        + `on ${event.repo} #${event.number} (${event.url}).`;
}

/** Queue descriptor for a plain (ask / autopilot) prompt schedule. */
export function buildSchedulePromptTask(ctx: ScheduleTaskContext): CreateTaskInput {
    const { repoId, schedule, fire } = ctx;
    const mode = normalizeChatMode(schedule.mode) ?? 'autopilot';
    return {
        type: 'chat',
        priority: 'normal',
        payload: {
            kind: 'chat',
            mode,
            workspaceId: repoId,
            prompt: buildSchedulePrompt(repoId, schedule, fire),
            provider: schedule.provider,
            context: {
                files: [schedule.target],
                scheduleId: schedule.id,
                scheduleParams: schedule.params,
            },
            workingDirectory: '',
        },
        config: { model: ctx.defaultModel },
        displayName: `[Schedule] ${schedule.name}`,
        repoId,
    };
}

/**
 * Queue descriptor for a run that continues an earlier run's chat
 * (`one-per-item`): the same prompt as a follow-up turn. The chat keeps its
 * own provider and model.
 */
export function buildScheduleFollowUpTask(ctx: ScheduleTaskContext, processId: string): CreateTaskInput {
    const { repoId, schedule, fire } = ctx;
    return {
        type: 'chat',
        priority: 'normal',
        processId,
        payload: {
            kind: 'chat',
            mode: normalizeChatMode(schedule.mode) ?? 'autopilot',
            workspaceId: repoId,
            prompt: buildSchedulePrompt(repoId, schedule, fire),
            processId,
            context: {
                files: [schedule.target],
                scheduleId: schedule.id,
                scheduleParams: schedule.params,
            },
        },
        config: {},
        displayName: `[Schedule] ${schedule.name}`,
        repoId,
    };
}

/** Queue descriptor for a Ralph-mode prompt schedule's first iteration. */
export function buildScheduleRalphTask(
    ctx: ScheduleTaskContext,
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

/** Queue descriptor for a script schedule. */
export function buildScheduleScriptTask(ctx: ScheduleTaskContext): CreateTaskInput {
    const { repoId, schedule } = ctx;
    return {
        type: TaskDefs.runScript.kind,
        priority: 'normal',
        payload: {
            kind: TaskDefs.runScript.kind,
            script: schedule.target,
            workingDirectory: schedule.params?.workingDirectory ?? '',
            scheduleId: schedule.id,
        },
        config: {},
        displayName: `[Schedule:script] ${schedule.name}`,
        repoId,
    };
}
