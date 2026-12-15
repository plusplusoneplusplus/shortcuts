/**
 * Full data export and import as file transfers. Import only takes an
 * `application/json` body, so a cross-site page can't send one without a CORS
 * preflight (which only loopback origins pass); it broadcasts a WebSocket
 * event on success. Stats and wipe are ServerService (/rpc). The dashboard
 * previews an export file itself before uploading it.
 */

import * as url from 'url';
import { parseBody, sendJSON } from '../core/api-handler';
import { APIError, badRequest, handleAPIError, invalidJSON } from '../errors';
import { exportAllData } from '../storage/data-exporter';
import { importData } from '../storage/data-importer';
import type { CoCExportPayload, ImportMode } from '../storage/export-import-types';
import { validateExportPayload } from '../storage/export-import-types';
import type { Route } from '../types';
import type { AdminDataOps } from './admin-data-ops';
import type { AdminRouteOptions } from './admin-route-types';

export function registerDataRoutes(routes: Route[], options: AdminRouteOptions, ops: AdminDataOps): void {
    const { store, dataDir, configFunctions } = options;
    const { wiper, broadcast } = ops;

    // ------------------------------------------------------------------
    // GET /api/admin/export — Download full export as JSON attachment
    // ------------------------------------------------------------------
    routes.push({
        method: 'GET',
        pattern: '/api/admin/export',
        handler: async (_req, res) => {
            const payload = await exportAllData({ store, dataDir, loadConfigFile: configFunctions?.loadConfigFile });
            const body = JSON.stringify(payload);

            // Build filename with current timestamp (colons replaced for FS safety)
            const ts = new Date().toISOString().replace(/:/g, '-').replace(/\.\d{3}Z$/, '');
            const filename = `coc-export-${ts}.json`;

            res.writeHead(200, {
                'Content-Type': 'application/json; charset=utf-8',
                'Content-Disposition': `attachment; filename="${filename}"`,
                'Content-Length': Buffer.byteLength(body),
            });
            res.end(body);
        },
    });

    // ------------------------------------------------------------------
    // POST /api/admin/import?mode=replace|merge — Execute an import
    // ------------------------------------------------------------------
    routes.push({
        method: 'POST',
        pattern: '/api/admin/import',
        handler: async (req, res) => {
            const parsed = url.parse(req.url || '/', true);
            const mode: ImportMode = parsed.query.mode === 'merge' ? 'merge' : 'replace';

            // A JSON content type can't be sent cross-site without a preflight.
            const contentType = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
            if (contentType !== 'application/json') {
                return handleAPIError(res, new APIError(415, 'Import takes an application/json body', 'UNSUPPORTED_MEDIA_TYPE'));
            }

            let body: unknown;
            try {
                body = await parseBody(req);
            } catch {
                return handleAPIError(res, invalidJSON());
            }

            const validation = validateExportPayload(body);
            if (!validation.valid) {
                return handleAPIError(res, badRequest(`Invalid payload: ${validation.error}`));
            }

            const payload = body as CoCExportPayload;

            // Rehydrate Date fields lost during JSON round-trip
            for (const proc of payload.processes) {
                if (typeof proc.startTime === 'string') { proc.startTime = new Date(proc.startTime); }
                if (typeof proc.endTime === 'string') { proc.endTime = new Date(proc.endTime); }
            }

            const result = await importData(payload, {
                store,
                dataDir,
                mode,
                wiper,
                getQueueManager: options.getQueueManager,
                getQueuePersistence: options.getQueuePersistence,
            });

            // Broadcast import event to all WebSocket clients
            broadcast({ type: 'data-imported', timestamp: Date.now(), mode });

            sendJSON(res, 200, result);
        },
    });
}
