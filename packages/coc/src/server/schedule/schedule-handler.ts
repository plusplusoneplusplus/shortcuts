/**
 * The one schedule REST route left: the API trigger's fire endpoint, which
 * outside callers hit with `Authorization: Bearer <token>`. Everything else is
 * AutomationService (rpc/automation-service.ts, schedule/schedule-extras.ts).
 */

import { sendJSON, sendError } from '../core/api-handler';
import { getErrorMessage } from '../shared/fs-utils';
import type { Route } from '../types';
import * as http from 'http';
import { ScheduleManager, ScheduleFireError } from './schedule-manager';
import { MAX_FIRE_TEXT_BYTES, bearerToken, verifyApiToken } from './schedule-fire';

/** Map a refused fire to its HTTP status. */
const FIRE_ERROR_STATUS: Record<ScheduleFireError['code'], number> = {
    'not-found': 404,
    inactive: 409,
    'rate-limited': 429,
    'queue-full': 429,
};

class BodyTooLargeError extends Error {}

/** Read a JSON body of at most `maxBytes`, rejecting larger ones early. */
function readBoundedJson(req: http.IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        req.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > maxBytes) {
                // Keep draining so the 413 reaches the caller; stop buffering.
                chunks.length = 0;
                reject(new BodyTooLargeError());
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (size > maxBytes) return;
            try {
                const raw = Buffer.concat(chunks).toString('utf-8').trim();
                const parsed = raw ? JSON.parse(raw) : {};
                resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {});
            } catch {
                reject(new Error('Invalid JSON'));
            }
        });
        req.on('error', reject);
    });
}

/** Optional run-specific text: a string, or absent. */
function parseFireText(body: Record<string, unknown>): { ok: true; text?: string } | { ok: false; error: string } {
    if (body.text === undefined || body.text === null) return { ok: true };
    if (typeof body.text !== 'string') return { ok: false, error: 'text must be a string' };
    if (Buffer.byteLength(body.text, 'utf8') > MAX_FIRE_TEXT_BYTES) {
        return { ok: false, error: `text is larger than ${MAX_FIRE_TEXT_BYTES} bytes` };
    }
    return { ok: true, text: body.text };
}

// ============================================================================
// Route Registration
// ============================================================================

/**
 * Register the API-trigger fire route on the given route table.
 *
 * @param getWorkspacePath - Optional callback to resolve a workspace root path
 *   from a repoId. Used to load repo-defined schedules from .github/schedules/.
 */
export function registerScheduleRoutes(
    routes: Route[],
    manager: ScheduleManager,
    getWorkspacePath?: (repoId: string) => Promise<string | undefined>,
): void {

    /** Lazily register workspace path with the manager on first request for a repo. */
    async function ensureWorkspaceLoaded(repoId: string): Promise<void> {
        if (!getWorkspacePath) return;
        const rootPath = await getWorkspacePath(repoId);
        if (rootPath) {
            await manager.registerWorkspacePath(repoId, rootPath);
        }
    }

    // ------------------------------------------------------------------
    // POST /api/workspaces/:id/schedules/:scheduleId/fire — API trigger
    // Header: Authorization: Bearer <token>. Body (optional): { text }.
    // The token is checked before the body is read.
    // ------------------------------------------------------------------
    routes.push({
        method: 'POST',
        pattern: /^\/api\/workspaces\/([^/]+)\/schedules\/([^/]+)\/fire$/,
        handler: async (req, res, match) => {
            const repoId = decodeURIComponent(match![1]);
            const scheduleId = decodeURIComponent(match![2]);

            await ensureWorkspaceLoaded(repoId);
            const schedule = manager.getSchedule(repoId, scheduleId);
            if (!verifyApiToken(schedule?.api, bearerToken(req.headers.authorization))) {
                return sendError(res, 401, 'Invalid or missing API token');
            }

            let body: Record<string, unknown>;
            try {
                body = await readBoundedJson(req, MAX_FIRE_TEXT_BYTES + 1024);
            } catch (err) {
                if (err instanceof BodyTooLargeError) return sendError(res, 413, 'Request body too large');
                return sendError(res, 400, 'Invalid JSON');
            }
            const text = parseFireText(body);
            if (!text.ok) return sendError(res, 400, text.error);

            try {
                const result = await manager.fire(repoId, scheduleId, text.text);
                if (result.status === 'queued') {
                    return sendJSON(res, 202, { status: 'queued', position: result.position });
                }
                sendJSON(res, 202, {
                    status: 'started',
                    runId: result.run.id,
                    processId: result.run.processId ?? null,
                });
            } catch (err) {
                if (err instanceof ScheduleFireError) return sendError(res, FIRE_ERROR_STATUS[err.code], err.message);
                return sendError(res, 500, getErrorMessage(err, 'Failed to fire schedule'));
            }
        },
    });
}
