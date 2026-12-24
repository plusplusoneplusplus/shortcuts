/**
 * CoC's side of a dream run. coc-native picks the chats, builds the analyzer
 * and critic prompts, judges their answers and saves the cards and the run
 * (`DreamStore.run`); the settings, the process store and the AI steps are
 * supplied here.
 */

import type { ProcessStore, QueuedTask } from '@plusplusoneplusplus/forge';
import {
    checkDreamIdleReadiness,
    type DreamIdleCheckResult,
    type DreamRunJob,
    type DreamRunResult,
    type DreamRunTrigger,
    type DreamStepPurpose,
    type DreamStore,
} from '@plusplusoneplusplus/coc-native';
import type { DreamInternalStepRunner } from './dream-internal-process';

/** Has coc-server run the dream (`ServerTurns.dream`). */
export type DreamHandOver = (job: DreamRunJob) => Promise<DreamRunResult>;

export interface DreamRunExecutorOptions {
    store: DreamStore;
    processStore: ProcessStore;
    runInternalStep: DreamInternalStepRunner;
    /** The system prompt of a step, from the bundled `dream` skill. */
    resolveSystemPrompt: (section: DreamStepPurpose) => string;
    getDreamsEnabled: () => boolean | Promise<boolean>;
    getWorkspaceDreamsEnabled: (workspaceId: string) => boolean | Promise<boolean>;
    listWorkspaceTasks: (workspaceId: string) => readonly QueuedTask[] | Promise<readonly QueuedTask[]>;
    now?: () => Date;
}

export interface DreamRunRequestOptions extends Omit<DreamRunJob, 'workspaceId' | 'trigger'> {
    minIdleMs?: number;
    signal?: AbortSignal;
}

function normalizeWorkspaceId(workspaceId: string): string {
    const trimmed = workspaceId.trim();
    if (!trimmed) {
        throw new Error('workspaceId is required');
    }
    return trimmed;
}

export class DreamRunExecutor {
    constructor(private readonly options: DreamRunExecutorOptions) {}

    /** `handOver` when coc-server runs this one; it stops the dream itself. */
    async runQueued(workspaceId: string, trigger: DreamRunTrigger, options: DreamRunRequestOptions = {}, handOver?: DreamHandOver): Promise<DreamRunResult> {
        const { store, processStore, runInternalStep, resolveSystemPrompt } = this.options;
        const normalizedWorkspaceId = normalizeWorkspaceId(workspaceId);
        await this.assertEnabled(normalizedWorkspaceId);
        const { signal, ...job } = options;
        const run = { ...job, workspaceId: normalizedWorkspaceId, trigger };
        if (handOver) {return handOver(run);}
        return store.run(run, {
            listChats: async query => (await processStore.getProcessSummaries!(query)).entries,
            readTurns: processId => processStore.getConversationTurns!(processId),
            runStep: (request, onProcessStarted) => runInternalStep({
                ...request,
                systemPrompt: resolveSystemPrompt(request.purpose),
                ...(signal ? { signal } : {}),
                onProcessStarted,
            }),
        });
    }

    async checkIdleReadiness(workspaceId: string, { minIdleMs }: Pick<DreamRunRequestOptions, 'minIdleMs'> = {}): Promise<DreamIdleCheckResult> {
        const { processStore, listWorkspaceTasks, now } = this.options;
        const normalizedWorkspaceId = normalizeWorkspaceId(workspaceId);
        const nowMs = (now?.() ?? new Date()).getTime();
        const tasks = await listWorkspaceTasks(normalizedWorkspaceId);
        const running = await processStore.getProcessSummaries!({ workspaceId: normalizedWorkspaceId, status: 'running', type: 'chat', limit: 100 });
        const runningChats = await Promise.all(running.entries.map(async ({ id }) => ({
            processId: id,
            turns: (await processStore.getConversationTurns!(id)).map(turn => ({ role: turn.role, streaming: !!turn.streaming })),
        })));
        const { entries: [latest] } = await processStore.getProcessSummaries!({ workspaceId: normalizedWorkspaceId, limit: 1 });
        if (!latest) {
            throw new Error(`Workspace '${normalizedWorkspaceId}' has no chats to dream about`);
        }
        return checkDreamIdleReadiness({
            workspaceId: normalizedWorkspaceId,
            ...(minIdleMs !== undefined ? { minIdleMs } : {}),
            nowMs,
            tasks: tasks.map(task => ({ status: task.status, repoId: task.repoId, payloadWorkspaceId: task.payload?.workspaceId })),
            runningChats,
            latestActivityAt: latest.activityAt ?? latest.lastEventAt ?? latest.endTime ?? latest.startTime,
        });
    }

    private async assertEnabled(workspaceId: string): Promise<void> {
        if (!await this.options.getDreamsEnabled()) {
            throw new Error('Dreaming is disabled by global config');
        }
        if (!await this.options.getWorkspaceDreamsEnabled(workspaceId)) {
            throw new Error(`Dreaming is not enabled for workspace '${workspaceId}'`);
        }
    }
}
