/**
 * Commit -> chat bindings over REST, on the same ops as GitService
 * (`../git/commit-chat-ops.ts`). Workspace-scoped under `/api/workspaces/:id/...`.
 */

import { sendJSON } from '../core/api-handler';
import { handleAPIError, notFound } from '../errors';
import { resolveWorkspaceOrFail, parseBodyOrReject } from '../shared/handler-utils';
import type { ApiRouteContext } from './api-shared';
import { createCommitChatOps } from '../git/commit-chat-ops';

export function registerCommitChatRoutes(ctx: ApiRouteContext): void {
    const { routes, store, db } = ctx;
    const ops = createCommitChatOps({ store, db: db! });

    // POST /api/workspaces/:id/commit-chat-bindings/:hash/fresh — Archive current chat and clear binding
    routes.push({
        method: 'POST',
        pattern: /^\/api\/workspaces\/([^/]+)\/commit-chat-bindings\/([a-f0-9]{4,40})\/fresh$/,
        handler: async (_req, res, match) => {
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;
            const hash = match![2];
            try {
                const archivedTaskId = await ops.fresh(ws.id, hash);
                sendJSON(res, 200, { commitHash: hash, archivedTaskId });
            } catch (error) {
                handleAPIError(res, error);
            }
        },
    });

    // POST /api/workspaces/:id/commit-chat-bindings/rebind — Re-map binding (before /:hash routes).
    routes.push({
        method: 'POST',
        pattern: /^\/api\/workspaces\/([^/]+)\/commit-chat-bindings\/rebind$/,
        handler: async (req, res, match) => {
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;
            const body = await parseBodyOrReject(req, res);
            if (body === null) return;
            try {
                const taskId = await ops.rebind(ws.id, body.oldHash, body.newHash);
                sendJSON(res, 200, { oldHash: body.oldHash, newHash: body.newHash, taskId });
            } catch (error) {
                handleAPIError(res, error);
            }
        },
    });

    // GET /api/workspaces/:id/commit-chat-bindings — List all bindings
    routes.push({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/commit-chat-bindings$/,
        handler: async (_req, res, match) => {
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;
            sendJSON(res, 200, { bindings: ops.list(ws.id) });
        },
    });

    // GET /api/workspaces/:id/commit-chat-bindings/:hash — Get single binding
    routes.push({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/commit-chat-bindings\/([a-f0-9]{4,40})$/,
        handler: async (_req, res, match) => {
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;
            const hash = match![2];
            const taskId = ops.get(ws.id, hash);
            if (!taskId) return handleAPIError(res, notFound('Binding'));
            sendJSON(res, 200, { commitHash: hash, taskId });
        },
    });

    // POST /api/workspaces/:id/commit-chat-bindings — Create binding
    routes.push({
        method: 'POST',
        pattern: /^\/api\/workspaces\/([^/]+)\/commit-chat-bindings$/,
        handler: async (req, res, match) => {
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;
            const body = await parseBodyOrReject(req, res);
            if (body === null) return;
            try {
                ops.bind(ws.id, body.commitHash, body.taskId);
                sendJSON(res, 201, { commitHash: body.commitHash, taskId: body.taskId });
            } catch (error) {
                handleAPIError(res, error);
            }
        },
    });

    // DELETE /api/workspaces/:id/commit-chat-bindings/:hash — Remove binding
    routes.push({
        method: 'DELETE',
        pattern: /^\/api\/workspaces\/([^/]+)\/commit-chat-bindings\/([a-f0-9]{4,40})$/,
        handler: async (_req, res, match) => {
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;
            ops.unbind(ws.id, match![2]);
            res.writeHead(204);
            res.end();
        },
    });
}
