/**
 * Endpoints for listing commits, viewing commit details, files changed,
 * diffs, per-file diffs, and file content at a given commit. The reads live
 * in `git/git-read-ops.ts`, shared with GitService.
 */

import { gitReadOps } from '../git/git-read-ops';
import { resolveWorkspaceOrFail } from '../shared/handler-utils';
import type { ApiRouteContext } from './api-shared';
import { createLocalPatchRoute } from './api-shared';
import { createRoute, asString, asInt, asBool } from './route-utils';

export function registerGitCommitRoutes(ctx: ApiRouteContext): void {
    const { routes, store } = ctx;
    const ops = gitReadOps();

    // GET /api/workspaces/:id/git/commits — List commits with pagination
    routes.push(createRoute({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/git\/commits$/,
        parseQuery: (q) => ({
            limit: Math.min(Math.max(asInt(q.limit, 50), 1), 200),
            skip: Math.max(asInt(q.skip, 0), 0),
            refresh: asBool(q.refresh),
            search: asString(q.search, '').trim(),
        }),
        handler: async ({ res, match, query }) => {
            const ws = await resolveWorkspaceOrFail(store, match, res);
            if (!ws) return;
            return ops.listCommits(ws, query);
        },
    }));

    // GET /api/workspaces/:id/git/file-history?path= — Commits on HEAD that touched one file (follows renames)
    routes.push(createRoute({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/git\/file-history$/,
        parseQuery: (q) => ({
            path: asString(q.path, ''),
            limit: Math.min(Math.max(asInt(q.limit, 50), 1), 200),
            // Each page re-reads history from HEAD, so the depth is bounded.
            skip: Math.min(Math.max(asInt(q.skip, 0), 0), 10_000),
        }),
        handler: async ({ res, match, query }) => {
            const ws = await resolveWorkspaceOrFail(store, match, res);
            if (!ws) return;
            return ops.fileHistory(ws, query.path, query);
        },
    }));

    // GET /api/workspaces/:id/git/file-blame?path= — Per-line last-change commit of one file at HEAD
    routes.push(createRoute({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/git\/file-blame$/,
        parseQuery: (q) => ({ path: asString(q.path, '') }),
        handler: async ({ res, match, query }) => {
            const ws = await resolveWorkspaceOrFail(store, match, res);
            if (!ws) return;
            return ops.blame(ws, query.path);
        },
    }));

    // GET /api/workspaces/:id/git/commits/:hash — Single commit details
    routes.push(createRoute({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/git\/commits\/([a-f0-9]{4,40})$/,
        handler: async ({ res, match }) => {
            const ws = await resolveWorkspaceOrFail(store, match, res);
            if (!ws) return;
            return ops.getCommit(ws, match[2]);
        },
    }));

    // GET /api/workspaces/:id/git/commits/:hash/files — Files changed in a commit
    routes.push(createRoute({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/git\/commits\/([a-f0-9]{4,40})\/files$/,
        handler: async ({ res, match }) => {
            const ws = await resolveWorkspaceOrFail(store, match, res);
            if (!ws) return;
            return ops.commitFiles(ws, match[2]);
        },
    }));

    // GET /api/workspaces/:id/git/commits/:hash/diff — Full diff for a commit
    routes.push(createLocalPatchRoute({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/git\/commits\/([a-f0-9]{4,40})\/diff$/,
        handler: async ({ res, match, signal }) => {
            const ws = await resolveWorkspaceOrFail(store, match, res);
            if (!ws) return;
            return ops.commitDiff(ws, match[2], signal);
        },
    }));

    // GET /api/workspaces/:id/git/commits/:hash/files/*/diff — Per-file diff for a commit
    routes.push(createLocalPatchRoute({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/git\/commits\/([a-f0-9]{4,40})\/files\/(.+)\/diff$/,
        parseQuery: (q) => ({ full: asBool(q.full), oldPath: asString(q.oldPath, '') }),
        handler: async ({ res, match, query, signal }) => {
            const ws = await resolveWorkspaceOrFail(store, match, res);
            if (!ws) return;
            return ops.commitFileDiff(ws, match[2], decodeURIComponent(match[3]), query, signal);
        },
    }));

    routes.push(createRoute({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/git\/commits\/([^/]+)\/files\/(.+)\/diff-content$/,
        handler: async ({ res, match }) => {
            const ws = await resolveWorkspaceOrFail(store, match, res);
            if (!ws) return;
            return ops.commitFileDiffContent(ws, decodeURIComponent(match[2]), decodeURIComponent(match[3]));
        },
    }));

    // GET /api/workspaces/:id/git/commits/:hash/files/*/content — Full file content for a commit file
    routes.push(createRoute({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/git\/commits\/([a-f0-9]{4,40})\/files\/(.+)\/content$/,
        handler: async ({ res, match }) => {
            const ws = await resolveWorkspaceOrFail(store, match, res);
            if (!ws) return;
            return ops.commitFileContent(ws, match[2], decodeURIComponent(match[3]));
        },
    }));
}
