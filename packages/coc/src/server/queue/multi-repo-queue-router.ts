/**
 * Multi-repo queue router.
 *
 * Routes queue operations across repository-scoped queues. The router owns the
 * mapping between workspace/repo identifiers and the per-repo TaskQueueManager
 * + QueueExecutor pair. It does not itself execute tasks; execution is
 * delegated to each repo's QueueExecutor.
 */

import { OwnerScriptUnavailableError } from '../executors/owner-script-runner';
import { randomUUID } from 'crypto';
import { pendingMessageTask } from '../processes/queued-pending-message';
import { readActiveProviderSession } from '../processes/active-provider-session';
import { EventEmitter } from 'events';
import { processOperationAdmission } from '../processes/process-operation-admission';
import { autoCompactCancelledMetadata } from '../processes/auto-compact';
import * as path from 'path';
import { NativeRepoIdPaths } from '@plusplusoneplusplus/coc-native';
import {
    RepoQueueRegistry,
    QueueExecutor,
    TaskQueueManager,
    toQueueProcessId,
    isQueueProcessId,
    toTaskId,
    getProcessInfo,
} from '@plusplusoneplusplus/forge';
import {
    sdkServiceRegistry,
    SDK_PROVIDER_COPILOT,
} from '../../agents';
import type { ProcessStore, QueueChangeEvent, CreateTaskInput, QueuedTask, QueueStats, TurnSource } from '@plusplusoneplusplus/forge';
import type { Attachment } from '../../agents';
import { applyFollowUpToTask } from '../shared/queue-utils';
import {
    QueueExecutorBridgeOptions,
    QueueExecutorBridge,
    createQueueExecutorBridge,
    type ResolveDefaultProviderForExecution,
    type GetEffortTiersForProvider,
    type RalphSessionCompleteEvent,
} from './queue-executor-bridge';
import { takeUpMessages } from './take-up-messages';
import type { QueueLink } from './queue-link';
import { normalizeChatMode } from '../tasks/task-types';
import type { ExecutorRuntimeCapabilities } from '../executors/executor-runtime-contracts';
import { sandboxExecutionPaths } from '../sandboxes/sandbox-execution-path';
import type { AskUserAnswerInput, AskUserAnswerValue } from '../llm-tools/ask-user-tool';
import type { DreamRunExecutor } from '../dreams/dream-runner';
import type { OpenTurnTools, TurnToolsRequest } from '../executors/chat-base-executor';
import type { FollowUpTurnOptions } from '../executors/follow-up-executor';
import {
    createImplementPlanPrMergeStatusFetcher,
    ImplementPlanPrMergeWatcher,
    type FetchImplementPlanPrMergeStatus,
} from './implement-plan-pr-merge-watcher';

// ============================================================================
// Types
// ============================================================================

interface RepoBridge {
    executor: QueueExecutor;
    bridge: QueueExecutorBridge;
}

export interface MultiRepoQueueRouterOptions extends QueueExecutorBridgeOptions {
    prMergeStatusFetcher?: FetchImplementPlanPrMergeStatus;
    prMergePollIntervalMs?: number;
    /** Set when coc-server decides what the queues start. */
    queueLink?: QueueLink;
}

// ============================================================================
// MultiRepoQueueRouter
// ============================================================================

export class MultiRepoQueueRouter extends EventEmitter {
    /** Exposed for StaleTaskDetector and SqliteQueuePersistence to access per-repo managers. */
    readonly registry: RepoQueueRegistry;
    private readonly store: ProcessStore;
    private defaultOptions: QueueExecutorBridgeOptions;

    /** normalized rootPath → { executor, bridge } */
    private readonly bridges: Map<string, RepoBridge> = new Map();

    /** repoId (workspace ID) ↔ normalized rootPath. */
    private readonly repoPaths = new NativeRepoIdPaths();
    private readonly queueLink?: QueueLink;
    private readonly prMergeWatcher?: ImplementPlanPrMergeWatcher;
    /** Hears of a repo's queue when its first bridge is made. */
    onQueueCreated?: (manager: TaskQueueManager) => void;
    private workspacePreparer?: ExecutorRuntimeCapabilities['prepareChatWorkspace'];

    constructor(
        registry: RepoQueueRegistry,
        store: ProcessStore,
        defaultOptions: MultiRepoQueueRouterOptions = {},
    ) {
        super();
        this.registry = registry;
        this.store = store;
        this.queueLink = defaultOptions.queueLink;
        this.workspacePreparer = defaultOptions.runtime?.prepareChatWorkspace;
        this.defaultOptions = {
            ...defaultOptions,
            runtime: {
                ...defaultOptions.runtime,
                prepareChatWorkspace: workspaceId => this.prepareChatWorkspace(workspaceId),
            },
        };
        // With a queue link, coc-server watches the pull requests (rust/server/src/plan_pr_watches.rs).
        const fetchStatus = this.queueLink ? undefined : defaultOptions.prMergeStatusFetcher
            ?? (defaultOptions.dataDir
                ? createImplementPlanPrMergeStatusFetcher(defaultOptions.dataDir, store)
                : undefined);
        if (fetchStatus) {
            this.prMergeWatcher = new ImplementPlanPrMergeWatcher(
                fetchStatus,
                defaultOptions.prMergePollIntervalMs,
                store,
            );
        }

        // With a queue link, coc-server ends the tasks and the front queue takes up the messages.
        if (!this.queueLink) {
            for (const event of ['taskCompleted', 'taskFailed']) {
                this.registry.on(event, (_repoPath: string, task: QueuedTask) =>
                    takeUpMessages(task, this.store, (workspaceId, chat) => this.recoverPendingMessages(workspaceId, chat)));
            }
        }

        // Forward queueChange events from the registry, augmenting with repoId
        this.registry.on('queueChange', (repoPath: string, event: QueueChangeEvent) => {
            const repoId = this.getRepoIdForPath(repoPath);
            this.emit('queueChange', { repoPath, repoId, ...event });
            const task = event.task;
            if (task?.status === 'cancelled' && task.processId) {
                void processOperationAdmission.runExclusive(task.processId, async () => {
                    const deferred = task.payload.deferredMessage as { id: string } | undefined;
                    if (deferred) await this.store.removePendingMessage(task.processId!, deferred.id);
                    const proc = await getProcessInfo(this.store, task.processId!);
                    if (task.payload.kind === 'compact' && proc?.metadata?.compaction?.taskId === task.id
                        && proc.metadata.compaction.state === 'queued') {
                        await this.store.updateProcess(proc.id, { metadata: { ...autoCompactCancelledMetadata(proc.metadata, task.id), compaction: {
                            ...proc.metadata.compaction, state: 'cancelled', completedAt: new Date().toISOString(),
                        } } }, proc.metadata);
                    } else if (task.payload.kind === 'compact' && proc?.metadata) {
                        const metadata = autoCompactCancelledMetadata(proc.metadata, task.id);
                        if (metadata !== proc.metadata) await this.store.updateProcess(proc.id, { metadata }, proc.metadata);
                    }
                }).catch(error => console.error('[Queue] Could not settle cancelled operation:', error));
            }
            if (event.type === 'repo-gate-updated' || event.type === 'repo-gate-released') {
                this.prMergeWatcher?.sync(repoId, this.registry.getQueueForRepo(repoPath));
            }
        });
    }

    /**
     * Clear the `initialDelayMs` from default options so bridges created
     * after the startup/restore window do not inherit the delay.
     */
    clearInitialDelay(): void {
        this.defaultOptions = { ...this.defaultOptions, initialDelayMs: 0 };
    }

    /**
     * Start every queue created during startup and auto-start queues created later.
     * Existing executors retain their configured startup delay; lazy executors do not.
     */
    activateQueueProcessing(): void {
        this.defaultOptions = {
            ...this.defaultOptions,
            autoStart: true,
            initialDelayMs: 0,
        };
        for (const { executor } of this.bridges.values()) {
            executor.start();
        }
    }

    /** Re-arm submitted implement-plan PR watches after queue persistence restore. */
    restorePrMergeWatchers(): void {
        for (const [repoPath, queueManager] of this.registry.getAllQueues()) {
            this.prMergeWatcher?.sync(this.getRepoIdForPath(repoPath), queueManager);
        }
    }

    setResolveDefaultProvider(resolveDefaultProvider: ResolveDefaultProviderForExecution): void {
        this.defaultOptions = { ...this.defaultOptions, resolveDefaultProvider };
        for (const { bridge } of this.bridges.values()) {
            bridge.setResolveDefaultProvider?.(resolveDefaultProvider);
        }
    }

    setEffortTiersForProvider(getEffortTiersForProvider: GetEffortTiersForProvider): void {
        this.defaultOptions = { ...this.defaultOptions, getEffortTiersForProvider };
        for (const { bridge } of this.bridges.values()) {
            bridge.setEffortTiersForProvider?.(getEffortTiersForProvider);
        }
    }

    setDreamRunExecutor(dreamRunExecutor: DreamRunExecutor): void {
        this.defaultOptions = { ...this.defaultOptions, dreamRunExecutor };
        for (const { bridge } of this.bridges.values()) {
            bridge.setDreamRunExecutor?.(dreamRunExecutor);
        }
    }

    setChatWorkspacePreparer(prepare: NonNullable<ExecutorRuntimeCapabilities['prepareChatWorkspace']>): void {
        this.workspacePreparer = prepare;
    }

    /** Has a sandbox chat's checkout ready; undefined for any other chat. */
    async prepareChatWorkspace(workspaceId: string | undefined) {
        const sandbox = await this.workspacePreparer?.(workspaceId);
        if (sandbox) {this.registerRepoId(sandbox.workspaceId, sandbox.rootPath);}
        return sandbox;
    }

    /**
     * Get an existing bridge or create one for `rootPath`.
     * Calls registry.getQueueForRepo(rootPath) then createQueueExecutorBridge().
     * Wires `queueChange` events from the new per-repo queue through this emitter,
     * augmenting payloads with { repoPath, repoId }.
     */
    getOrCreateBridge(rootPath: string): QueueExecutorBridge {
        const normalized = path.resolve(rootPath);

        const existing = this.bridges.get(normalized);
        if (existing) {
            return existing.bridge;
        }

        const queueManager = this.registry.getQueueForRepo(normalized);
        const { executor, bridge } = createQueueExecutorBridge(
            queueManager,
            this.store,
            {
                ...this.defaultOptions,
                workingDirectory: normalized,
                dispatcher: this.queueLink?.dispatcher(queueManager),
                onRalphSessionComplete: (event) => {
                    this.defaultOptions.onRalphSessionComplete?.(event);
                    this.emit('ralphSessionComplete', event);
                },
            },
        );

        this.queueLink?.runWith(queueManager, executor);
        this.bridges.set(normalized, { executor, bridge });

        // Forward drain events from the per-repo executor through this emitter
        for (const event of ['drain-start', 'drain-progress', 'drain-complete', 'drain-timeout'] as const) {
            executor.on(event, (data: any) => this.emit(event, data));
        }

        // Auto-register repoId → path mapping if known
        const existingRepoId = this.repoPaths.idAt(normalized);
        if (existingRepoId) {
            this.registerRepoId(existingRepoId, normalized);
        }
        this.onQueueCreated?.(queueManager);

        return bridge;
    }

    /**
     * Publish an internal `ralphSessionComplete` event for a session that
     * ended outside a task completion (e.g. the user stopped it while it was
     * awaiting input), so schedule runs waiting on it can finalize.
     */
    publishRalphSessionComplete(event: RalphSessionCompleteEvent): void {
        this.defaultOptions.onRalphSessionComplete?.(event);
        this.emit('ralphSessionComplete', event);
    }

    /**
     * Look up a bridge by its 16-char SHA-256 repoId.
     * Returns undefined if the repoId has not been registered.
     */
    getBridgeByRepoId(repoId: string): QueueExecutorBridge | undefined {
        const rootPath = this.repoPaths.pathFor(repoId);
        if (!rootPath) {
            return undefined;
        }
        return this.bridges.get(rootPath)?.bridge;
    }

    /**
     * Record a repoId → rootPath mapping so getBridgeByRepoId() can work
     * before getOrCreateBridge() is called for that path.
     * Safe to call multiple times with the same pair.
     */
    registerRepoId(repoId: string, rootPath: string): void {
        const moved = this.repoPaths.register(repoId, rootPath, ({ previous, next }) => {
            this.registry.relocateRepo(previous, next);
            const bridge = this.bridges.get(previous);
            if (bridge) {
                bridge.bridge.rebindWorkingDirectory?.(next);
                this.bridges.delete(previous);
                this.bridges.set(next, bridge);
            }
        });
        if (moved) {this.emit('repoPathChanged', repoId, moved.next);}
    }

    /**
     * Look up the repoId (workspace ID) for a given root path.
     * Returns the registered workspace ID, or falls back to the normalized path.
     * Supports subdirectory paths: if `rootPath` is under a registered workspace,
     * returns that workspace's ID (longest-prefix match wins for nested workspaces).
     */
    getRepoIdForPath(rootPath: string): string {
        return this.repoPaths.idFor(rootPath);
    }

    /**
     * Find the TaskQueueManager that owns a given task by id.
     * Returns undefined if the task is not found in any repo queue.
     */
    findManagerForTask(taskId: string): TaskQueueManager | undefined {
        for (const m of this.registry.getAllQueues().values()) {
            if (m.getTask(taskId)) return m;
        }
        return undefined;
    }

    /**
     * Find the QueueExecutor that owns a given task by id.
     * Returns undefined if the task is not found in any repo queue.
     */
    findExecutorForTask(taskId: string): QueueExecutor | undefined {
        for (const [rootPath, m] of this.registry.getAllQueues()) {
            if (m.getTask(taskId)) return this.bridges.get(rootPath)?.executor;
        }
        return undefined;
    }

    /**
     * Stop the work of a task whose end is already recorded. `ended` resolves
     * once the work is over and its slot free; `stopping` is false for work
     * that can't be stopped. Undefined when nothing runs for the task.
     */
    stopTaskWork(task: QueuedTask): { ended: Promise<void>; stopping: boolean } | undefined {
        for (const { executor, bridge } of this.bridges.values()) {
            const stopping = task.config.cancelRunning !== false;
            const ended = stopping ? executor.stopWork(task.id) : executor.workOf(task.id);
            if (!ended) {continue;}
            if (stopping && task.processId) {
                bridge.abortTurn?.(task.processId).catch((error: unknown) => console.error('[Queue] Could not end the session of a force-failed task:', error));
            }
            return { ended, stopping };
        }
        return undefined;
    }

    /**
     * Get the TaskQueueManager for a given repoId (workspace ID).
     * Returns undefined if no manager has been registered for that repoId.
     */
    getManagerByRepoId(repoId: string): TaskQueueManager | undefined {
        const rootPath = this.repoPaths.pathFor(repoId);
        if (!rootPath) {
            // Fallback: scan all managers by path-derived repoId
            for (const [path, m] of this.registry.getAllQueues()) {
                if (this.getRepoIdForPath(path) === repoId) return m;
            }
            return undefined;
        }
        return this.registry.getAllQueues().get(rootPath);
    }

    /**
     * Returns a shallow-copy map of normalized rootPath → QueueExecutorBridge.
     */
    getAllBridges(): Map<string, QueueExecutorBridge> {
        const result = new Map<string, QueueExecutorBridge>();
        for (const [rootPath, { bridge }] of this.bridges) {
            result.set(rootPath, bridge);
        }
        return result;
    }

    /**
     * Cancel a running process by aborting its live AI session.
     * Routes to the correct per-repo bridge via the process's workingDirectory.
     */
    cancelQueuedTask(taskId: string): boolean {
        for (const manager of this.registry.getAllQueues().values()) {
            if (manager.getTask(taskId)?.status === 'queued') return manager.cancelTask(taskId);
        }
        return false;
    }

    async cancelProcess(processId: string): Promise<void> {
        let taskOwnerPath: string | undefined;
        for (const [rootPath, manager] of this.registry.getAllQueues()) {
            const tasks = manager.getAll().filter(task => (task.status === 'queued' || task.status === 'running')
                && (task.processId ?? task.payload.processId ?? toQueueProcessId(task.id)) === processId);
            if (tasks.some(task => task.status === 'running' && task.config.cancelRunning === false)) {
                throw new Error('This running operation cannot be cancelled.');
            }
            for (const task of tasks) {
                taskOwnerPath = rootPath;
                const executor = this.bridges.get(rootPath)?.executor;
                if (executor) executor.cancelTask(task.id);
                else if (!manager.cancelTask(task.id)) throw new Error('Conversation task could not be cancelled.');
            }
        }
        const workingDirectory = await this.resolveRootPathForProcess(processId) ?? taskOwnerPath;
        if (workingDirectory) {
            const bridge = this.getOrCreateBridge(workingDirectory);
            await bridge.cancelProcess?.(processId);
            return;
        }
        // Fallback: try all existing bridges
        for (const { bridge } of this.bridges.values()) {
            await bridge.cancelProcess?.(processId);
        }
    }

    /**
     * Route a process-scoped operation to the first per-repo bridge that
     * accepts ownership of the request.
     */
    private async dispatchToOwnerBridge<T>(
        condition: (bridge: QueueExecutorBridge) => Promise<boolean>,
        action: (bridge: QueueExecutorBridge) => Promise<T>,
    ): Promise<{ value: T } | undefined> {
        for (const { bridge } of this.bridges.values()) {
            if (await condition(bridge)) {
                return { value: await action(bridge) };
            }
        }
        return undefined;
    }

    /**
     * Execute a follow-up message on an existing AI session.
     * Searches across all per-repo bridges for the process.
     */
    async executeFollowUp(processId: string, message: string, attachments?: Attachment[], mode?: string, deliveryMode?: string, images?: string[], selectedSkillNames?: string[], model?: string, turnSource?: TurnSource, reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh', strictResumeSessionId?: string, options?: FollowUpTurnOptions): Promise<void> {
        const proc = await getProcessInfo(this.store, processId);
        if (proc) {
            // Public direct follow-ups share queue admission; executor-internal follow-ups stay local.
            const taskId = await processOperationAdmission.runExclusive(processId, async () => {
                const current = await getProcessInfo(this.store, processId) ?? proc;
                const pending = { id: randomUUID(), content: message, createdAt: new Date().toISOString(),
                    attachments, images, skillNames: selectedSkillNames, model, mode, reasoningEffort,
                    provider: options?.requestedProvider ?? readActiveProviderSession(current).provider,
                    ...(options?.relayRequestId ? { relayRequestId: options.relayRequestId } : {}),
                    ...(turnSource ? { context: { ...turnSource } } : {}),
                };
                await this.store.appendPendingMessage(processId, pending);
                const input = pendingMessageTask(current, pending);
                input.payload.resumeSessionId = strictResumeSessionId;
                input.payload.deliveryMode = deliveryMode;
                return this.enqueueAdmitted(input);
            });
            await new Promise<void>((resolve, reject) => {
                const check = (event?: QueueChangeEvent) => {
                    const task = event?.task?.id === taskId ? event.task : this.getTask(taskId);
                    if (!task || !['completed', 'failed', 'cancelled'].includes(task.status)) return;
                    this.off('queueChange', check);
                    if (task.status === 'completed') resolve();
                    else reject(new Error(task.error ?? 'Follow-up cancelled'));
                };
                this.on('queueChange', check);
                check();
            });
            return;
        }
        const handled = await this.dispatchToOwnerBridge(
            (bridge) => bridge.isSessionAlive(processId),
            (bridge) => bridge.executeFollowUp(processId, message, attachments, mode, deliveryMode, images, selectedSkillNames, model, turnSource, reasoningEffort, strictResumeSessionId, options),
        );
        if (handled) return;
        throw new Error(`Process not found: ${processId}`);
    }

    steerOnceStarted(processId: string, pendingMessageId: string): void {
        void this.withOwnerBridge(processId, async bridge => bridge.steerOnceStarted?.(processId, pendingMessageId));
    }

    /**
     * Steer a running process by injecting an immediate message.
     * Searches across all per-repo bridges for the process.
     */
    async steerProcess(processId: string, message: string, steeringId?: string, attachments?: Attachment[]): Promise<boolean | import('@plusplusoneplusplus/coc-shared/coc').SteeringBoundary> {
        if (steeringId !== undefined) {
            return await this.withOwnerBridge(processId, async bridge =>
                (attachments?.length
                    ? bridge.steerProcess?.(processId, message, steeringId, attachments)
                    : bridge.steerProcess?.(processId, message, steeringId)) ?? false) ?? false;
        }
        const handled = await this.dispatchToOwnerBridge(
            async (bridge) => await (attachments?.length
                ? bridge.steerProcess?.(processId, message, undefined, attachments)
                : bridge.steerProcess?.(processId, message)) === true,
            async () => true,
        );
        return handled?.value ?? false;
    }

    /**
     * Resolve the repo root that owns a process, using the same priority
     * `enqueue()` uses to route a task: the recorded `workingDirectory`, else the
     * workspace `rootPath` behind `metadata.workspaceId`. Returns undefined when
     * neither is available.
     */
    private async resolveRootPathForProcess(processId: string): Promise<string | undefined> {
        const proc = await getProcessInfo(this.store, processId);
        if (!proc) return undefined;

        const workingDirectory = (proc as any).workingDirectory as string | undefined;
        if (workingDirectory) return path.resolve(workingDirectory);

        const workspaceId = (proc as any).metadata?.workspaceId as string | undefined;
        if (!workspaceId) return undefined;

        const workspaces = await this.store.getWorkspaces();
        const ws = workspaces.find((w: any) => w.id === workspaceId);
        return ws?.rootPath ? path.resolve(ws.rootPath) : undefined;
    }

    /**
     * Address the one bridge that owns `processId` instead of scanning.
     *
     * Ask-user answers must never be broadcast: the ProcessStore is shared, so a
     * foreign bridge can match the persisted question and would run the answer
     * under the wrong repo's queue. `getOrCreateBridge` (not a plain lookup) is
     * right here — after a restart the owning bridge may not exist yet, and
     * materializing it is what puts the resume task on the correct queue. An
     * unresolvable root returns undefined → false → 404, which the client
     * tolerates.
     */
    private async withOwnerBridge<T>(processId: string, action: (bridge: QueueExecutorBridge) => Promise<T>): Promise<T | undefined> {
        const rootPath = await this.resolveRootPathForProcess(processId);
        if (!rootPath) return undefined;
        return action(this.getOrCreateBridge(rootPath));
    }

    /** Run an owner-bound script (canvas `host.runScript`) on the owner chat's repo bridge. */
    readonly runOwnerScript: import('../executors/owner-script-runner').OwnerScriptRunner =
        async request => {
            request.signal?.throwIfAborted();
            const owner = await this.store.getProcess(request.processId, request.workspaceId);
            if (owner?.metadata?.workspaceId !== request.workspaceId) {
                throw new OwnerScriptUnavailableError('Script owner chat is not in this workspace');
            }
            const rootPath = await this.resolveRootPathForProcess(request.processId);
            request.signal?.throwIfAborted();
            if (!rootPath) throw new OwnerScriptUnavailableError('Script owner workspace path is unavailable');
            const bridge = this.getOrCreateBridge(rootPath);
            if (!bridge.runOwnerScript) throw new OwnerScriptUnavailableError('Script owner runtime is unavailable');
            return bridge.runOwnerScript(request);
        };

    /** The tools of a turn that `coc-server` runs, on the bridge its answers go to. */
    async openTurnTools(request: TurnToolsRequest): Promise<OpenTurnTools> {
        const open = await this.withOwnerBridge(request.chatId, async bridge => bridge.openTurnTools?.(request));
        if (!open) {throw new Error('The folder of this chat is unknown.');}
        return open;
    }

    /** Recover buffered results on the original parent's queue, independent of topic selection. */
    async recoverPendingMessages(workspaceId: string, processId: string): Promise<void> {
        const proc = await this.store.getProcess(processId);
        if (proc?.metadata?.workspaceId !== workspaceId) return;
        await this.withOwnerBridge(processId, async bridge =>
            bridge.recoverPendingMessages?.(workspaceId, processId));
    }

    /** Answer a pending ask-user question on the owning per-repo bridge. */
    async answerAskUserQuestion(processId: string, questionId: string, answer: AskUserAnswerValue): Promise<boolean> {
        const handled = await this.withOwnerBridge(processId, async (bridge) =>
            await bridge.answerAskUserQuestion?.(processId, questionId, answer) === true);
        return handled ?? false;
    }

    /** Skip a pending ask-user question on the owning per-repo bridge. */
    async skipAskUserQuestion(processId: string, questionId: string): Promise<boolean> {
        const handled = await this.withOwnerBridge(processId, async (bridge) =>
            await bridge.skipAskUserQuestion?.(processId, questionId) === true);
        return handled ?? false;
    }

    /** Resolve a pending ask-user question batch on the owning per-repo bridge. */
    async answerAskUserQuestions(processId: string, batchId: string, answers: AskUserAnswerInput[]): Promise<boolean> {
        const handled = await this.withOwnerBridge(processId, async (bridge) =>
            await bridge.answerAskUserQuestions?.(processId, batchId, answers) === true);
        return handled ?? false;
    }

    /**
     * Check whether any per-repo bridge has an active session for this process.
     * If no per-repo bridges exist yet, falls back to checking the store + AI service directly.
     */
    async isSessionAlive(processId: string): Promise<boolean> {
        // With keepalive removed, follow-ups always create fresh sessions.
        // Delegate to per-repo bridges (which now always return true).
        for (const { bridge } of this.bridges.values()) {
            if (await bridge.isSessionAlive(processId)) {
                return true;
            }
        }
        // If no bridges exist, follow-ups are still possible via fresh sessions
        return this.bridges.size === 0;
    }

    /**
     * Check whether the AI service is available.
     * Uses the injected aiService if provided, otherwise falls back to sdkServiceRegistry.getOrThrow(SDK_PROVIDER_COPILOT).
     */
    async isAIAvailable(): Promise<boolean> {
        const aiService = this.defaultOptions.aiService ?? sdkServiceRegistry.getOrThrow(SDK_PROVIDER_COPILOT);
        try {
            const result = await aiService.isAvailable();
            return result?.available ?? false;
        } catch {
            return false;
        }
    }

    /**
     * Enqueue a task into the correct per-repo queue.
     *
     * Routing priority:
     * 1. `payload.workingDirectory` — used directly if present.
     * 2. `payload.workspaceId` — resolved to a rootPath via the process store
     *    (same logic as `resolveRootPath` in queue-shared.ts). The resolved path
     *    is also written back to `payload.workingDirectory` for downstream use.
     * 3. Falls back to `process.cwd()` when neither is available.
     *
     * This ensures work-item tasks (which carry `workspaceId` but no
     * `workingDirectory`) are routed to their workspace-specific queue and
     * therefore serialized per workspace (exclusiveConcurrency = 1).
     */
    async enqueue(input: CreateTaskInput): Promise<string> {
        const processId = input.processId ?? input.payload.processId;
        if (typeof processId === 'string') {
            return processOperationAdmission.runExclusive(processId, () => this.enqueueAdmitted(input));
        }
        return this.enqueueAdmitted(input);
    }

    async enqueueAdmitted(input: CreateTaskInput,
        validateAdmission?: (process: import('@plusplusoneplusplus/forge').AIProcess | undefined) => void): Promise<string> {
        const processIdForWorkspace = input.processId ?? input.payload.processId;
        const owner = typeof processIdForWorkspace === 'string'
            ? await getProcessInfo(this.store, processIdForWorkspace) : undefined;
        const workspaceId = owner?.metadata?.workspaceId ?? input.payload.workspaceId ?? input.repoId;
        const sandbox = await this.prepareChatWorkspace(typeof workspaceId === 'string' ? workspaceId : undefined);
        if (sandbox) {
            Object.assign(input.payload, sandboxExecutionPaths(sandbox, {
                workingDirectory: owner?.workingDirectory ?? (typeof input.payload.workingDirectory === 'string' ? input.payload.workingDirectory : undefined),
                folderPath: typeof input.payload.folderPath === 'string' ? input.payload.folderPath : undefined,
            }));
            input.repoId = sandbox.workspaceId;
        }
        let rootPath = sandbox?.rootPath ?? (input.payload as any)?.workingDirectory as string | undefined;

        if (!rootPath) {
            const workspaceId = (input.payload as any)?.workspaceId as string | undefined;
            if (workspaceId) {
                const workspaces = await this.store.getWorkspaces();
                const ws = workspaces.find((w: any) => w.id === workspaceId);
                if (ws?.rootPath) {
                    rootPath = path.resolve(ws.rootPath);
                    (input.payload as any).workingDirectory = rootPath;
                }
            }
        }

        if (!rootPath) rootPath = process.cwd();

        this.getOrCreateBridge(rootPath);
        if (!input.repoId) {
            input.repoId = this.getRepoIdForPath(rootPath);
        }
        const queueManager = this.registry.getQueueForRepo(rootPath);
        // Pending turns predate this queue admission. Promote them first, keeping their durable IDs.
        const processId = input.processId ?? input.payload.processId;
        if (typeof processId === 'string') {
            const proc = await this.store.getProcess(processId);
            validateAdmission?.(proc);
            for (const message of proc?.pendingMessages ?? []) {
                const pending = pendingMessageTask(proc!, message);
                if (pending.id === input.id) break;
                if (!queueManager.getTask(pending.id!)) {
                    validateAdmission?.(proc);
                    queueManager.enqueue({ ...pending, repoId: input.repoId });
                }
            }
            validateAdmission?.(proc);
        } else if (validateAdmission) {
            throw new Error('Guarded queue admission requires a process identity');
        }
        return queueManager.enqueue(input);
    }

    /**
     * Find a task by its processId across all per-repo queues.
     * Returns the task id, type, and status if found.
     */
    findCompactionTask(processId: string): { id: string; status: string } | undefined {
        return Array.from(this.registry.getAllQueues().values()).flatMap(queue => queue.getAll())
            .find(task => task.processId === processId && task.payload.kind === 'compact'
                && (task.status === 'queued' || task.status === 'running'));
    }

    findTaskByProcessId(processId: string): { id: string; type: string; status: string } | undefined {
        let queuedTask: { id: string; type: string; status: string } | undefined;
        let terminalTask: { id: string; type: string; status: string } | undefined;
        for (const manager of this.registry.getAllQueues().values()) {
            for (const task of manager.getAll()) {
                if ((task.processId ?? task.payload.processId ?? toQueueProcessId(task.id)) === processId) {
                    const result = { id: task.id, type: task.type, status: task.status };
                    if (task.status === 'running') return result;
                    if (task.status === 'queued') queuedTask ??= result;
                    else terminalTask ??= result;
                }
            }
        }
        return queuedTask ?? terminalTask;
    }

    /**
     * Look up a queue task by its task ID across all per-repo queues.
     */
    getTask(taskId: string): QueuedTask | undefined {
        for (const manager of this.registry.getAllQueues().values()) {
            const task = manager.getTask(taskId);
            if (task) return task;
        }
        return undefined;
    }

    /**
     * Requeue an existing task for a follow-up message.
     * Updates the task's payload with the follow-up prompt, then moves it from history → queued.
     * Falls back to reconstructing the task from the process store when in-memory history is empty.
     */
    async requeueForFollowUp(taskId: string, prompt: string, attachments?: Attachment[], imageTempDir?: string, mode?: string, deliveryMode?: string, images?: string[], selectedSkillNames?: string[]): Promise<void> {
        for (const manager of this.registry.getAllQueues().values()) {
            const existingTask = manager.getTask(taskId);
            if (!existingTask) continue;
            // Skip applyFollowUpToTask when the task is still running (not yet
            // in history), which happens during the drain race with QueueExecutor.
            if (existingTask.status !== 'running') {
                applyFollowUpToTask(manager, taskId, prompt, attachments, imageTempDir, mode, deliveryMode, images, selectedSkillNames);
                return;
            }
            // Running task — fall through to fallback enqueue below
            break;
        }
        // Fallback: task not in any in-memory queue (e.g. after server restart)
        // or still running (drain race). Reconstruct from the process store.
        const processId = toQueueProcessId(taskId);
        const proc = await this.store.getProcess(processId) ?? await this.store.getProcess(taskId);
        if (!proc) throw new Error(`Task ${taskId} not found in any queue`);
        const rootPath = proc.workingDirectory || process.cwd();
        this.getOrCreateBridge(rootPath);
        const manager = this.registry.getQueueForRepo(rootPath);
        const repoId = this.getRepoIdForPath(rootPath);
        manager.enqueue({
            id: taskId,
            processId: processId,
            type: proc.type === 'clarification' ? 'chat' : proc.type,
            priority: 'normal',
            repoId,
            payload: {
                prompt,
                processId: proc.id,
                workingDirectory: proc.workingDirectory,
                workspaceId: proc.metadata?.workspaceId,
                mode: normalizeChatMode(mode) ?? normalizeChatMode(proc.metadata?.mode),
                attachments,
                imageTempDir,
                ...(images ? { images } : {}),
                ...(deliveryMode ? { deliveryMode } : {}),
            },
            config: {},
            displayName: prompt.trim().substring(0, 57) + (prompt.trim().length > 57 ? '...' : ''),
        });
    }

    /**
     * Update the displayName (and optional customTitle/lastMessagePreview)
     * of a queue task by its processId. Returns true if the task was found
     * and updated.
     */
    updateTaskDisplayName(
        processId: string,
        displayName: string,
        extras?: { customTitle?: string; lastMessagePreview?: string },
    ): boolean {
        if (!isQueueProcessId(processId)) return false;
        const taskId = toTaskId(processId);
        const manager = this.findManagerForTask(taskId);
        if (!manager) return false;
        return manager.updateTask(taskId, { displayName, ...(extras ?? {}) } as any);
    }

    /** Chats with a provider turn running now, across every repo bridge. Synchronous. */
    getLiveTurns(): Array<{ processId: string; provider: string }> {
        return [...this.bridges.values()].flatMap(({ bridge }) => bridge.getLiveTurns?.() ?? []);
    }

    /**
     * Drain all per-repo executors, waiting for running tasks to finish.
     * Returns the worst-case outcome ('timeout' if any timed out).
     */
    async drainAll(timeoutMs?: number): Promise<{ outcome: 'completed' | 'timeout' }> {
        const results = await Promise.all(
            Array.from(this.bridges.values()).map(({ executor }) =>
                executor.drainAndDispose(timeoutMs)
            ),
        );
        const hasTimeout = results.some(r => r.outcome === 'timeout');
        return { outcome: hasTimeout ? 'timeout' : 'completed' };
    }

    /**
     * Create a queue-shaped facade across all repository queues.
     *
     * The returned object intentionally exposes the TaskQueueManager-like API used
     * by older server components, but routes operations to the correct per-repo
     * TaskQueueManager based on repoId, workingDirectory, or task ownership.
     */
    createAggregateQueueFacade(): TaskQueueManager {
        const reg = this.registry;
        const bridgeRef = this;
        let globalPaused = false;
        // Track paused repos at the facade level so pauses set before any manager exists are preserved
        const facadePausedRepos = new Set<string>();

        const allManagers = (): TaskQueueManager[] =>
            Array.from(reg.getAllQueues().values());

        const findManagerForTask = (taskId: string): TaskQueueManager | undefined => {
            for (const m of allManagers()) {
                if (m.getTask(taskId)) return m;
            }
            return undefined;
        };

        const resolveManager = (input: CreateTaskInput): TaskQueueManager => {
            const repoId = (input as any).repoId as string | undefined;
            const rootPath = (repoId && bridgeRef.repoPaths.pathFor(repoId))
                || ((input.payload as any)?.workingDirectory)
                || process.cwd();
            bridgeRef.getOrCreateBridge(rootPath);
            if (!input.repoId) {
                input.repoId = bridgeRef.getRepoIdForPath(rootPath);
            }
            const manager = reg.getQueueForRepo(rootPath);
            // Ensure newly created managers respect global pause state
            if (globalPaused && !manager.getStats().isPaused) {
                manager.pause();
            }
            // Apply any per-repo pauses that were set before this manager existed
            for (const pausedId of facadePausedRepos) {
                if (!manager.isRepoPaused(pausedId)) {
                    manager.pauseRepo(pausedId);
                }
            }
            return manager;
        };

        const aggregateStats = (): QueueStats => {
            const totals: QueueStats = { queued: 0, running: 0, completed: 0, failed: 0, cancelled: 0, total: 0, isPaused: globalPaused, isDraining: false, isAutopilotPaused: false };
            const allPausedRepos = new Set<string>(facadePausedRepos);
            for (const m of allManagers()) {
                const s = m.getStats();
                totals.queued += s.queued;
                totals.running += s.running;
                totals.completed += s.completed;
                totals.failed += s.failed;
                totals.cancelled += s.cancelled;
                totals.total += s.total;
                if (s.pausedRepos) {
                    for (const r of s.pausedRepos) allPausedRepos.add(r);
                }
            }
            totals.pausedRepos = Array.from(allPausedRepos);
            return totals;
        };

        type FacadeListener = (...args: any[]) => void;
        const facadeListeners = new Map<string, Map<FacadeListener, FacadeListener>>();
        const addForwardedListener = (event: string, targetEvent: string, listener: FacadeListener): void => {
            const wrapped = (...args: any[]) => {
                if (event === 'ralphSessionComplete') {
                    listener(...args);
                    return;
                }
                listener(...args.slice(1));
            };
            if (!facadeListeners.has(event)) facadeListeners.set(event, new Map());
            facadeListeners.get(event)!.set(listener, wrapped);
            if (event === 'ralphSessionComplete') {
                bridgeRef.on(targetEvent, wrapped);
            } else {
                reg.on(targetEvent, wrapped);
            }
        };
        const removeForwardedListener = (event: string, targetEvent: string, listener: FacadeListener): void => {
            const wrapped = facadeListeners.get(event)?.get(listener);
            if (!wrapped) return;
            if (event === 'ralphSessionComplete') {
                bridgeRef.off(targetEvent, wrapped);
            } else {
                reg.off(targetEvent, wrapped);
            }
            facadeListeners.get(event)!.delete(listener);
        };
        const forwardedQueueEvents = new Set([
            'taskAdded',
            'taskRemoved',
            'taskUpdated',
            'taskStarted',
            'taskCompleted',
            'taskFailed',
            'taskCancelled',
        ]);

        // Build a duck-typed facade
        const facade = {
            enqueue: (input: CreateTaskInput): string => {
                const manager = resolveManager(input);
                return manager.enqueue(input);
            },
            getAll: (): QueuedTask[] => allManagers().flatMap(m => m.getAll()),
            getQueued: (): QueuedTask[] => allManagers().flatMap(m => m.getQueued()),
            getRunning: (): QueuedTask[] => allManagers().flatMap(m => m.getRunning()),
            getHistory: (): QueuedTask[] => allManagers().flatMap(m => m.getHistory()),
            getTask: (id: string): QueuedTask | undefined => {
                for (const m of allManagers()) {
                    const t = m.getTask(id);
                    if (t) return t;
                }
                return undefined;
            },
            updateTask: (id: string, updates: any): boolean => findManagerForTask(id)?.updateTask(id, updates) ?? false,
            replaceBotControl: (...args: Parameters<TaskQueueManager['replaceBotControl']>): void => {
                const manager = findManagerForTask(args[0]);
                if (!manager) throw new Error('Bot control queue task is unavailable');
                manager.replaceBotControl(...args);
            },
            getStats: aggregateStats,
            cancelTask: (id: string): boolean => {
                // Route through QueueExecutor so both cancelledTasks sets are updated
                const executor = bridgeRef.findExecutorForTask(id);
                if (executor) {
                    executor.cancelTask(id);
                    return true;
                }
                return findManagerForTask(id)?.cancelTask(id) ?? false;
            },
            clear: (): void => { for (const m of allManagers()) m.clear(); },
            clearHistory: (): void => { for (const m of allManagers()) m.clearHistory(); },
            moveToTop: (id: string): boolean => findManagerForTask(id)?.moveToTop(id) ?? false,
            moveUp: (id: string): boolean => findManagerForTask(id)?.moveUp(id) ?? false,
            moveDown: (id: string): boolean => findManagerForTask(id)?.moveDown(id) ?? false,
            getPosition: (id: string): number | undefined => findManagerForTask(id)?.getPosition(id),
            pause: (): void => {
                globalPaused = true;
                for (const m of allManagers()) m.pause();
            },
            resume: (): void => {
                globalPaused = false;
                for (const m of allManagers()) m.resume();
            },
            pauseRepo: (repoId: string): void => {
                facadePausedRepos.add(repoId);
                for (const m of allManagers()) m.pauseRepo(repoId);
            },
            resumeRepo: (repoId: string): void => {
                facadePausedRepos.delete(repoId);
                for (const m of allManagers()) m.resumeRepo(repoId);
            },
            isRepoPaused: (repoId: string): boolean =>
                facadePausedRepos.has(repoId) || allManagers().some(m => m.isRepoPaused(repoId)),
            getPausedRepos: (): string[] => {
                const all = new Set<string>(facadePausedRepos);
                for (const m of allManagers()) {
                    for (const r of m.getPausedRepos()) all.add(r);
                }
                return Array.from(all);
            },
            forceFailTask: (id: string, error: string): boolean => findManagerForTask(id)?.forceFailTask(id, error) ?? false,
            requeueFromHistory: (id: string): boolean => findManagerForTask(id)?.requeueFromHistory(id) ?? false,
            returnToHistory: (id: string): boolean => findManagerForTask(id)?.returnToHistory(id) ?? false,
            forceFailRunning: (error: string): number => {
                let count = 0;
                for (const m of allManagers()) count += m.forceFailRunning(error);
                return count;
            },
            reset: (): void => { for (const m of allManagers()) m.reset(); },
            on: (event: string, listener: (...args: any[]) => void) => {
                if (event === 'change') {
                    addForwardedListener(event, 'queueChange', listener);
                } else if (forwardedQueueEvents.has(event)) {
                    addForwardedListener(event, event, listener);
                } else if (event === 'ralphSessionComplete') {
                    addForwardedListener(event, event, listener as (event: RalphSessionCompleteEvent) => void);
                }
                return facade;
            },
            off: (event: string, listener: (...args: any[]) => void) => {
                if (event === 'change') {
                    removeForwardedListener(event, 'queueChange', listener);
                } else if (forwardedQueueEvents.has(event)) {
                    removeForwardedListener(event, event, listener);
                } else if (event === 'ralphSessionComplete') {
                    removeForwardedListener(event, event, listener);
                }
                return facade;
            },
            removeListener: (event: string, listener: (...args: any[]) => void) => {
                facade.off(event, listener);
                return facade;
            },
        };

        return facade as unknown as TaskQueueManager;
    }

    /**
     * Dispose all per-repo QueueExecutors, the registry, and clear internal state.
     */
    dispose(): void {
        this.prMergeWatcher?.dispose();
        for (const { executor } of this.bridges.values()) {
            executor.dispose();
        }
        this.bridges.clear();
        this.repoPaths.clear();
        this.registry.dispose();
        this.removeAllListeners();
    }
}
