/**
 * Storage backend status route.
 */

import * as fs from 'fs';
import * as path from 'path';
import { sendJSON } from '../core/api-handler';
import { handleAPIError } from '../errors';
import type { Route } from '../types';
import type { AdminRouteOptions } from './admin-route-types';

export function registerStorageRoutes(routes: Route[], options: AdminRouteOptions): void {
    const { store, dataDir } = options;

    // ------------------------------------------------------------------
    // GET /api/admin/storage/status — Current storage backend info
    // ------------------------------------------------------------------
    routes.push({
        method: 'GET',
        pattern: '/api/admin/storage/status',
        handler: async (_req, res) => {
            try {
                const [workspaces, processCount] = await Promise.all([
                    store.getWorkspaces(),
                    store.getProcessCount(),
                ]);

                const dbPath = path.join(dataDir, 'processes.db');
                const dbExists = fs.existsSync(dbPath);

                const result: Record<string, unknown> = {
                    backend: 'sqlite',
                    stats: {
                        processes: processCount,
                        workspaces: workspaces.length,
                    },
                };

                if (dbExists) {
                    result.dbPath = dbPath;
                }

                sendJSON(res, 200, result);
            } catch (err) {
                handleAPIError(res, err);
            }
        },
    });
}
