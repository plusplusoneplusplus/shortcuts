/**
 * REST controls for a chat's pending usage-limit auto-retry.
 *
 * POST   /api/processes/:id/usage-limit-retry/now — fire the retry now
 * DELETE /api/processes/:id/usage-limit-retry     — cancel the retry
 *
 * Both answer 404 when the chat has no pending retry.
 */

import { sendJSON } from '../core/api-handler';
import type { Route } from '../types';
import type { UsageLimitRetryService } from './usage-limit-retry';

export function registerUsageLimitRetryRoutes(routes: Route[], service: Pick<UsageLimitRetryService, 'retryNow' | 'cancel'>): void {
    routes.push({
        method: 'POST',
        pattern: /^\/api\/processes\/([^/]+)\/usage-limit-retry\/now$/,
        handler: async (_req, res, match) => {
            const processId = decodeURIComponent(match![1]);
            const ok = await service.retryNow(processId);
            sendJSON(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'No pending usage-limit retry' });
        },
    });

    routes.push({
        method: 'DELETE',
        pattern: /^\/api\/processes\/([^/]+)\/usage-limit-retry$/,
        handler: async (_req, res, match) => {
            const processId = decodeURIComponent(match![1]);
            const ok = await service.cancel(processId);
            sendJSON(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'No pending usage-limit retry' });
        },
    });
}
