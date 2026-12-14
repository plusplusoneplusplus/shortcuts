/**
 * HTTP API route for a chat's pinned turns. Pinning and archiving a turn go
 * over ChatService.UpdateMessage (processes/turn-actions-ops.ts).
 */

import { sendJSON, parseQueryParams } from '../core/api-handler';
import { handleAPIError, notFound } from '../errors';
import type { Route } from '../types';
import type { ConversationTurn, ProcessStore } from '@plusplusoneplusplus/forge';
import { readChatHistory } from './chat-history-read-model';

// ============================================================================
// Types
// ============================================================================

/** Narrow interface for the turn-action store methods. */
export interface TurnActionStore {
    getPinnedTurns(processId: string): ConversationTurn[];
    getProcess(id: string): Promise<{ id: string } | undefined>;
    getProcessHistory?: ProcessStore['getProcessHistory'];
}

// ============================================================================
// Route registration
// ============================================================================

export function registerTurnActionRoutes(routes: Route[], store: TurnActionStore): void {
    // GET /api/processes/:id/turns/pinned — get pinned turns for a process
    routes.push({
        method: 'GET',
        pattern: /^\/api\/processes\/([^/]+)\/turns\/pinned$/,
        handler: async (_req, res, match) => {
            let processId = decodeURIComponent(match![1]);
            const workspaceId = parseQueryParams(_req.url || '/').workspaceId;
            const proc = store.getProcessHistory
                ? (await readChatHistory({ getProcessHistory: store.getProcessHistory.bind(store) }, processId, workspaceId, { limit: 1 }))?.process
                : await store.getProcess(processId);
            if (!proc) return handleAPIError(res, notFound('Process'));
            processId = proc.id;

            const pinnedTurns = store.getPinnedTurns(processId);
            sendJSON(res, 200, { turns: pinnedTurns });
        },
    });
}
