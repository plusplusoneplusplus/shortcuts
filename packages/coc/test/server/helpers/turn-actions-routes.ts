/**
 * The old per-turn REST routes (turn pin/archive, rewind, ask-user-response)
 * re-exposed over the turn-actions ops, for server suites written against that
 * wire. Production serves these over ChatService (UpdateMessage, DeleteMessage,
 * AnswerQuestion with batch_id).
 */

import type { Route } from '../../../src/server/types';
import { sendJSON } from '../../../src/server/core/api-handler';
import { parseBodyOrReject } from '../../../src/server/shared/handler-utils';
import { handleAPIError, missingFields } from '../../../src/server/errors';
import { createTurnActions, type AskUserAnswerRequest, type TurnActionsDeps } from '../../../src/server/processes/turn-actions-ops';

export function registerTurnActionTestRoutes(routes: Route[], deps: TurnActionsDeps): void {
    const ops = createTurnActions(deps);
    const run = (res: Parameters<Route['handler']>[1], work: () => Promise<unknown>) =>
        work().then(body => sendJSON(res, 200, body), error => handleAPIError(res, error));

    routes.push({
        method: 'PATCH',
        pattern: /^\/api\/processes\/([^/]+)\/turns\/(\d+)\/pin$/,
        handler: async (req, res, match) => {
            const body = await parseBodyOrReject(req, res);
            if (body === null) {return;}
            const id = decodeURIComponent(match![1]);
            const turnIndex = parseInt(match![2], 10);
            const pinned = (body as { pinned?: unknown }).pinned !== false;
            await run(res, async () => ({ id, turnIndex, ...(await ops.setPinned(id, turnIndex, pinned)), ...(pinned ? { archived: false } : {}) }));
        },
    });
    routes.push({
        method: 'PATCH',
        pattern: /^\/api\/processes\/([^/]+)\/turns\/(\d+)\/archive$/,
        handler: async (req, res, match) => {
            const body = await parseBodyOrReject(req, res);
            if (body === null) {return;}
            const id = decodeURIComponent(match![1]);
            const turnIndex = parseInt(match![2], 10);
            const archived = (body as { archived?: unknown }).archived !== false;
            await run(res, async () => { await ops.setArchived(id, turnIndex, archived); return { id, turnIndex, archived }; });
        },
    });
    routes.push({
        method: 'POST',
        pattern: /^\/api\/processes\/([^/]+)\/turns\/(\d+)\/rewind$/,
        handler: async (_req, res, match) => {
            await run(res, () => ops.rewind(decodeURIComponent(match![1]), parseInt(match![2], 10)));
        },
    });
    routes.push({
        method: 'POST',
        pattern: /^\/api\/processes\/([^/]+)\/ask-user-response$/,
        handler: async (req, res, match) => {
            const body = await parseBodyOrReject(req, res) as { batchId?: unknown; answers?: unknown } | null;
            if (body === null) {return;}
            await run(res, async () => {
                if (!Array.isArray(body.answers)) {throw missingFields(['answers']);}
                await ops.answerQuestions(decodeURIComponent(match![1]), typeof body.batchId === 'string' ? body.batchId : '', body.answers as AskUserAnswerRequest[]);
                return { ok: true };
            });
        },
    });
}
