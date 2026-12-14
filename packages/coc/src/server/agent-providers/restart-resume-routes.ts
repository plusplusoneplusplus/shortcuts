/**
 * REST controls for a chat's pending restart resume.
 *
 * POST   /api/processes/:id/restart-resume/now — send the resume now
 * DELETE /api/processes/:id/restart-resume     — cancel the resume
 *
 * Both answer 404 when the chat has no pending resume.
 */

import { sendJSON } from '../core/api-handler';
import type { Route } from '../types';
import type { RestartResumeService } from './restart-resume';

export function registerRestartResumeRoutes(routes: Route[], service: Pick<RestartResumeService, 'resumeNow' | 'cancel'>): void {
    routes.push({
        method: 'POST',
        pattern: /^\/api\/processes\/([^/]+)\/restart-resume\/now$/,
        handler: async (_req, res, match) => {
            const ok = await service.resumeNow(decodeURIComponent(match![1]));
            sendJSON(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'No pending restart resume' });
        },
    });

    routes.push({
        method: 'DELETE',
        pattern: /^\/api\/processes\/([^/]+)\/restart-resume$/,
        handler: async (_req, res, match) => {
            const ok = await service.cancel(decodeURIComponent(match![1]));
            sendJSON(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'No pending restart resume' });
        },
    });
}
