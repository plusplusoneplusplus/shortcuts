/**
 * This server's part of an import, a wipe and a restart (`admin-front.ts`), and
 * the wiper of the export / import REST routes.
 */

import { DataWiper } from '../storage/data-wiper';
import { getLiveServeLoopPid } from './serve-loop-pid';
import { recordRestartIntent } from '@plusplusoneplusplus/coc-native';
import type { AdminRouteOptions } from './admin-route-types';

export interface AdminDataOps {
    readonly wiper: DataWiper;
    /** Asks the serve loop to build and restart, or exits with the restart code shortly after the caller has answered. */
    restart(): void;
    /** Broadcasts an admin data event to every WebSocket client. */
    broadcast(event: Record<string, unknown>): void;
    /** What an import or wipe that `coc-server` runs needs done here (`admin-front.ts`). */
    readonly importSteps: {
        /** Closes the canvases, which stay closed until the returned function is called. */
        closeCanvases(): Promise<(() => Promise<void>) | undefined>;
        /** Resolves once the empty queue is stored. */
        resetQueue(): Promise<void>;
        /** Reads the stored queue again. */
        restoreQueue(): void;
    };
}

export function createAdminDataOps(options: AdminRouteOptions): AdminDataOps {
    const { store, dataDir, getWsServer } = options;
    const wiper = new DataWiper(dataDir, store, options.beforeDataWipe);
    const broadcast = (event: Record<string, unknown>): void => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        getWsServer?.()?.broadcastProcessEvent(event as any);
    };
    return {
        wiper,
        broadcast,
        importSteps: {
            closeCanvases: async () => (await options.beforeDataWipe?.()) ?? undefined,
            async resetQueue() {
                options.getQueueManager?.()?.reset();
                await options.getQueuePersistence?.()?.stored?.();
            },
            restoreQueue() { options.getQueuePersistence?.()?.restore(); },
        },
        restart() {
            // Under coc-serve-loop.sh: let the loop build first and stop this server only
            // once the build works. If the build fails this server keeps running.
            // Only while the parent is unchanged: the loop, or coc-server in front of it.
            const loopPid = getLiveServeLoopPid();
            if (loopPid !== undefined) {
                try {
                    process.kill(loopPid, 'SIGUSR1');
                    return;
                } catch {
                    // The loop is gone: fall back to exiting with the restart code.
                }
            }
            const exitCode = options.restartExitCode ?? 75;
            // Before anything stops: the runs this restart cuts off resume after startup.
            const intent = recordRestartIntent(dataDir, options.getQueueManager?.(), 'restart', Date.now(), options.getLiveTurns);
            if (intent?.runs.length) {
                process.stderr.write(`[Admin] Restart requested with ${intent.runs.length} run(s) in flight; they resume after startup\n`);
            }
            // Give the answer time to flush, then exit with the restart code.
            setTimeout(() => process.exit(exitCode), 200);
        },
    };
}
