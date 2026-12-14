/**
 * Branch-range endpoints: the current branch against a base (default branch
 * or upstream), its files, its diff and per-file diffs. The reads live in
 * `git/git-read-ops.ts`, shared with GitService.
 */

import type { IncomingMessage } from 'http';
import * as url from 'url';
import type { GitRangeBaseMode } from '@plusplusoneplusplus/forge';
import { gitReadOps } from '../git/git-read-ops';
import { resolveWorkspaceOrFail } from '../shared/handler-utils';
import type { ApiRouteContext } from './api-shared';
import { createLocalPatchRoute } from './api-shared';
import { createRoute } from './route-utils';

function parseBaseMode(req: IncomingMessage): GitRangeBaseMode {
    const raw = url.parse(req.url || '/', true).query.base;
    const value = Array.isArray(raw) ? raw[0] : raw;
    return value === 'upstream' ? 'upstream' : 'default-branch';
}

const flag = (req: IncomingMessage, name: string) => url.parse(req.url || '/', true).query[name] === 'true';

export function registerGitBranchRangeRoutes(ctx: ApiRouteContext): void {
    const { routes, store } = ctx;
    const ops = gitReadOps();

    routes.push(createLocalPatchRoute({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/git\/branch-range$/,
        handler: async ({ req, res, match, signal }) => {
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;
            return ops.branchRange(ws, { refresh: flag(req, 'refresh'), baseMode: parseBaseMode(req) }, signal);
        },
    }));

    routes.push(createLocalPatchRoute({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/git\/branch-range\/files$/,
        handler: async ({ req, res, match, signal }) => {
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;
            return ops.branchRangeFiles(ws, parseBaseMode(req), signal);
        },
    }));

    routes.push(createLocalPatchRoute({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/git\/branch-range\/diff$/,
        handler: async ({ req, res, match, signal }) => {
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;
            return ops.branchRangeDiff(ws, parseBaseMode(req), signal);
        },
    }));

    routes.push(createRoute({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/git\/branch-range\/files\/(.+)\/diff-content$/,
        handler: async ({ req, res, match }) => {
            const ws = await resolveWorkspaceOrFail(store, match, res);
            if (!ws) return;
            return ops.branchRangeFileDiffContent(ws, decodeURIComponent(match[2]), parseBaseMode(req));
        },
    }));

    routes.push(createLocalPatchRoute({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/git\/branch-range\/files\/(.+)\/diff$/,
        handler: async ({ req, res, match, signal }) => {
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;
            return ops.branchRangeFileDiff(ws, decodeURIComponent(match![2]), { full: flag(req, 'full'), baseMode: parseBaseMode(req) }, signal);
        },
    }));
}
