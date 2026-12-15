/**
 * Serves the chat message ops (ChatService SendMessage and UpdateChat "note")
 * at their former REST paths, for route tests that drive a follow-up or a
 * note retarget over HTTP. Production calls the ops directly from ChatService.
 */
import { sendJSON, parseQueryParams } from '../../../src/server/core/api-handler';
import { handleAPIError } from '../../../src/server/errors';
import { parseBodyOrReject } from '../../../src/server/shared/handler-utils';
import { createChatMessageOps, type ChatMessageOpsContext } from '../../../src/server/processes/chat-message-ops';
import type { Route } from '../../../src/server/types';

export function registerChatMessageTestRoutes(routes: Route[], ctx: ChatMessageOpsContext): void {
    const ops = createChatMessageOps(ctx);
    const serve = (kind: 'note' | 'message', status: number, run: typeof ops.sendMessage | typeof ops.retargetNote): Route => ({
        method: 'POST',
        pattern: new RegExp(`^\\/api\\/processes\\/([^/]+)\\/${kind}$`),
        handler: async (req, res, match) => {
            const body = await parseBodyOrReject(req, res);
            if (body === null) {return;}
            try {
                const workspaceId = parseQueryParams(req.url || '/').workspaceId as string | undefined;
                sendJSON(res, status, await run(decodeURIComponent(match![1]), body, workspaceId));
            } catch (error) {
                handleAPIError(res, error);
            }
        },
    });
    routes.push(serve('note', 200, ops.retargetNote), serve('message', 202, ops.sendMessage));
}
