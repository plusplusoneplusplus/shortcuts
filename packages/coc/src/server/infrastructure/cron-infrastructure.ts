/** The crons and wake-ups of the execution server: their stores, and coc-server's timers for them. */

import type { TaskQueueManager, ProcessStore } from '@plusplusoneplusplus/forge';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import { NativeCronStore, NativeWakeupStore } from '@plusplusoneplusplus/coc-native';
import type { CronEntry, CronEventEmit, CronStore, CronTimers } from '../cron/cron-types';
import { FrontChatTimers } from '../cron/front-chat-timers';
import type { WakeupExecuteFollowUp } from '../cron/wakeup-message';
import type { WakeupEntry, WakeupEventEmit, WakeupStore, WakeupTimers } from '../cron/wakeup-types';

// ============================================================================
// Types
// ============================================================================

export interface CronInfrastructure {
    cronStore: CronStore;
    cronExecutor: CronTimers;
    /** Durable one-shot wakeup persistence. */
    wakeupStore: WakeupStore;
    /** The clocks of the wakeups. */
    wakeupExecutor: WakeupTimers;
    /** Cron event emitter (used by REST handler and LLM tools to broadcast state). */
    emit: CronEventEmit;
    /** What coc-server asks when a timer is due. */
    frontTimers: FrontChatTimers;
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
}

// ============================================================================
// Factory
// ============================================================================

/**
 * Creates and wires up the cron infrastructure required by the execution
 * server. coc-server starts the clocks from the rows, so they go on across restarts.
 */
export async function createCronInfrastructure(options: CronInfrastructureOptions): Promise<CronInfrastructure> {
    const { queueFacade, store, emit, resolveWorkspaceId, executeFollowUp, emitWakeup } = options;

    const db = store.getDatabase();

    const cronStore: CronStore = new NativeCronStore<CronEntry>(db);
    const wakeupStore: WakeupStore = new NativeWakeupStore<WakeupEntry>(db);
    const messages = { processStore: store, queueManager: queueFacade, resolveWorkspaceId, executeFollowUp };

    // coc-server prunes the rows and starts the clocks once this server is healthy.
    const frontTimers = new FrontChatTimers({ ...messages, crons: cronStore, wakeups: wakeupStore, emit, emitWakeup });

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
    if (activeCount > 0 || pausedCount > 0 || backfilled > 0 || pendingWakeups > 0) {
        const logger = getLogger();
        logger.info(
            LogCategory.AI,
            `[CronInfra] Loaded ${activeCount} active, ${pausedCount} paused cron(s), ${pendingWakeups} pending wakeup(s) from DB` +
            (backfilled > 0 ? `, backfilled workspaceId on ${backfilled} cron(s)` : ''),
        );
    }

    return { cronStore, cronExecutor: frontTimers.crons, wakeupStore, wakeupExecutor: frontTimers.wakeups, emit, frontTimers };
}
