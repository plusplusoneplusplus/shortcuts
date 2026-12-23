/**
 * Sends a cron's message into its chat: the chat's finished task runs again
 * with the cron's prompt, or a new follow-up task is queued.
 */
import type { ProcessStore, TaskQueueManager } from '@plusplusoneplusplus/forge';
import { toTaskId } from '@plusplusoneplusplus/forge';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import { resolveFollowUpMode } from '../executors/follow-up-mode';
import type { CronEntry } from './cron-types';

export interface CronMessageDeps {
    processStore: ProcessStore;
    queueManager: TaskQueueManager | null;
    /** Resolve the repo/workspace ID for a given processId. */
    resolveWorkspaceId: (processId: string) => Promise<string | undefined>;
}

export async function sendCronMessage(deps: CronMessageDeps, cron: CronEntry): Promise<void> {
    const queueManager = deps.queueManager;
    if (!queueManager) {
        throw new Error('TaskQueueManager not available');
    }

    // Find the existing task for this process so we can requeue it
    const taskId = toTaskId(cron.processId);
    const existingTask = queueManager.getTask(taskId);

    if (existingTask && existingTask.status === 'completed') {
        // Requeue from history with the cron prompt.
        // Re-resolve mode (don't trust stale value on the existing task —
        // the process's metadata.mode may have changed since the original
        // turn was enqueued).
        const mode = await resolveFollowUpMode(deps.processStore, cron.processId);
        queueManager.updateTask(taskId, {
            displayName: displayName(cron),
            payload: {
                ...existingTask.payload,
                mode,
                prompt: cron.prompt,
                processId: cron.processId,
                ...(cron.model ? { model: cron.model } : {}),
                context: {
                    ...((existingTask.payload as Record<string, unknown>).context as Record<string, unknown> ?? {}),
                    cronId: cron.id,
                    source: 'cron',
                },
            },
        });
        if (!queueManager.requeueFromHistory(taskId)) {
            await enqueueNewTask(deps, queueManager, cron);
        }
    } else if (!existingTask || existingTask.status === 'cancelled') {
        // No existing task in queue or cancelled — enqueue a new follow-up
        await enqueueNewTask(deps, queueManager, cron);
    } else {
        // Task exists but is queued/running — shouldn't happen due to guards,
        // but handle gracefully
        getLogger().warn(LogCategory.AI, `[CronExecutor] Unexpected task status for cron ${cron.id}: ${existingTask.status}`);
        throw new Error(`Process task in unexpected state: ${existingTask.status}`);
    }
}

async function enqueueNewTask(deps: CronMessageDeps, queueManager: TaskQueueManager, cron: CronEntry): Promise<void> {
    const workspaceId = await deps.resolveWorkspaceId(cron.processId);
    const mode = await resolveFollowUpMode(deps.processStore, cron.processId);

    queueManager.enqueue({
        type: 'chat',
        priority: 'normal',
        payload: {
            kind: 'chat',
            mode,
            prompt: cron.prompt,
            processId: cron.processId,
            ...(cron.model ? { model: cron.model } : {}),
            context: {
                cronId: cron.id,
                source: 'cron',
            },
        },
        config: { ...(cron.model ? { model: cron.model } : {}) },
        displayName: displayName(cron),
        repoId: workspaceId,
    });
}

const displayName = (cron: CronEntry) => `[Cron] ${cron.description || cron.prompt.substring(0, 40)}`;
