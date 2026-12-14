/**
 * Queue task cancel route.
 *
 * DELETE /api/queue/:id — Cancel a task
 *
 * The queue reads and controls (pause, delays, markers, reorder, freeze,
 * admit, clear, history) moved to ChatService GetQueue / UpdateQueue /
 * UpdateChat over `queue/queue-ops.ts`.
 */

import { sendJSON, sendError } from '../core/api-handler';
import type { Route } from '../types';
import type { QueueRouteContext } from './queue-shared';

export function registerQueueControlRoutes(routes: Route[], ctx: QueueRouteContext): void {
    const { bridge } = ctx;

    // ------------------------------------------------------------------
    // DELETE /api/queue/:id — Cancel a task
    // ------------------------------------------------------------------
    routes.push({
        method: 'DELETE',
        pattern: /^\/api\/queue\/([^/]+)$/,
        handler: async (_req, res, match) => {
            const id = decodeURIComponent(match![1]);

            // Skip known sub-routes
            if (['history'].includes(id)) {
                return sendError(res, 404, 'Task not found');
            }

            // Try routing through QueueExecutor for proper slot release + SDK abort
            const executor = bridge.findExecutorForTask(id);
            if (executor) {
                executor.cancelTask(id);
                sendJSON(res, 200, { cancelled: true });
                return;
            }
            // Fallback: task may be queued but no executor bridge exists yet
            const mgr = bridge.findManagerForTask(id);
            const cancelled = mgr?.cancelTask(id) ?? false;
            if (!cancelled) {
                return sendError(res, 404, 'Task not found or not cancellable');
            }
            sendJSON(res, 200, { cancelled: true });
        },
    });
}
