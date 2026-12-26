/**
 * Main server router using shared Router implementation.
 * Routes requests to API handlers. The dashboard's own files are coc-server's.
 */

import * as http from 'http';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import {
    nativeRepoFilesStatus,
    nativeGitStatus,
    nativeNotesIndexStatus,
} from '@plusplusoneplusplus/coc-native';
import type { Route } from './types';
import {
    createRouter,
    sendJson,
} from './shared/router';
import { getDashboardBuildId } from './spa/dashboard-dist';
import type { CorsPolicy } from './shared/cors';

// ============================================================================
// Router Options
// ============================================================================

export interface RouterOptions {
    /** Route table — health route is prepended automatically. */
    routes: Route[];
    /** Injected process store so /api/health can read count. */
    store: ProcessStore;
    /** Durable installation identity, supplied by server composition. */
    serverIdentity?: string;
    /** CORS policy forwarded to the shared router. Defaults to {@link getDefaultCorsPolicy}. */
    corsPolicy?: CorsPolicy;
}

// ============================================================================
// Router Factory
// ============================================================================

/**
 * Routes every request handler serves ahead of the caller's table: health.
 */
export function builtinRoutes(options: Pick<RouterOptions, 'store' | 'serverIdentity'>): Route[] {
    const { store } = options;
    return [
        {
            method: 'GET',
            pattern: '/api/health',
            handler: async (_req, res) => {
                const processCount = await store.getProcessCount();
                const nativeRepoFiles = nativeRepoFilesStatus();
                sendJson(res, {
                    status: 'ok',
                    serverIdentity: options.serverIdentity,
                    followUpModeBoundary: true,
                    uptime: process.uptime(),
                    processCount,
                    // Every capability is required, and each is surfaced so a
                    // packaging mistake fails the release smoke test loudly.
                    // Separate statuses keep a stale binary — one that loaded
                    // but predates a capability — visible.
                    nativeFileIndex: nativeRepoFiles,
                    nativeNotesIndex: nativeNotesIndexStatus(),
                    nativeContentSearch: nativeRepoFiles,
                    nativeGit: nativeGitStatus(),
                    // Lets an open dashboard tab notice that the server now
                    // serves different code than the tab loaded.
                    dashboardBuild: getDashboardBuildId(),
                });
            },
        },
    ];
}

/**
 * Create a request handler (listener) for the HTTP server.
 *
 * Routes:
 *   OPTIONS *        → 204 (CORS preflight)
 *   GET /api/health  → health JSON
 *   GET/POST /api/*  → route table match or 404 JSON
 *   anything else    → 404: the dashboard's pages are coc-server's
 */
export function createRequestHandler(
    options: RouterOptions
): (req: http.IncomingMessage, res: http.ServerResponse) => void {
    return createRouter({ routes: [...builtinRoutes(options), ...options.routes], corsPolicy: options.corsPolicy });
}

// Re-export helpers for backward compatibility
export { readJsonBody, sendJson, send404, send400, send500, sendError } from './shared/router';
