/**
 * The queue task body for a task-generation chat (the Generate Task dialog),
 * sent as ChatService.CreateChat `task`. A chat whose payload carries
 * `context.taskGeneration` runs on the server's task-generation executor,
 * which writes a plan file under the repo's tasks root. Browser-safe.
 */

export interface TaskGenerationParams {
    prompt: string;
    /** Folder under the tasks root; empty = the root, "__auto__" = the model picks. */
    targetFolder?: string;
    name?: string;
    model?: string;
    provider?: string;
    reasoningEffort?: string;
    effortTier?: string;
    autoProviderRouting?: boolean;
    /** "from-feature" plans from the target folder's feature files. */
    mode?: string;
    /** "deep" for a deeper plan. */
    depth?: string;
    priority?: 'high' | 'normal' | 'low';
    /** Image data URLs; at most 10 are sent. */
    images?: string[];
}

/** The server's DEFAULT_AI_TIMEOUT_MS (8 hours), as the old queue/generate route set it. */
export const TASK_GENERATION_TIMEOUT_MS = 8 * 60 * 60 * 1000;

const trimmed = (value: string | undefined) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

export function taskGenerationTask(workspaceId: string, params: TaskGenerationParams): Record<string, unknown> {
    const prompt = typeof params.prompt === 'string' ? params.prompt.trim() : '';
    if (!prompt) {throw new Error('prompt is required');}
    const images = (params.images ?? []).filter(i => typeof i === 'string').slice(0, 10);
    const model = trimmed(params.model);
    const provider = trimmed(params.provider);
    const reasoningEffort = trimmed(params.reasoningEffort);
    const effortTier = trimmed(params.effortTier);
    const taskGeneration = {
        ...(params.targetFolder !== undefined ? { targetFolder: params.targetFolder } : {}),
        ...(params.name !== undefined ? { name: params.name } : {}),
        ...(params.depth !== undefined ? { depth: params.depth } : {}),
        ...(params.mode !== undefined ? { mode: params.mode } : {}),
        ...(images.length > 0 ? { images } : {}),
    };
    return {
        type: 'chat',
        priority: params.priority ?? 'normal',
        repoId: workspaceId,
        payload: {
            kind: 'chat',
            mode: 'ask',
            prompt,
            workspaceId,
            ...(model ? { model } : {}),
            ...(provider ? { provider } : {}),
            ...(reasoningEffort ? { reasoningEffort } : {}),
            // The executors read images at the top level of the payload.
            ...(images.length > 0 ? { images } : {}),
            context: {
                ...(params.autoProviderRouting === true ? { autoProviderRouting: { requested: true } } : {}),
                taskGeneration,
            },
        },
        config: {
            ...(model ? { model } : {}),
            timeoutMs: TASK_GENERATION_TIMEOUT_MS,
            ...(reasoningEffort ? { reasoningEffort } : {}),
            ...(effortTier ? { effortTier } : {}),
        },
        displayName: params.name || prompt.slice(0, 60),
    };
}
