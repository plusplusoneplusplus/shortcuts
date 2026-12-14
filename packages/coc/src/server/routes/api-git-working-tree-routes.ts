/**
 * Working-tree reads: the change list, AI commit message, per-file diffs and
 * both full-text sides of a working-tree file. Staging, discarding, reverting
 * and committing are `GitService.Run` (`../rpc/git-service.ts`).
 */

import { WorkingTreeService } from '@plusplusoneplusplus/forge';
import { gitReadOps } from '../git/git-read-ops';
import { resolveWorkspaceOrFail, parseBodyOrReject } from '../shared/handler-utils';
import { generateCommitMessage } from '../git/commit-message-generator';
import { resolveDefaultModel } from '../preferences/repository';
import { sendJSON } from '../core/api-handler';
import type { ApiRouteContext } from './api-shared';
import { createLocalPatchRoute } from './api-shared';
import { createRoute, asBool } from './route-utils';

export function registerGitWorkingTreeRoutes(ctx: ApiRouteContext): void {
    const { routes, store, dataDir } = ctx;
    const workingTreeService = new WorkingTreeService();
    const ops = gitReadOps();

    routes.push(createRoute({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/git\/changes$/,
        handler: async ({ res, match, query }) => {
            const ws = await resolveWorkspaceOrFail(store, match, res);
            if (!ws) return;
            return ops.changes(ws, { refresh: asBool(query.refresh) });
        },
    }));

    // POST /api/workspaces/:id/git/commit-message/generate — AI commit message for
    // what a commit would take now: staged files if any are staged, else everything.
    routes.push(createRoute({
        method: 'POST',
        pattern: /^\/api\/workspaces\/([^/]+)\/git\/commit-message\/generate$/,
        handler: async ({ req, res, match }) => {
            const ws = await resolveWorkspaceOrFail(store, match, res);
            if (!ws) return;
            const body = await parseBodyOrReject(req, res);
            if (body === null) return;

            const context = await workingTreeService.getCommitContext(ws.rootPath);
            const summary = { mode: context.mode, fileCount: context.files.length };
            if (context.files.length === 0) {
                return void sendJSON(res, 400, { error: 'Nothing to commit', ...summary });
            }
            // Model: explicit request model > per-repo quickAsk/default model > CLI default.
            const model = (typeof body.model === 'string' && body.model.trim())
                || (dataDir ? resolveDefaultModel(dataDir, ws.id, 'quickAsk') : undefined);
            const result = await generateCommitMessage(ws.rootPath, context, { model });
            if (!result.success) {
                return void sendJSON(res, result.unavailable ? 503 : 502, { error: result.error, ...summary });
            }
            return { message: result.message, ...summary };
        },
    }));

    // GET /api/workspaces/:id/git/changes/files/*/diff — Per-file working-tree diff
    routes.push(createLocalPatchRoute({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/git\/changes\/files\/(.+)\/diff$/,
        parseQuery: (q) => ({ stage: q.stage as string | undefined, full: asBool(q.full) }),
        handler: async ({ res, match, query, signal }) => {
            const ws = await resolveWorkspaceOrFail(store, match, res);
            if (!ws) return;
            return ops.workingTreeFileDiff(ws, decodeURIComponent(match[2]), query, signal);
        },
    }));

    // GET /api/workspaces/:id/git/changes/files/*/content?stage=staged|unstaged|untracked
    // Both full-text sides of one working-tree file. A staged rename reads its
    // base from the original path; the caller always passes the new path.
    routes.push(createRoute({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/git\/changes\/files\/(.+)\/content$/,
        parseQuery: (q) => ({ stage: q.stage as string | undefined }),
        handler: async ({ res, match, query }) => {
            const ws = await resolveWorkspaceOrFail(store, match, res);
            if (!ws) return;
            return ops.workingTreeFileContent(ws, decodeURIComponent(match[2]), query.stage);
        },
    }));
}
