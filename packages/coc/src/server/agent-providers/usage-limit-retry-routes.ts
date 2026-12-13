/**
 * REST control for a chat's pending usage-limit auto-retry (firing it now is ChatService.RetryNow).
 *
 * DELETE /api/processes/:id/usage-limit-retry     — cancel the retry
 *
 * It answers 404 when the chat has no pending retry.
 */

import { sendJSON } from '../core/api-handler';
import type { Route } from '../types';
import type { UsageLimitRetryService } from './usage-limit-retry';

export function registerUsageLimitRetryRoutes(routes: Route[], service: Pick<UsageLimitRetryService, 'cancel'>): void {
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
