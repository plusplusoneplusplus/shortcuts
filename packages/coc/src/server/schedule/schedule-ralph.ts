/** The Ralph runs of schedules: coc-server says when one starts, its loop runs from this server's queue. */
import { buildRalphIterationTask, RalphSessionStore } from '@plusplusoneplusplus/coc-native';
import type { CreateTaskInput, TaskQueueManager } from '@plusplusoneplusplus/forge';
import { RALPH_DEFAULT_MAX_ITERATIONS, readRepoPreferences } from '../preferences-handler';
import { captureRalphBaselineSha } from '../ralph/capture-baseline-sha';
import type { ChatProvider } from '../tasks/task-types';

export interface ScheduleRalphStart {
    repoId: string;
    schedule: { id: string; name: string; params?: Record<string, string>; provider?: ChatProvider };
    runId: string;
    sessionId: string;
    originalGoal: string;
    defaultModel?: string;
}

/** Record a Ralph session for a schedule's run and enqueue its first iteration; resolves the task's id. */
export async function startScheduleRalph(
    queue: Pick<TaskQueueManager, 'enqueue'>,
    dataDir: string,
    { repoId, schedule, runId, sessionId, originalGoal, defaultModel }: ScheduleRalphStart,
): Promise<string> {
    const maxIterations = readRepoPreferences(dataDir, repoId).maxRalphIterations ?? RALPH_DEFAULT_MAX_ITERATIONS;
    // Best-effort PR-submit baseline: schedules only know a checkout path when
    // the schedule params carry one.
    const baselineSha = await captureRalphBaselineSha({ workingDirectory: schedule.params?.workingDirectory });
    await new RalphSessionStore({ dataDir }).initSession(repoId, sessionId, { originalGoal, maxIterations, baselineSha });
    const task: CreateTaskInput = {
        ...buildRalphIterationTask({
            workspaceId: repoId,
            workingDirectory: '',
            sessionId,
            originalGoal,
            iteration: 1,
            maxIterations,
            dataDir,
            displayName: `[Schedule:Ralph] ${schedule.name}`,
            provider: schedule.provider,
            extraContext: { scheduleId: schedule.id, scheduleRunId: runId, scheduleParams: schedule.params },
        }),
        config: { model: defaultModel },
    };
    return queue.enqueue(task);
}
