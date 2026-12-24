/**
 * Creates and wires up the trigger-related objects (`TriggerStore`,
 * `TriggerManager`, the CI/PR evaluators, the queue-backed
 * `QueueActionExecutor`; ticks run on the shared `BackgroundScheduler`) used by the
 * execution server.
 *
 * Mirrors `cron-infrastructure.ts`: reuses the process store's shared SQLite
 * database, re-arms active triggers from their persisted
 * `nextTickAt` on startup, and exposes a `dispose()` for shutdown.
 *
 * The CI-failure monitor's checks-fetch is injected (the production fetcher
 * reuses the server-side checks path — see `createCiChecksFetcher`) so this
 * builder stays free of provider/HTTP details and is unit-testable.
 */

import type { TaskQueueManager, ProcessStore } from '@plusplusoneplusplus/forge';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import { storeOwner } from '@plusplusoneplusplus/coc-native';
import { createTrigger, type CreateTriggerFn } from '../triggers/create-trigger-service';
import { TriggerStore } from '../triggers/trigger-store';
import { FrontPrWatches, type FrontPrWatchesDeps } from '../triggers/front-pr-watches';
import { TriggerManager } from '../triggers/trigger-manager';
import type { TriggerEventEmit, TriggerManagerDeps, TriggerWatches } from '../triggers/trigger-manager';
import { CiFailureEvaluator } from '../triggers/ci-failure-evaluator';
import type { CiChecksFetcher, CiInfraRerunner, CiLogFetcher } from '../triggers/ci-failure-evaluator';
import { QueueActionExecutor } from '../triggers/queue-action-executor';
import { BackgroundScheduler } from '../schedule/background-scheduler';
import type { TriggerEvent } from '../triggers/trigger-types';
import type { QueueExecutorBridge } from '../core/api-handler';
import { ProcessMessageDeliveryService } from '../processes/process-message-delivery-service';
import { createPrRepairOwnerValidator } from '../triggers/pr-repair-owner';
import { createProcessWorkspaceResolver } from '../processes/process-workspace-resolver';

// ============================================================================
// Types
// ============================================================================

export interface TriggerInfrastructure {
    triggerStore: TriggerStore;
    triggerManager: TriggerWatches;
    /** `triggerManager` when coc-server owns the watches. */
    frontWatches?: FrontPrWatches;
    /** Shared creation path for server tools. */
    createTrigger: CreateTriggerFn;
    /** Background scheduler running trigger ticks as `trigger:<id>` jobs. */
    scheduler: BackgroundScheduler;
    /** Trigger event emitter (used by REST handler/LLM tools to broadcast state). */
    emit: TriggerEventEmit;
    /** Close owned resources. Call on server shutdown. */
    dispose: () => void;
}

export interface TriggerInfrastructureOptions {
    /** Root data directory (e.g. `~/.coc/`). */
    dataDir: string;
    /** Aggregate queue facade for follow-up delivery (the action executor). */
    queueFacade: TaskQueueManager;
    /** Owner-routed queue admission; enqueueAdmitted is used under the shared process lock. */
    deliveryBridge: QueueExecutorBridge;
    recoverPendingMessages?: (workspaceId: string, processId: string) => Promise<void>;
    /** Process store instance (its SQLite database is shared). */
    store: ProcessStore;
    /** Emit trigger change events (for WebSocket broadcasting). */
    emit: TriggerEventEmit;
    /**
     * Fetch a PR's checks snapshot for the ci-failure monitor. Production wiring
     * passes the headless server-side checks fetcher (`createCiChecksFetcher`).
     */
    ciChecksFetcher: CiChecksFetcher;
    /** The repo of a watch, for coc-server when it reads the pull requests itself. */
    ciRepoScope?: FrontPrWatchesDeps['repoScope'];
    /**
     * Optional fetcher for a truncated failing-check log excerpt injected into
     * the fix prompt (AC-02). Production wiring passes `createCiLogFetcher`; when
     * omitted the prompt simply asks the agent to fetch the logs itself.
     */
    ciLogFetcher?: CiLogFetcher;
    /**
     * Optional: re-runs a workflow run's failed jobs when every failure of a
     * PR head is a CI infrastructure failure. Production wiring passes
     * `createCiInfraRerunner`; when omitted such failures wake the thread.
     */
    ciInfraRerunner?: CiInfraRerunner;
    /**
     * A ci-failure monitor's PR merged or closed: wake the owner thread now
     * (the server runs its pending wake-up early). Optional.
     */
    onPrSettled?: TriggerManagerDeps['onPrSettled'];
    /** Clock injection for deterministic tests. Defaults to `Date.now`. */
    now?: () => number;
    /** Shared background scheduler for trigger ticks. Defaults to a private one. */
    scheduler?: BackgroundScheduler;
}

// ============================================================================
// Factory
// ============================================================================

/**
 * Creates and wires up the trigger infrastructure required by the execution
 * server. Active triggers are re-armed from persisted `nextTickAt` so they
 * keep monitoring across server restarts.
 */
export async function createTriggerInfrastructure(
    options: TriggerInfrastructureOptions,
): Promise<TriggerInfrastructure> {
    const { dataDir, queueFacade, store, emit, ciChecksFetcher, ciLogFetcher, ciInfraRerunner, now } = options;
    // Owner workspace for multi-repo routing: live queue, then persisted process
    // (completed owners are absent from the queue after a restart).
    const resolveWorkspaceId = createProcessWorkspaceResolver(options.deliveryBridge, store);

    const db = store.getDatabase();

    const triggerStore = new TriggerStore(db);
    const scheduler = options.scheduler ?? new BackgroundScheduler();

    const ciFailureEvaluator = new CiFailureEvaluator(ciChecksFetcher, ciLogFetcher, { rerunner: ciInfraRerunner });

    const messageDelivery = new ProcessMessageDeliveryService({
        store, bridge: options.deliveryBridge, listTasks: () => queueFacade.getAll(),
    });
    // The single action executor: queue-backed send-message into a conversation.
    const actionExecutor = new QueueActionExecutor({
        processStore: store,
        queueManager: queueFacade,
        resolveWorkspaceId,
        messageDelivery,
        recoverPendingMessages: options.recoverPendingMessages,
        validatePrOwner: createPrRepairOwnerValidator(store, resolveWorkspaceId),
    });

    const watchDeps: Omit<TriggerManagerDeps, 'scheduler'> = {
        store: triggerStore,
        resolveEvaluator: (event: TriggerEvent) => event.monitor === 'ci-failure' ? ciFailureEvaluator : undefined,
        actionExecutor,
        emit,
        // A display-only note in the owner thread (e.g. conflict repair gave up);
        // deferred while that chat is running, so the next tick retries.
        notify: async (trigger, receiptId, text) => await messageDelivery.deliverNoticeOnce(
            trigger.workspaceId, trigger.action.processId, receiptId, text) === 'delivered',
        // A conflict that appeared while the owner's turn runs (its push, or the
        // base moved) is steered into that turn instead of waiting for its end.
        steer: async (trigger, receiptId, text) => await messageDelivery.steerNoticeOnce(
            trigger.workspaceId, trigger.action.processId, receiptId, text),
        ...(options.onPrSettled ? { onPrSettled: options.onPrSettled } : {}),
        // Re-check a waiting fix request's PR before it runs (outdated → dropped).
        readPrHead: async trigger => {
            if (trigger.event.monitor !== 'ci-failure') throw new Error('Not a CI monitor');
            return ciChecksFetcher({ workspaceId: trigger.workspaceId, originId: trigger.event.originId, prId: trigger.event.prId });
        },
        ...(now ? { now } : {}),
    };
    const frontWatches = storeOwner('pr_watches') === 'server' ? new FrontPrWatches({ ...watchDeps, repoScope: options.ciRepoScope }) : undefined;
    const triggerManager: TriggerWatches = frontWatches ?? new TriggerManager({ ...watchDeps, scheduler });
    // A completed persisted turn can outlive its in-memory completion callback.
    // Do not retain a phantom PR writer or re-deliver an already admitted repair.
    for (const trigger of triggerStore.getAll()) {
        if (!trigger.inFlight || trigger.event.monitor !== 'ci-failure' || !trigger.event.repairDelivery) continue;
        const receipt = trigger.event.repairDelivery;
        const proc = await store.getProcess(trigger.action.processId, trigger.workspaceId);
        const tasks = queueFacade.getAll().filter(task => task.processId === trigger.action.processId);
        const running = tasks.some(task => task.status === 'queued' || task.status === 'running');
        const pending = proc?.pendingMessages?.some(message => message.context?.deliveryId === receipt.id);
        if (pending) {
            try {
                await options.recoverPendingMessages?.(trigger.workspaceId, trigger.action.processId);
            } catch (error) {
                trigger.event.repairStatus = 'Buffered PR repair recovery failed; inspect the owner chat';
                triggerStore.update(trigger);
                emit({ type: 'trigger-updated', trigger });
                getLogger().error(LogCategory.AI, `[TriggerInfra] Buffered PR repair recovery failed for ${trigger.id}: ${String(error)}`);
            }
            continue;
        }
        if (running || (proc && ['created', 'queued', 'running', 'cancelling'].includes(proc.status))) continue;
        const turn = proc?.conversationTurns?.find(message => message.role === 'user' && message.turnSource?.deliveryId === receipt.id);
        if (turn) {
            await triggerManager.onActionComplete(trigger.id, proc?.status === 'completed', receipt.id);
        } else if (receipt.state !== 'pending') {
            trigger.event.repairStatus = 'Repair writer recovery is ambiguous; inspect the owner chat before retrying';
            receipt.state = 'blocked';
            triggerStore.update(trigger);
            emit({ type: 'trigger-updated', trigger });
        }
    }

    // Restore active trigger timers from the persisted nextTickAt values.
    triggerManager.armAll();

    // Log startup state after timers have been restored.
    const activeCount = triggerStore.getActive().length;
    const pausedCount = triggerStore.getAll().filter(t => t.status === 'paused').length;
    if (activeCount > 0 || pausedCount > 0) {
        getLogger().info(
            LogCategory.AI,
            `[TriggerInfra] Loaded ${activeCount} active, ${pausedCount} paused trigger(s) from DB`,
        );
    }

    const dispose = () => {
        triggerManager.shutdownAll();
    };

    return {
        triggerStore, triggerManager, ...(frontWatches ? { frontWatches } : {}), scheduler, emit, dispose,
        createTrigger: (workspaceId, body, reuseCiMonitor) => createTrigger({
            store: triggerStore, manager: triggerManager, emit,
            resolveWorkspaceId, now: options.now,
            validatePrOwner: createPrRepairOwnerValidator(store, resolveWorkspaceId),
        }, workspaceId, body, reuseCiMonitor),
    };
}
