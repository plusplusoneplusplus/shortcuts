/**
 * Server data and lifecycle operations behind AdminService (and the export /
 * import REST routes, which share the wiper): data stats, wipe, restart.
 */

import * as fs from 'fs';
import * as path from 'path';
import { DataWiper, type WipeResult } from '../storage/data-wiper';
import type { AdminRouteOptions } from './admin-route-types';

export interface AdminDataStats {
    /** What a wipe would delete now. */
    wipe: WipeResult;
    backend: 'sqlite';
    /** The database file, when it exists. */
    dbPath?: string;
}

export interface AdminDataOps {
    readonly wiper: DataWiper;
    stats(): Promise<AdminDataStats>;
    /** Deletes all runtime data and tells connected dashboards. */
    wipe(): Promise<WipeResult>;
    /** Exits with the restart code shortly after the caller has answered. */
    restart(): void;
    /** Broadcasts an admin data event to every WebSocket client. */
    broadcast(event: Record<string, unknown>): void;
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
        async stats() {
            const wipe = await wiper.getDryRunSummary();
            const dbPath = path.join(dataDir, 'processes.db');
            const exists = await fs.promises.access(dbPath).then(() => true, () => false);
            return { wipe, backend: 'sqlite', ...(exists ? { dbPath } : {}) };
        },
        async wipe() {
            const result = await wiper.wipeData();
            broadcast({ type: 'data-wiped', timestamp: Date.now() });
            return result;
        },
        restart() {
            const exitCode = options.restartExitCode ?? 75;
            // Give the answer time to flush, then exit with the restart code.
            setTimeout(() => process.exit(exitCode), 200);
        },
    };
}
