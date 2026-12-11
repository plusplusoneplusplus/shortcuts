/**
 * Dreams wiring for the route composition root: the dream store, the run
 * executor the queue bridge hands dream tasks to, the idle scheduler, and the
 * dream routes. Extracted from `routes/index.ts` with no behavior change.
 */

import type { CreateTaskInput, ProcessStore, TaskQueueManager } from '@plusplusoneplusplus/forge';
import type { Route } from '../types';
import type { RegisterRoutesOptions } from './index';
import { serializeTask } from './queue-shared';
import { readRepoPreferences } from '../preferences-handler';
import { syncDreamRunToTaskGroup } from '../task-groups/feature-sync';
import type { TaskGroupService } from '../task-groups/task-group-service';
import { TERMINAL_WORK_ITEM_STATUSES, WORK_ITEM_STATUSES, type WorkItemStore } from '../work-items/types';
import { type ChatProvider } from '../tasks/task-types';
import { TaskDefs } from '@plusplusoneplusplus/coc-client';
import { registerDreamRoutes } from '../dreams/dream-routes';
import { DreamStore } from '../dreams/dream-store';
import { DreamRunExecutor, type DreamRunRequestOptions } from '../dreams/dream-runner';
import { DreamIdleScheduler } from '../dreams/dream-idle-scheduler';
import { DEFAULT_DREAM_ANALYSIS_TIMEOUT_MS } from '../dreams/dream-analyzer';
import { resolveDreamSystemPrompt } from '../dreams/dream-prompt-resolver';
import { DreamInternalProcessExecutor } from '../executors/dream-internal-process-executor';

export interface DreamAreaDeps {
    routes: Route[];
    /** Live config readers; dream settings follow the runtime config when present. */
    config: Pick<RegisterRoutesOptions, 'runtimeConfigService' | 'resolvedConfig'>;
    store: ProcessStore;
    bridge: RegisterRoutesOptions['bridge'];
    queueFacade: TaskQueueManager;
    dataDir: string;
    workItemStore: WorkItemStore;
    aiService: RegisterRoutesOptions['resolvedAiService'];
    /** Concrete provider for the internal analysis steps. */
    defaultProvider: ChatProvider;
    resolveAiServiceForProvider?: RegisterRoutesOptions['resolveAiServiceForProvider'];
    taskGroupService: TaskGroupService;
    prepareEnqueueTask: (input: CreateTaskInput) => Promise<void>;
    backgroundScheduler: RegisterRoutesOptions['backgroundScheduler'];
}

export function registerDreamArea({ routes, config, store, bridge, queueFacade, dataDir, workItemStore, aiService, defaultProvider, resolveAiServiceForProvider, taskGroupService, prepareEnqueueTask, backgroundScheduler }: DreamAreaDeps): { dreamIdleScheduler: DreamIdleScheduler } {
    const dreamStore = new DreamStore({
        dataDir,
        db: store.getDatabase(),
        onRunChanged: run => syncDreamRunToTaskGroup(taskGroupService, run),
    });

    const getDreamsEnabled = config.runtimeConfigService
        ? () => config.runtimeConfigService!.config.dreams?.enabled ?? false
        : () => config.resolvedConfig?.dreams?.enabled ?? false;
    const activeWorkItemStatuses = WORK_ITEM_STATUSES.filter(status => !TERMINAL_WORK_ITEM_STATUSES.has(status));
    const dreamInternalProcessExecutor = new DreamInternalProcessExecutor({
        store,
        aiService,
        dataDir,
        provider: defaultProvider,
        ...(resolveAiServiceForProvider ? { resolveAiServiceForProvider } : {}),
    });
    const dreamRunExecutor = new DreamRunExecutor({
        store: dreamStore,
        processStore: store,
        runInternalStep: request => dreamInternalProcessExecutor.runStep(request),
        resolveSystemPrompt: section => resolveDreamSystemPrompt(section, { dataDir }),
        getDreamsEnabled,
        getWorkspaceDreamsEnabled: (workspaceId) => readRepoPreferences(dataDir, workspaceId).dreams?.enabled === true,
        listWorkspaceTasks: () => queueFacade.getAll(),
        getRelatedRecords: async (workspaceId) => {
            const result = await workItemStore.listWorkItems({
                repoId: workspaceId,
                status: activeWorkItemStatuses,
            });
            return result.items
                .filter(item => !item.archivedAt)
                .map(item => ({
                    kind: 'work-item' as const,
                    id: item.id,
                    status: item.status,
                    title: item.title,
                    summary: item.description?.trim() || item.title,
                    recommendation: item.title,
                }));
        },
    });
    bridge.setDreamRunExecutor(dreamRunExecutor);
    const getDefaultDreamRunOptions = (): DreamRunRequestOptions => {
        const dreams = (config.runtimeConfigService?.config ?? config.resolvedConfig)?.dreams;
        return {
            provider: dreams?.provider,
            model: dreams?.model,
            minIdleMs: dreams?.minIdleMs,
            confidenceThreshold: dreams?.confidenceThreshold,
            maxCandidates: dreams?.maxCandidates,
            conversationLimit: dreams?.conversationLimit,
            timeoutMs: dreams?.timeoutMs ?? DEFAULT_DREAM_ANALYSIS_TIMEOUT_MS,
        };
    };
    const buildDreamRunTask = (
        workspaceId: string,
        trigger: 'manual' | 'idle',
        options: DreamRunRequestOptions,
    ): CreateTaskInput => {
        const mergedOptions: DreamRunRequestOptions = {
            ...getDefaultDreamRunOptions(),
            ...options,
        };
        const payload: Record<string, unknown> = {
            kind: TaskDefs.dreamRun.kind,
            workspaceId,
            trigger,
            ...(mergedOptions.provider ? { provider: mergedOptions.provider } : {}),
            ...(mergedOptions.model ? { model: mergedOptions.model } : {}),
            ...(mergedOptions.reasoningEffort ? { reasoningEffort: mergedOptions.reasoningEffort } : {}),
            ...(mergedOptions.confidenceThreshold !== undefined ? { confidenceThreshold: mergedOptions.confidenceThreshold } : {}),
            ...(mergedOptions.maxCandidates !== undefined ? { maxCandidates: mergedOptions.maxCandidates } : {}),
            ...(mergedOptions.conversationLimit !== undefined ? { conversationLimit: mergedOptions.conversationLimit } : {}),
            ...(mergedOptions.minIdleMs !== undefined ? { minIdleMs: mergedOptions.minIdleMs } : {}),
            ...(mergedOptions.timeoutMs !== undefined ? { timeoutMs: mergedOptions.timeoutMs } : {}),
        };
        return {
            type: TaskDefs.dreamRun.kind,
            priority: trigger === 'idle' ? 'low' : 'normal',
            repoId: workspaceId,
            payload,
            config: {
                ...(mergedOptions.model ? { model: mergedOptions.model } : {}),
                ...(mergedOptions.reasoningEffort ? { reasoningEffort: mergedOptions.reasoningEffort } : {}),
                ...(mergedOptions.timeoutMs !== undefined ? { timeoutMs: mergedOptions.timeoutMs } : {}),
            },
            displayName: `Dream Run: ${trigger === 'idle' ? 'Idle' : 'Manual'}`,
        };
    };
    const enqueueDreamRun = async (
        workspaceId: string,
        trigger: 'manual' | 'idle',
        options: DreamRunRequestOptions,
    ): Promise<Record<string, unknown>> => {
        if (readRepoPreferences(dataDir, workspaceId).dreams?.enabled !== true) {
            throw new Error(`Dreaming is not enabled for workspace '${workspaceId}'`);
        }
        const input = buildDreamRunTask(workspaceId, trigger, options);
        await prepareEnqueueTask(input);
        const taskId = await bridge.enqueue(input);
        const task = bridge.findManagerForTask(taskId)?.getTask(taskId);
        return task ? serializeTask(task) : { id: taskId };
    };
    const dreamIdleScheduler = new DreamIdleScheduler({
        getWorkspaceIds: async () => (await store.getWorkspaces()).map(workspace => workspace.id),
        getDreamsEnabled,
        getWorkspaceDreamsEnabled: (workspaceId) => readRepoPreferences(dataDir, workspaceId).dreams?.enabled === true,
        checkIdleReadiness: (workspaceId, options) => dreamRunExecutor.checkIdleReadiness(workspaceId, options),
        enqueueIdleRun: (workspaceId, options) => enqueueDreamRun(workspaceId, 'idle', options),
        getRunOptions: getDefaultDreamRunOptions,
        intervalMs: (config.runtimeConfigService?.config ?? config.resolvedConfig)?.dreams?.idleCheckIntervalMs,
        scheduler: backgroundScheduler,
    });
    registerDreamRoutes({
        routes,
        store: dreamStore,
        enqueueRun: (workspaceId, options) => enqueueDreamRun(workspaceId, 'manual', options),
        getDreamsEnabled,
    });

    return { dreamIdleScheduler };
}
