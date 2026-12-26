/**
 * Dreams wiring for the route composition root: the dream store, the run
 * executor the queue bridge hands dream tasks to, and what coc-server asks
 * here when a dream is due.
 */

import type { CreateTaskInput, ProcessStore } from '@plusplusoneplusplus/forge';
import type { RegisterRoutesOptions } from './index';
import { serializeTask } from './queue-shared';
import { readRepoPreferences } from '../preferences-handler';
import { syncDreamRunToTaskGroup } from '../task-groups/feature-sync';
import type { TaskGroupService } from '../task-groups/task-group-service';
import { type ChatProvider } from '../tasks/task-types';
import { DEFAULT_DREAM_ANALYSIS_TIMEOUT_MS, DreamStore, TaskDefs, type DreamRunRecord } from '@plusplusoneplusplus/coc-native';
import type { FrontRegistration } from '../front-events';
import { dreamsFrontRegistration } from '../dreams/front-registration';
import { DreamRunExecutor, type DreamRunRequestOptions } from '../dreams/dream-runner';
import { resolveDreamSystemPrompt } from '../dreams/dream-prompt-resolver';
import { DreamInternalProcessExecutor } from '../executors/dream-internal-process-executor';

export interface DreamAreaDeps {
    /** Live config readers; dream settings follow the runtime config when present. */
    config: Pick<RegisterRoutesOptions, 'runtimeConfigService' | 'resolvedConfig'>;
    store: ProcessStore;
    bridge: RegisterRoutesOptions['bridge'];
    dataDir: string;
    aiService: RegisterRoutesOptions['resolvedAiService'];
    /** Concrete provider for the internal analysis steps. */
    defaultProvider: ChatProvider;
    resolveAiServiceForProvider?: RegisterRoutesOptions['resolveAiServiceForProvider'];
    taskGroupService: TaskGroupService;
    prepareEnqueueTask: (input: CreateTaskInput) => Promise<void>;
    queueStored: RegisterRoutesOptions['queueStored'];
}

export function registerDreamArea({ config, store, bridge, dataDir, aiService, defaultProvider, resolveAiServiceForProvider, taskGroupService, prepareEnqueueTask, queueStored }: DreamAreaDeps): FrontRegistration {
    const onRunChanged = (run: DreamRunRecord) => syncDreamRunToTaskGroup(taskGroupService, run);
    const dreamStore = new DreamStore({
        db: store.getDatabase(),
        onRunChanged,
    });

    const getDreamsEnabled = config.runtimeConfigService
        ? () => config.runtimeConfigService!.config.dreams?.enabled ?? false
        : () => config.resolvedConfig?.dreams?.enabled ?? false;
    const getWorkspaceDreamsEnabled = (workspaceId: string) => readRepoPreferences(dataDir, workspaceId).dreams?.enabled === true;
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
        getWorkspaceDreamsEnabled,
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
        if (!getWorkspaceDreamsEnabled(workspaceId)) {
            throw new Error(`Dreaming is not enabled for workspace '${workspaceId}'`);
        }
        const input = buildDreamRunTask(workspaceId, trigger, options);
        await prepareEnqueueTask(input);
        const taskId = await bridge.enqueue(input);
        const task = bridge.findManagerForTask(taskId)?.getTask(taskId);
        return task ? serializeTask(task) : { id: taskId };
    };
    const getWorkspaceIds = async () => (await store.getWorkspaces()).map(workspace => workspace.id);
    return dreamsFrontRegistration({
        enabled: getDreamsEnabled,
        settings: () => (config.runtimeConfigService?.config ?? config.resolvedConfig)?.dreams,
        repos: async () => (await getWorkspaceIds()).filter(getWorkspaceDreamsEnabled),
        enqueueRun: (workspaceId, trigger) => enqueueDreamRun(workspaceId, trigger, {}),
        onRunChanged,
        queueStored,
    });
}
