/**
 * Git worktree management routes (AC-06 cleanup UI backend).
 *
 * Workspace-scoped, following the `/api/workspaces/:id/...` pattern:
 *
 *   GET  /api/workspaces/:workspaceId/worktrees
 *        — list the CoC-created worktree records for a workspace (newest first).
 *   POST /api/workspaces/:workspaceId/worktrees/:id/cleanup
 *        — remove a CoC-created worktree checkout via `git worktree remove`
 *          (never `--force`) and mark the record `cleaned`.
 *
 * Cleanup only ever touches CoC-created worktrees recorded in the metadata
 * store; it never deletes the generated branch, is refused while a linked
 * task/session is still running, and surfaces the raw Git error (leaving the
 * record intact) when Git refuses removal — e.g. a dirty worktree. There is no
 * force/discard path.
 */

import { sendJSON, sendError } from '../core/api-handler';
import { APIError } from '../errors';
import type { Route } from '../types';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { createWorktreeOps } from '../worktree/worktree-ops';

export interface WorktreeRouteContext {
    /** Process store — resolves the workspace's local checkout + linked run status. */
    store?: ProcessStore;
    /** Repo-scoped data root (`~/.coc` or override). Home of the worktree records. */
    dataDir?: string;
    /** Whether the opt-in Git worktree execution feature flag is enabled on this server. */
    getGitWorktreeExecutionEnabled?: () => boolean;
}

export function registerWorktreeRoutes(routes: Route[], ctx: WorktreeRouteContext): void {
    const ops = createWorktreeOps(ctx);

    // GET /api/workspaces/:workspaceId/worktrees — newest first; empty while the flag is off.
    routes.push({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/worktrees$/,
        handler: async (_req, res, match) => {
            const workspaceId = match?.[1] ? decodeURIComponent(match[1]) : undefined;
            if (!workspaceId) return sendError(res, 400, 'Missing workspace ID');
            sendJSON(res, 200, { worktrees: await ops.list(workspaceId) });
        },
    });

    // POST /api/workspaces/:workspaceId/worktrees/:id/cleanup — `git worktree remove`, never --force.
    routes.push({
        method: 'POST',
        pattern: /^\/api\/workspaces\/([^/]+)\/worktrees\/([^/]+)\/cleanup$/,
        handler: async (_req, res, match) => {
            const workspaceId = match?.[1] ? decodeURIComponent(match[1]) : undefined;
            const id = match?.[2] ? decodeURIComponent(match[2]) : undefined;
            if (!workspaceId) return sendError(res, 400, 'Missing workspace ID');
            if (!id) return sendError(res, 400, 'Missing worktree ID');
            try {
                sendJSON(res, 200, await ops.remove(workspaceId, id));
            } catch (err) {
                if (err instanceof APIError) return sendError(res, err.statusCode, err.message);
                throw err;
            }
        },
    });
}
