/**
 * Creates and wires up the cron-related objects (CronStore, CronExecutor,
 * WakeupExecutor) used by the execution server. Cron ticks and wakeups run as
 * `cron:<id>` / `wakeup:<id>` jobs on the shared `BackgroundScheduler`.
 *
 * Follows the same pattern as `schedule-infrastructure.ts`.
 */

import type { TaskQueueManager, ProcessStore } from '@plusplusoneplusplus/forge';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import { NativeCronStore, NativeWakeupStore, storeOwner } from '@plusplusoneplusplus/coc-native';
import { CronExecutor } from '../cron/cron-executor';
import type { CronEventEmit, CronTimers } from '../cron/cron-executor';
import type { CronEntry, CronStore } from '../cron/cron-types';
import { FrontChatTimers } from '../cron/front-chat-timers';
import { WakeupExecutor, WAKEUP_TIMER_KEY_PREFIX } from '../cron/wakeup-executor';
import type { WakeupEventEmit, WakeupExecuteFollowUp, WakeupTimers } from '../cron/wakeup-executor';
import { WAKEUP_RETENTION_MS, type WakeupEntry, type WakeupStore } from '../cron/wakeup-types';
import { BackgroundScheduler } from '../schedule/background-scheduler';

// ============================================================================
// Types
// ============================================================================

export interface CronInfrastructure {
    cronStore: CronStore;
    cronExecutor: CronTimers;
    /** Durable one-shot wakeup persistence. */
    wakeupStore: WakeupStore;
    /** Durable one-shot wakeup lifecycle (arm/fire/terminal). */
    wakeupExecutor: WakeupTimers;
    /** Cron event emitter (used by REST handler and LLM tools to broadcast state). */
    emit: CronEventEmit;
    /** Set when coc-server keeps the timers; it asks through this. */
    frontTimers?: FrontChatTimers;
    /** Close owned resources. Call on server shutdown. */
    dispose: () => void;
}

export interface CronInfrastructureOptions {
    /** Root data directory (e.g. `~/.coc/`). */
    dataDir: string;
    /** Aggregate queue facade for follow-up execution. */
    queueFacade: TaskQueueManager;
    /** Process store instance (its SQLite database is shared). */
    store: ProcessStore;
    /** Emit cron change events (for WebSocket broadcasting). */
    emit: CronEventEmit;
    /** Resolve processId → workspaceId for multi-repo routing. */
    resolveWorkspaceId: (processId: string) => Promise<string | undefined>;
    /**
     * Run a wakeup's follow-up turn when its timer fires. Wired to the queue
     * bridge's `executeFollowUp` by the server. Required for durable wakeups.
     */
    executeFollowUp: WakeupExecuteFollowUp;
    /** Emit wakeup change events (for WebSocket broadcasting). Optional. */
    emitWakeup?: WakeupEventEmit;
    /** Shared background scheduler for cron ticks and wakeups. Defaults to a private one. */
    scheduler?: BackgroundScheduler;
}

// ============================================================================
// Factory
// ============================================================================

/**
 * Creates and wires up the cron infrastructure required by the execution
 * server. Active crons are re-armed from persisted `nextTickAt` so they
 * continue across server restarts.
 */
export async function createCronInfrastructure(options: CronInfrastructureOptions): Promise<CronInfrastructure> {
    const { queueFacade, store, emit, resolveWorkspaceId, executeFollowUp, emitWakeup } = options;

    const db = store.getDatabase();

    const cronStore: CronStore = new NativeCronStore<CronEntry>(db);
    const wakeupStore: WakeupStore = new NativeWakeupStore<WakeupEntry>(db);
    const messages = { processStore: store, queueManager: queueFacade, resolveWorkspaceId, executeFollowUp };

    let cronExecutor: CronTimers;
    let wakeupExecutor: WakeupTimers;
    let frontTimers: FrontChatTimers | undefined;
    let dispose: () => void;
    let prunedWakeups = 0;
    if (storeOwner('chat_timers') === 'server') {
        // coc-server prunes the rows and starts the clocks once this server is healthy.
        const front = new FrontChatTimers({ ...messages, crons: cronStore, wakeups: wakeupStore, emit, emitWakeup });
        ({ crons: cronExecutor, wakeups: wakeupExecutor } = front);
        frontTimers = front;
        dispose = () => front.crons.shutdownAll();
    } else {
        const scheduler = options.scheduler ?? new BackgroundScheduler();
        const crons = new CronExecutor({ ...messages, store: cronStore, scheduler, emit });
        // Restore active cron timers from the persisted nextTickAt values.
        crons.armAll();

        // Durable one-shot wakeups. Prune stale terminal rows, then re-arm all
        // pending wakeups from persisted `firesAt` (overdue ones fire immediately)
        // so a restart recovers them instead of dropping in-memory timers.
        const wakeups = new WakeupExecutor({
            ...messages,
            store: wakeupStore,
            scheduler,
            ...(emitWakeup ? { emit: emitWakeup } : {}),
        });
        prunedWakeups = wakeupStore.pruneTerminalBefore(
            new Date(Date.now() - WAKEUP_RETENTION_MS).toISOString(),
        );
        wakeups.armAll();
        [cronExecutor, wakeupExecutor] = [crons, wakeups];
        dispose = () => {
            crons.shutdownAll();
            scheduler.cancelPrefix(WAKEUP_TIMER_KEY_PREFIX);
        };
    }

    // Backfill workspaceId for legacy rows that lack it.
    const allCrons = cronStore.getAll();
    let backfilled = 0;
    for (const cron of allCrons) {
        if (cron.workspaceId == null) {
            try {
                const wsId = await resolveWorkspaceId(cron.processId);
                if (wsId) {
                    cron.workspaceId = wsId;
                    cronStore.update(cron);
                    backfilled++;
                }
            } catch { /* best-effort backfill */ }
        }
    }

    // Log startup state after timers have been restored.
    const activeCount = cronStore.getActive().length;
    const pausedCount = allCrons.filter(l => l.status === 'paused').length;
    const pendingWakeups = wakeupStore.getPending().length;
    if (activeCount > 0 || pausedCount > 0 || backfilled > 0 || pendingWakeups > 0 || prunedWakeups > 0) {
        const logger = getLogger();
        logger.info(
            LogCategory.AI,
            `[CronInfra] Loaded ${activeCount} active, ${pausedCount} paused cron(s), ${pendingWakeups} pending wakeup(s) from DB` +
            (backfilled > 0 ? `, backfilled workspaceId on ${backfilled} cron(s)` : '') +
            (prunedWakeups > 0 ? `, pruned ${prunedWakeups} stale wakeup(s)` : ''),
        );
    }

    return { cronStore, cronExecutor, wakeupStore, wakeupExecutor, emit, frontTimers, dispose };
}
