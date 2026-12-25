/**
 * The API trigger's fire endpoint, which outside callers hit with
 * `Authorization: Bearer <token>`. coc-server answers it (`rust/server/src/services/schedule_fires.rs`);
 * a call that comes through this server's gate, from a phone or another
 * computer, is passed on.
 */
import type * as http from 'http';
import { sendError } from '../core/api-handler';
import { getServerLogger } from '../logging/server-logger';
import type { Route } from '../types';
import type { FrontSchedules } from './front-schedules';

/** One byte more than coc-server takes, so that it refuses a larger body. */
const MAX_BODY_BYTES = 65 * 1024 + 1;

/** The start of the body, at most `MAX_BODY_BYTES`; the rest is read and dropped, so the answer reaches the caller. */
async function readStart(req: http.IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
        if (size < MAX_BODY_BYTES) {chunks.push(chunk);}
        size += chunk.length;
    }
    return Buffer.concat(chunks).subarray(0, MAX_BODY_BYTES).toString('utf-8');
}

export function registerScheduleRoutes(routes: Route[], schedules: Pick<FrontSchedules, 'fire'>): void {
    routes.push({
        method: 'POST',
        pattern: /^\/api\/workspaces\/([^/]+)\/schedules\/([^/]+)\/fire$/,
        handler: async (req, res, match) => {
            const body = await readStart(req);
            try {
                const answer = await schedules.fire({ path: match![0], authorization: req.headers.authorization, body });
                res.writeHead(answer.status, { 'Content-Type': 'application/json' }).end(answer.body);
            } catch (err) {
                getServerLogger().warn({ err }, 'coc-server did not take the fire of a schedule');
                sendError(res, 503, 'The schedules are not available');
            }
        },
    });
}
