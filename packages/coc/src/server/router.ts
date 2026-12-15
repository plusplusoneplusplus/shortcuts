/**
 * Main server router using shared Router implementation.
 * Routes requests to API handlers, static files, or SPA fallback.
 */

import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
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
    send404,
} from './shared/router';
import { getDefaultCorsPolicy, applyCorsHeaders } from './shared/cors';
import { isCompressibleType, sendAsset } from './shared/compressed-assets';
import { DASHBOARD_ASSET_PATH, getDashboardAsset, getDashboardBuildId } from './spa/html-template';
import type { CorsPolicy } from './shared/cors';

// ============================================================================
// Swagger UI HTML
// ============================================================================

const SWAGGER_UI_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>CoC API Docs</title>
  <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css" />
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
  <script>
    SwaggerUIBundle({
      url: '/api/openapi.json',
      dom_id: '#swagger-ui',
      presets: [SwaggerUIBundle.presets.apis, SwaggerUIBundle.SwaggerUIStandalonePreset],
      layout: 'BaseLayout',
      deepLinking: true,
    });
  </script>
</body>
</html>`;

// ============================================================================
// Router Options
// ============================================================================

export interface RouterOptions {
    /** Route table — health route is prepended automatically. */
    routes: Route[];
    /** SPA HTML content or factory (served for non-API, non-static paths). A function is called on each request to support hot-reloading. */
    spaHtml: string | (() => string);
    /** Optional directory for static assets. */
    staticDir?: string;
    /** Injected process store so /api/health can read count. */
    store: ProcessStore;
    /** Durable installation identity, supplied by server composition. */
    serverIdentity?: string;
    /** Optional ETag for the SPA HTML response. Enables conditional caching (304 Not Modified). */
    spaETag?: string | (() => string | undefined);
    /** Optional factory for the /icon.svg favicon (hostname-derived colors). Called on each request. */
    getIconSvg?: () => string;
    /** CORS policy forwarded to the shared router and used on error responses. Defaults to {@link getDefaultCorsPolicy}. */
    corsPolicy?: CorsPolicy;
}

// ============================================================================
// Router Factory
// ============================================================================

/**
 * Routes every request handler serves ahead of the caller's table:
 * OpenAPI spec, Swagger UI, health.
 */
export function builtinRoutes(options: Pick<RouterOptions, 'store' | 'serverIdentity'>): Route[] {
    const { store } = options;
    return [
        {
            method: 'GET',
            pattern: '/api/openapi.json',
            handler: (_req, res) => {
                const specPath = path.join(__dirname, 'openapi.yaml');
                try {
                    const raw = fs.readFileSync(specPath, 'utf8');
                    const parsed = yaml.load(raw);
                    sendJson(res, parsed);
                } catch {
                    send404(res, 'OpenAPI spec not found');
                }
            },
        },
        {
            method: 'GET',
            pattern: '/api/docs',
            handler: (_req, res) => {
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end(SWAGGER_UI_HTML);
            },
        },
        {
            method: 'GET',
            pattern: '/api/health',
            handler: async (_req, res) => {
                const processCount = await store.getProcessCount();
                const nativeRepoFiles = nativeRepoFilesStatus();
                sendJson(res, {
                    status: 'ok',
                    serverIdentity: options.serverIdentity,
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
 *   GET /static/*    → static files from staticDir
 *   GET /*           → SPA fallback (client-side routing)
 */
export function createRequestHandler(
    options: RouterOptions
): (req: http.IncomingMessage, res: http.ServerResponse) => void {
    const { spaHtml, staticDir, spaETag, getIconSvg } = options;
    const corsPolicy = options.corsPolicy ?? getDefaultCorsPolicy();
    const routes: Route[] = [...builtinRoutes(options), ...options.routes];

    const staticHandlers = [];

    // Main static directory
    if (staticDir) {
        staticHandlers.push({
            resolve: (pathname: string) => {
                if (pathname === '/' || pathname === '/index.html') {
                    return undefined; // SPA handles root
                }
                return resolveInside(staticDir, pathname);
            },
        });
    }

    // Build the base router (handles API routes, static dir, SPA fallback)
    const baseHandler = createRouter({
        routes,
        spaHtml,
        staticHandlers,
        spaETag,
        corsPolicy,
    });

    // Wrap with the dynamic favicon handler
    return (req: http.IncomingMessage, res: http.ServerResponse) => {
        const pathname = decodeURIComponent(
            (req.url || '/').split('?')[0]
        );

        // Dynamic favicon: /icon.svg — hostname-derived colors
        if (pathname === '/icon.svg' && getIconSvg) {
            const svg = getIconSvg();
            const body = Buffer.from(svg, 'utf-8');
            res.writeHead(200, {
                'Content-Type': 'image/svg+xml',
                'Content-Length': body.length,
                'Cache-Control': 'public, max-age=86400',
            });
            res.end(body);
            return;
        }

        const method = (req.method || 'GET').toUpperCase();
        if ((method === 'GET' || method === 'HEAD') && !pathname.startsWith('/api/')) {
            // Hashed dashboard bundle: immutable, compressed.
            const assetMatch = DASHBOARD_ASSET_PATH.exec(pathname);
            if (assetMatch) {
                const asset = getDashboardAsset(assetMatch[2] as 'css' | 'js');
                // A stale hash (page loaded before a rebuild) still gets the
                // current bundle, but must not be cached under the old URL.
                const current = asset.hash === assetMatch[1];
                applyCorsHeaders(req, res, corsPolicy);
                void sendAsset(req, res, {
                    identity: `bundle:${asset.kind}:${asset.hash}`,
                    body: asset.bytes,
                    contentType: asset.contentType,
                    cacheControl: current ? IMMUTABLE_CACHE : 'no-cache',
                    etag: `"${asset.hash}"`,
                });
                return;
            }
            // Other text assets in the dashboard dist (Monaco/pdf.js workers,
            // vendor bundles): compressed, revalidated by ETag.
            if (staticDir && pathname !== '/' && pathname !== '/index.html') {
                const filePath = resolveInside(staticDir, pathname);
                const contentType = filePath ? STATIC_TEXT_TYPES[path.extname(filePath).toLowerCase()] : undefined;
                if (filePath && contentType && isCompressibleType(contentType)) {
                    const stat = statFile(filePath);
                    if (stat) {
                        const tag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
                        applyCorsHeaders(req, res, corsPolicy);
                        void readFileCached(filePath, stat.mtimeMs).then(body => sendAsset(req, res, {
                            identity: `static:${filePath}:${tag}`,
                            body,
                            contentType,
                            cacheControl: 'public, max-age=3600',
                            etag: tag,
                        })).catch(() => {
                            if (!res.headersSent) {res.writeHead(500);}
                            res.end();
                        });
                        return;
                    }
                }
            }
        }

        // Delegate to base router
        baseHandler(req, res);
    };
}

// ============================================================================
// Static asset helpers
// ============================================================================

const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';

/** Text-like files in the dashboard dist that are worth compressing. */
const STATIC_TEXT_TYPES: Record<string, string> = {
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.map': 'application/json; charset=utf-8',
};

/** Join a request path onto a root, refusing anything that escapes it. */
function resolveInside(root: string, pathname: string): string | undefined {
    const resolvedRoot = path.resolve(root);
    const filePath = path.resolve(resolvedRoot, '.' + (pathname.startsWith('/') ? pathname : '/' + pathname));
    if (filePath !== resolvedRoot && !filePath.startsWith(resolvedRoot + path.sep)) {return undefined;}
    return filePath;
}

function statFile(filePath: string): fs.Stats | undefined {
    try {
        const stat = fs.statSync(filePath);
        return stat.isFile() ? stat : undefined;
    } catch {
        return undefined;
    }
}

/** Last read of each static file, so a revisit does not re-read MBs from disk. */
const staticFileBodies = new Map<string, { mtimeMs: number; body: Promise<Buffer> }>();

function readFileCached(filePath: string, mtimeMs: number): Promise<Buffer> {
    const hit = staticFileBodies.get(filePath);
    if (hit && hit.mtimeMs === mtimeMs) {return hit.body;}
    const body = fs.promises.readFile(filePath);
    staticFileBodies.set(filePath, { mtimeMs, body });
    body.catch(() => staticFileBodies.delete(filePath));
    return body;
}

// Re-export helpers for backward compatibility
export { readJsonBody, sendJson, send404, send400, send500, sendError } from './shared/router';
