/**
 * Chat reads (one chat with its history page, its turns, the summaries index,
 * process lists and full-text search), shared by the `/api/processes` read
 * routes and ChatService so both answer the same data.
 */

import type { AIProcess, AIProcessStatus, ProcessHistoryOptions, ProcessStore, QueuedTask } from '@plusplusoneplusplus/forge';
import { getProcessInfo, isQueueProcessId, toQueueProcessId, toTaskId } from '@plusplusoneplusplus/forge';
import { isChatStyle, type ChatStyle } from '@plusplusoneplusplus/coc-native';
import { normalizeChatMode, serializeCommitChatMetadata } from '../tasks/task-types';

/**
 * Synthesize a minimal AIProcess from a QueuedTask.
 * Used when a process record hasn't been created yet — either because the
 * task is still queued, or because the queue executor has marked the task
 * `running` but hasn't yet persisted the AIProcess to the store. Mapping the
 * task's actual status (queued/running) avoids a race where SPA polling
 * receives a synthesized `queued` process for a task that is already running
 * and gets stuck in the PendingTaskInfoPanel.
 */
export function queuedTaskToProcess(task: QueuedTask): AIProcess {
    const prompt = task.displayName
        ?? (task.payload as any)?.prompt as string | undefined
        ?? '';
    // QueueStatus is a subset of AIProcessStatus (no 'cancelling'), so a direct
    // assignment satisfies the synthesised AIProcess shape.
    const status: AIProcessStatus = task.status;
    const payload = task.payload as any;
    return {
        id: toQueueProcessId(task.id),
        type: task.type || 'chat',
        status,
        promptPreview: prompt.slice(0, 57) + (prompt.length > 57 ? '...' : ''),
        fullPrompt: prompt,
        startTime: new Date(task.createdAt),
        title: task.displayName,
        workingDirectory: task.folderPath ?? payload?.workingDirectory,
        // Mirror the metadata the real process record will carry (see
        // process-lifecycle-runner) so the SPA can resolve the chat mode
        // before the executor starts — without it, a freshly enqueued
        // autopilot chat renders its composer in the default ask mode.
        metadata: {
            type: task.type || 'chat',
            queueTaskId: task.id,
            mode: normalizeChatMode(payload?.mode),
            workspaceId: payload?.workspaceId,
            ...(payload?.context?.browserMode === true ? { browserMode: true } : {}),
            ...(task.botControl && task.type === 'chat' && payload?.kind === 'chat'
                && task.repoId && payload.workspaceId === task.repoId && !payload.processId
                ? { botControl: task.botControl }
                : {}),
            // Carried here too so the i menu names the commit while the chat is
            // still queued, instead of gaining the row only once it starts.
            commitChat: serializeCommitChatMetadata(task.payload),
            // Same reason as `mode` above: the composer (and the i menu) must
            // show the style the run will actually use, not Default, while the
            // task is still queued.
            ...(isChatStyle(payload?.chatStyle) ? { chatStyle: payload.chatStyle as ChatStyle } : {}),
        },
    };
}

/**
 * Resolve a process by ID with a fallback for mismatched `queue_` prefixes.
 *
 * Forked processes (and other non-queue-created processes) have bare UUID IDs,
 * but the SPA may prefix them with `queue_` (the standard convention for
 * queue-created processes). This helper tries the given ID first, then falls
 * back to the bare ID (prefix stripped) or the prefixed ID, so lookups succeed
 * regardless of whether the caller added or omitted the `queue_` prefix.
 */
export async function resolveProcess(
    store: ProcessStore,
    id: string,
    workspaceId?: string,
    /** Read the chat without its turns, prompt or result (`getProcessInfo`). */
    light = false,
): Promise<AIProcess | undefined> {
    const read = (key: string) => light ? getProcessInfo(store, key, workspaceId) : store.getProcess(key, workspaceId);
    const proc = await read(id);
    if (proc) return !workspaceId || proc.metadata?.workspaceId === workspaceId ? proc : undefined;
    // Fallback: try the bare ID if the given ID has the queue_ prefix
    if (isQueueProcessId(id)) {
        const bareId = toTaskId(id);
        const bare = await read(bareId);
        return !workspaceId || bare?.metadata?.workspaceId === workspaceId ? bare : undefined;
    }
    return undefined;
}

export interface ChatDetailOptions {
    workspaceId?: string;
    exclude?: string[];
    includeChildren?: boolean;
    /** Read a history page (latest `limit` turns) with the process. */
    history?: ProcessHistoryOptions;
    /** A job's bounded progress/result projection instead of the process; needs workspaceId. */
    preview?: boolean;
}

