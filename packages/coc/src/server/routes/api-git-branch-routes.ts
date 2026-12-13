/**
 * Branch and repo-state reads, the git op job feed, patch export/apply and the
 * AI reorder. Every other git write (branches, sync, stash, reset, cherry-pick,
 * amend, reword, drop, continue/abort) is `GitService.Run` (`../rpc/git-service.ts`).
 * - `GitOperationRunner` owns background-job lifecycle, cache invalidation, and broadcasts
 * - `GitPatchTransferService` owns patch export/apply and provenance metadata
 * - `GitRebaseReorderService` owns the queue-backed AI reorder operation
 */

import { BranchService } from '@plusplusoneplusplus/forge';
import { sendJSON } from '../core/api-handler';
import { handleAPIError, notFound } from '../errors';
import { GitOperationRunner } from '../git/git-operation-runner';
import { GitPatchTransferService } from '../git/git-patch-transfer-service';
import { GitRebaseReorderService } from '../git/git-rebase-reorder-service';
import { resolveWorkspaceOrFail, parseBodyOrReject } from '../shared/handler-utils';
import type { ApiRouteContext } from './api-shared';
import { createRoute, asString, asInt } from './route-utils';

export function registerGitBranchRoutes(ctx: ApiRouteContext): void {
    const { routes, store, getWsServer, gitOpsStore, bridge } = ctx;
    const branchService = new BranchService();
    const runner = new GitOperationRunner({ gitOpsStore, getWsServer });
    const patchTransfer = new GitPatchTransferService({ branchService, store, runner });
    const rebaseReorder = new GitRebaseReorderService({ runner, bridge });

    // GET /api/workspaces/:id/git/branches — List branches with pagination
    routes.push(createRoute({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/git\/branches$/,
        parseQuery: (q) => ({
            type: asString(q.type, 'all'),
            limit: asInt(q.limit, 100, 500),
            offset: asInt(q.offset, 0),
            search: asString(q.search),
        }),
        handler: async ({ query, match, res }) => {
            const ws = await resolveWorkspaceOrFail(store, match, res);
            if (!ws) return;
            const { type, limit, offset, search: searchPattern } = query;
            const options = { limit, offset, searchPattern };
            if (type === 'local') {
                return { local: await branchService.getLocalBranchesPaginated(ws.rootPath, options) };
            } else if (type === 'remote') {
                return { remote: await branchService.getRemoteBranchesPaginated(ws.rootPath, options) };
            } else {
                const [local, remote] = await Promise.all([
                    branchService.getLocalBranchesPaginated(ws.rootPath, options),
                    branchService.getRemoteBranchesPaginated(ws.rootPath, options),
                ]);
                return { local, remote };
            }
        },
    }));

    // GET /api/workspaces/:id/git/branch-status — Current branch status
    routes.push(createRoute({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/git\/branch-status$/,
        handler: async ({ match, res }) => {
            const ws = await resolveWorkspaceOrFail(store, match, res);
            if (!ws) return;
            // One status read for the whole response: `getRepositoryStatus`
            // already runs `git status`, and `getBranchStatus` takes the dirty
            // flag as a parameter precisely so the caller does not spawn a
            // second one.
            const repositoryStatus = await branchService.getRepositoryStatus(ws.rootPath);
            return branchService.getBranchStatus(ws.rootPath, repositoryStatus?.dirty ?? false);
        },
    }));

    // GET /api/workspaces/:id/git/ops/latest — Most recent git op job (supports ?op=pull)
    routes.push(createRoute({
        pattern: /^\/api\/workspaces\/([^/]+)\/git\/ops\/latest$/,
        parseQuery: (q) => ({ op: asString(q.op) as any }),
        handler: async ({ query, match, res }) => {
            const id = decodeURIComponent(match[1]);
            const job = await gitOpsStore.getLatest(id, query.op);
            if (!job) { sendJSON(res, 200, null); return; }
            return job;
        },
    }));

    // GET /api/workspaces/:id/git/ops/:jobId — Specific git op job by ID
    routes.push(createRoute({
        pattern: /^\/api\/workspaces\/([^/]+)\/git\/ops\/([^/]+)$/,
        handler: async ({ match, res }) => {
            const wsId = decodeURIComponent(match[1]);
            const jobId = decodeURIComponent(match[2]);
            const job = await gitOpsStore.getById(wsId, jobId);
            if (!job) return void handleAPIError(res, notFound('Git operation'));
            return job;
        },
    }));

    // POST /api/workspaces/:id/git/patch/export — Export commit(s) as a format-patch payload
    routes.push(createRoute({
        method: 'POST',
        pattern: /^\/api\/workspaces\/([^/]+)\/git\/patch\/export$/,
        handler: async ({ match, res, req }) => {
            const ws = await resolveWorkspaceOrFail(store, match, res);
            if (!ws) return;
            const body = await parseBodyOrReject(req, res);
            if (body === null) return;
            return patchTransfer.exportPatch(ws, body);
        },
    }));

    // POST /api/workspaces/:id/git/patch/apply — Apply a format-patch payload to the target workspace
    routes.push(createRoute({
        method: 'POST',
        pattern: /^\/api\/workspaces\/([^/]+)\/git\/patch\/apply$/,
        handler: async ({ match, res, req }) => {
            const ws = await resolveWorkspaceOrFail(store, match, res);
            if (!ws) return;
            const body = await parseBodyOrReject(req, res);
            if (body === null) return;
            const { status, payload } = await patchTransfer.applyPatch(ws, body);
            if (status === 200) return payload;
            sendJSON(res, status, payload);
        },
    }));

    // GET /api/workspaces/:id/git/repo-state — Detect in-progress operations
    routes.push(createRoute({
        pattern: /^\/api\/workspaces\/([^/]+)\/git\/repo-state$/,
        handler: async ({ match, res }) => {
            const ws = await resolveWorkspaceOrFail(store, match, res);
            if (!ws) return;
            return await branchService.getRepoState(ws.rootPath);
        },
    }));

    // POST /api/workspaces/:id/git/rebase-reorder — AI-driven interactive reorder via the queue
    routes.push(createRoute({
        method: 'POST',
        pattern: /^\/api\/workspaces\/([^/]+)\/git\/rebase-reorder$/,
        statusCode: 202,
        handler: async ({ match, res, req }) => {
            const ws = await resolveWorkspaceOrFail(store, match, res);
            if (!ws) return;
            const body = await parseBodyOrReject(req, res);
            if (body === null) return;
            return rebaseReorder.start(ws, body.commits);
        },
    }));
}
