import { readBotControl } from './botControl';

/** A server-confirmed queued follow-up waiting for execution. */
export interface QueuedMessage {
    id: string;           // server-assigned UUID — used as React key and identifier
    content: string;
    status: 'queued' | 'steering';
    /** Base64 image data-URLs attached when the follow-up was queued (rendered as thumbnails). */
    images?: string[];
}

/**
 * Whether a chat is its project's orchestrator. It always runs in one fixed
 * read-only mode, so its header and composer hide the mode, status, and
 * provider controls.
 */
export function isProjectOrchestratorChat(task: any, metadataProcess: any): boolean {
    return metadataProcess?.metadata?.orchestrator === true || task?.payload?.context?.orchestrator === true;
}

export function buildMetadataProcess(task: any, processDetails: any, processId: string | null): any {
    if (!task) return null;
    const provider = task.provider ?? task.payload?.provider;
    const model = task.model ?? task.config?.model ?? task.payload?.model;
    const reasoningEffort = task.reasoningEffort ?? task.config?.reasoningEffort ?? task.payload?.reasoningEffort;
    const timeoutMs = task.timeoutMs ?? task.config?.timeoutMs ?? task.payload?.timeoutMs;
    return {
        ...task,
        ...(processDetails || {}),
        botControl: readBotControl(processDetails ? processDetails.botControl : task.botControl),
        id: processId ?? task.id,
        metadata: {
            queueTaskId: task.id,
            model,
            reasoningEffort,
            mode: (task as any)?.payload?.mode,
            provider,
            // Commit association from the enqueue payload, so the i menu names
            // the commit before the process record exists. Real process
            // metadata below wins once it arrives.
            commitChat: task.payload?.context?.commitChat,
            dream: task.payload?.kind === 'dream-run'
                ? {
                    workspaceId: task.payload?.workspaceId,
                    trigger: task.payload?.trigger,
                    timeoutMs,
                }
                : undefined,
            ...task.metadata,
            ...(processDetails?.metadata || {}),
        },
    };
}
