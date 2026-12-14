/**
 * Work item wiring for the route composition root: the work item route
 * family, the GitHub / Azure Boards pull pollers, and the queue hook that
 * records task results on their work items.
 *
 * Work items are served only by the Connect `WorkItemService`
 * (`rpc/work-item-service.ts`). Their route handlers register into a private
 * table that is never added to the HTTP router; the RPC service calls them in
 * process through `ops`. Registration order still matters there (the AI-draft
 * and hierarchy routes register before the generic `/:workItemId` routes).
 */

import { execGitAsync } from '@plusplusoneplusplus/forge';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import type { CreateTaskInput, ProcessStore } from '@plusplusoneplusplus/forge';
import type { Route } from '../types';
import { createInProcessRoutes, type InProcessRoutes } from '../rpc/in-process-routes';
import { registerWorkItemChatRoutes } from './api-work-item-chat-routes';
import type { ApiRouteContext } from './api-shared';
import type { RegisterRoutesOptions } from './index';
import { registerWorkItemRoutes } from './work-item-routes';
import { registerWorkItemHierarchyRoutes } from './work-item-hierarchy-routes';
import { registerWorkItemSyncRoutes } from './work-item-sync-routes';
import { registerWorkItemPlanRoutes } from './work-item-plan-routes';
import { registerWorkItemExecutionRoutes } from './work-item-execution-routes';
import { registerWorkItemChangesRoutes } from './work-item-changes-routes';
import { registerWorkItemAiRoutes } from './work-item-ai-routes';
import { createWorkItemAiGenerators } from '../work-items/work-item-ai-generator';
import { createAzureBoardsWorkItemSyncProviderAdapter } from '../work-items/work-item-sync-azure-boards-provider';
import { createGitHubWorkItemSyncProviderAdapter } from '../work-items/work-item-sync-github-provider';
import { WorkItemAzureBoardsPullPoller } from '../work-items/work-item-azure-boards-pull-poller';
import { WorkItemGitHubPullPoller } from '../work-items/work-item-github-pull-poller';
import { handleWorkItemTaskComplete, autoVersionPlanFromResolvedComments, saveGoalGrillingSpecFromResponse } from '../work-items/work-item-executor';
import type { EnqueueFunction } from '../work-items/work-item-executor';
import { upsertWorkItemTaskFile, toTaskFileStatus } from '../work-items/work-item-task-file';
import { clearWorkItemResponseCacheForWorkspace } from '../work-items/work-item-response-cache';
import type { WorkItemChangeCommit, WorkItemStore } from '../work-items/types';

/** The work item route handlers, run in process by WorkItemService. */
export type WorkItemOps = InProcessRoutes;

/** Live config readers; work item flags follow the runtime config when present. */
export interface WorkItemConfigSource {
    runtimeConfigService?: RegisterRoutesOptions['runtimeConfigService'];
    resolvedConfig?: RegisterRoutesOptions['resolvedConfig'];
}

export interface WorkItemAreaDeps {
    config: WorkItemConfigSource;
    store: ProcessStore;
    bridge: RegisterRoutesOptions['bridge'];
    dataDir: string;
    workItemStore: WorkItemStore;
    getWsServer: RegisterRoutesOptions['getWsServer'];
    aiService: RegisterRoutesOptions['resolvedAiService'];
    prepareEnqueueTask: (input: CreateTaskInput) => Promise<void>;
    getGitWorktreeExecutionEnabled: () => boolean;
}

export function registerWorkItemArea({ config, store, bridge, dataDir, workItemStore, getWsServer, aiService, prepareEnqueueTask, getGitWorktreeExecutionEnabled }: WorkItemAreaDeps) {
    // Private: never served over HTTP; WorkItemService calls these in process.
    const routes: Route[] = [];
    const enqueueForWorkItems = (async (input: Parameters<EnqueueFunction>[0]) => {
        await prepareEnqueueTask(input as CreateTaskInput);
        return bridge.enqueue(input as CreateTaskInput);
    }) as EnqueueFunction;
    const getWorkItemsHierarchyEnabled = config.runtimeConfigService
        ? () => config.runtimeConfigService!.config.workItems?.hierarchy?.enabled ?? false
        : () => config.resolvedConfig?.workItems?.hierarchy?.enabled ?? false;
    const getWorkItemsSyncEnabled = config.runtimeConfigService
        ? () => config.runtimeConfigService!.config.workItems?.sync?.enabled ?? false
        : () => config.resolvedConfig?.workItems?.sync?.enabled ?? false;
    const workItemGitHubPullPoller = new WorkItemGitHubPullPoller({
        dataDir,
        processStore: store,
        workItemStore,
        getSyncEnabled: getWorkItemsSyncEnabled,
    });
    const workItemAzureBoardsPullPoller = new WorkItemAzureBoardsPullPoller({
        dataDir,
        processStore: store,
        workItemStore,
        getSyncEnabled: getWorkItemsSyncEnabled,
    });
    config.runtimeConfigService?.onChange?.(() => {
        void Promise.all([
            workItemGitHubPullPoller?.refreshWorkspaceTimers(),
            workItemAzureBoardsPullPoller?.refreshWorkspaceTimers(),
        ]).catch(error => {
            const message = error instanceof Error ? error.message : String(error);
            process.stderr.write(`[work-items/provider-poll] Failed to refresh polling after config change: ${message}\n`);
        });
    });
    const getWorkItemsAiAuthoringEnabled = config.runtimeConfigService
        ? () => config.runtimeConfigService!.config.workItems?.aiAuthoring?.enabled ?? false
        : () => config.resolvedConfig?.workItems?.aiAuthoring?.enabled ?? false;
    const getWorkItemsWorkflowEnabled = config.runtimeConfigService
        ? () => config.runtimeConfigService!.config.workItems?.workflow?.enabled ?? false
        : () => config.resolvedConfig?.workItems?.workflow?.enabled ?? false;
    // getGitWorktreeExecutionEnabled comes from the caller; it is shared with
    // the Ralph launch/start routes.
    // AI-draft route must be registered before generic /:workItemId routes to prevent "ai-draft" from matching as an ID
    const workItemAiGenerators = createWorkItemAiGenerators({ aiService });
    registerWorkItemAiRoutes({
        routes,
        workItemStore,
        processStore: store,
        getAiAuthoringEnabled: getWorkItemsAiAuthoringEnabled,
        getWorkflowEnabled: getWorkItemsWorkflowEnabled,
        getHierarchyEnabled: getWorkItemsHierarchyEnabled,
        getWsServer,
        generateNewItemDraft: workItemAiGenerators.generateNewItemDraft,
        generateImproveItemDraft: workItemAiGenerators.generateImproveItemDraft,
    });
    // Hierarchy tree route must be registered before generic /:workItemId to win the match
    registerWorkItemHierarchyRoutes({
        routes,
        workItemStore,
        processStore: store,
        getHierarchyEnabled: getWorkItemsHierarchyEnabled,
    });
    const workItemSyncProviders = [
        createGitHubWorkItemSyncProviderAdapter({ dataDir }),
        createAzureBoardsWorkItemSyncProviderAdapter({ dataDir }),
    ];
    registerWorkItemSyncRoutes({
        routes,
        workItemStore,
        processStore: store,
        dataDir,
        getHierarchyEnabled: getWorkItemsHierarchyEnabled,
        getSyncEnabled: getWorkItemsSyncEnabled,
        providers: workItemSyncProviders,
        onGitHubBackedEpicTreeChanged: (workspaceId) => workItemGitHubPullPoller?.configureWorkspace(workspaceId),
        onAzureBoardsBackedEpicTreeChanged: (workspaceId) => workItemAzureBoardsPullPoller?.configureWorkspace(workspaceId),
    });
    registerWorkItemRoutes({
        routes,
        workItemStore,
        processStore: store,
        enqueue: enqueueForWorkItems,
        getWsServer,
        getHierarchyEnabled: getWorkItemsHierarchyEnabled,
        getSyncEnabled: getWorkItemsSyncEnabled,
        dataDir,
    });
    registerWorkItemPlanRoutes({ routes, workItemStore, processStore: store, getWsServer, getWorkflowEnabled: getWorkItemsWorkflowEnabled });
    registerWorkItemExecutionRoutes({ routes, workItemStore, processStore: store, enqueue: enqueueForWorkItems, getWsServer, dataDir, getWorkflowEnabled: getWorkItemsWorkflowEnabled, getGitWorktreeExecutionEnabled });
    registerWorkItemChangesRoutes({ routes, workItemStore, processStore: store, getWsServer });
    registerWorkItemChatRoutes({ routes, store, db: store.getDatabase() } as ApiRouteContext);

    return {
        ops: createInProcessRoutes(routes) as WorkItemOps,
        gitHubPullPoller: workItemGitHubPullPoller,
        azureBoardsPullPoller: workItemAzureBoardsPullPoller,
        getHierarchyEnabled: getWorkItemsHierarchyEnabled,
        getSyncEnabled: getWorkItemsSyncEnabled,
        getWorkflowEnabled: getWorkItemsWorkflowEnabled,
        syncProviders: workItemSyncProviders,
    };
}

export interface WorkItemTaskCompletionDeps {
    bridge: RegisterRoutesOptions['bridge'];
    store: ProcessStore;
    workItemStore: WorkItemStore;
    dataDir: string;
    getWsServer: RegisterRoutesOptions['getWsServer'];
    getWorkflowEnabled: () => boolean;
}

/**
 * On a finished queue task: save a Goal grilling spec, then for work item
 * tasks record the result, auto-version resolved plans, attach the change's
 * commits, update the placeholder task file and broadcast the item.
 */
export function wireWorkItemTaskCompletion({ bridge, store, workItemStore, dataDir, getWsServer, getWorkflowEnabled }: WorkItemTaskCompletionDeps): void {
    bridge.on('queueChange', (event: { type: string; task?: any }) => {
        if (event.type !== 'updated' || !event.task) return;
        const task = event.task;
        const taskStatus: string = task.status;

        if (taskStatus === 'completed' && getWorkflowEnabled()) {
            const goalGrilling = task.payload?.context?.workItemGoalGrilling;
            if (goalGrilling?.workspaceId && goalGrilling?.workItemId) {
                void (async () => {
                    try {
                        const process = task.processId
                            ? await store.getProcess(task.processId, goalGrilling.workspaceId).catch(() => undefined)
                            : undefined;
                        const updatedGoal = await saveGoalGrillingSpecFromResponse({
                            workspaceId: goalGrilling.workspaceId,
                            workItemId: goalGrilling.workItemId,
                            responseText: getLatestAssistantResponse(process),
                            processId: task.processId,
                            store: workItemStore,
                        });
                        if (!updatedGoal) return;
                        clearWorkItemResponseCacheForWorkspace(updatedGoal.repoId);
                        getWsServer?.()?.broadcastProcessEvent({
                            type: 'work-item-updated',
                            workspaceId: updatedGoal.repoId,
                            item: updatedGoal,
                        });
                    } catch (error) {
                        getLogger().warn(
                            LogCategory.AI,
                            `[WorkItems] Failed to persist Goal grilling spec for ${goalGrilling.workItemId}: ${error instanceof Error ? error.message : String(error)}`,
                        );
                    }
                })();
            }
        }

        const workItemId = task.payload?.workItemId as string | undefined;
        if (!workItemId) return;
        if (taskStatus !== 'completed' && taskStatus !== 'failed' && taskStatus !== 'cancelled') return;
        const workItemStorageRepoId = typeof task.payload?.workItemStorageRepoId === 'string'
            ? task.payload.workItemStorageRepoId
            : typeof task.payload?.context?.workItemExecution?.originId === 'string'
                ? task.payload.context.workItemExecution.originId
                : undefined;
        const executionWorkspaceId = typeof task.payload?.workspaceId === 'string'
            ? task.payload.workspaceId
            : undefined;

        handleWorkItemTaskComplete(
            workItemId,
            task.id,
            {
                status: taskStatus as 'completed' | 'failed' | 'cancelled',
                error: task.error,
                processId: task.processId,
            },
            workItemStore,
            workItemStorageRepoId,
        ).then(async () => {
            try {
                let updatedItem = await workItemStore.getWorkItem(workItemId, workItemStorageRepoId).catch(() => undefined);
                if (!updatedItem) return;
                const broadcastRepoId = workItemStorageRepoId ?? updatedItem.repoId;

                // Auto-create plan version from resolved plan comments
                if (taskStatus === 'completed') {
                    const matchedExec = updatedItem.executionHistory?.find(e => e.taskId === task.id);
                    if (matchedExec?.sessionCategory === 'resolve-plan-comments' && task.processId) {
                        try {
                            const process = await store.getProcess(task.processId, executionWorkspaceId).catch(() => undefined);
                            const afterPlan = await autoVersionPlanFromResolvedComments(
                                workItemId,
                                process?.result,
                                workItemStore,
                                workItemStorageRepoId,
                            );
                            if (afterPlan) updatedItem = afterPlan;
                        } catch { /* non-fatal: plan auto-versioning is best-effort */ }
                    }
                }

                // Collect git commits for the just-closed change
                let commitsAttached = false;
                const changes = updatedItem.changes ?? [];
                const justClosed = changes.find(
                    c => c.taskId === task.id && c.status === 'closed' && c.headBefore,
                );
                if (justClosed?.headBefore) {
                    const workspaces = await store.getWorkspaces().catch(() => []);
                    const workspace = workspaces.find(w => w.id === (executionWorkspaceId ?? updatedItem.repoId));
                    if (workspace?.rootPath) {
                        const commits = await collectWorkItemCommits(workspace.rootPath, justClosed.headBefore);
                        if (commits.length > 0) {
                            await workItemStore.updateChange(workItemId, justClosed.id, { commits }, workItemStorageRepoId).catch(() => {});
                            commitsAttached = true;
                        }
                    }
                }

                // Update the placeholder task file to reflect the final execution status.
                try {
                    const fileStatus = toTaskFileStatus(taskStatus as 'completed' | 'failed' | 'cancelled');
                    const taskFileWorkspaceId = executionWorkspaceId ?? updatedItem.repoId;
                    await upsertWorkItemTaskFile(dataDir, taskFileWorkspaceId, workItemId, updatedItem.title, fileStatus);
                    getWsServer?.()?.broadcastProcessEvent({
                        type: 'tasks-changed',
                        workspaceId: taskFileWorkspaceId,
                        timestamp: Date.now(),
                    });
                } catch { /* non-fatal — placeholder file update is best-effort */ }

                // Re-fetch after commit attachment so the broadcast includes commits
                const itemToSend = commitsAttached
                    ? (await workItemStore.getWorkItem(workItemId, workItemStorageRepoId).catch(() => updatedItem)) ?? updatedItem
                    : updatedItem;

                clearWorkItemResponseCacheForWorkspace(broadcastRepoId);
                getWsServer?.()?.broadcastProcessEvent({
                    type: 'work-item-updated',
                    workspaceId: broadcastRepoId,
                    item: itemToSend,
                });
            } catch {
                // Non-fatal
            }
        }).catch(() => {
            // Non-fatal: don't crash the server on work item update failure
        });
    });
}

/** Collect git commits made between headBefore and current HEAD. Non-fatal — returns [] on error. */
async function collectWorkItemCommits(
    repoRoot: string,
    headBefore: string,
): Promise<WorkItemChangeCommit[]> {
    try {
        const output = await execGitAsync(
            ['log', `${headBefore}..HEAD`, '--pretty=format:%H\x1f%s\x1f%an\x1f%aI'],
            repoRoot,
        );
        if (!output.trim()) return [];
        return output.split('\n').filter(Boolean).map(line => {
            const [sha, message, author, date] = line.split('\x1f');
            return { sha, message, author, date };
        });
    } catch {
        return [];
    }
}

function getLatestAssistantResponse(process: Awaited<ReturnType<ProcessStore['getProcess']>> | undefined): string | undefined {
    const assistantTurn = [...(process?.conversationTurns ?? [])]
        .reverse()
        .find(turn => turn.role === 'assistant' && typeof turn.content === 'string' && turn.content.trim());
    if (assistantTurn) return assistantTurn.content;

    const result = process?.result;
    if (typeof result !== 'string' || !result.trim()) return undefined;
    try {
        const parsed = JSON.parse(result) as unknown;
        if (parsed && typeof parsed === 'object') {
            const response = (parsed as Record<string, unknown>).response;
            if (typeof response === 'string' && response.trim()) return response;
        }
    } catch {
        return result;
    }
    return undefined;
}
