/**
 * `GET /api/raw` — the one route that serves file bytes a browser loads by URL
 * (`<img src>`, `<iframe src>`, `<a download>`). Everything else about files
 * is FileService (/rpc).
 *
 * The query names the file the way FileService does: `root` is the root kind
 * (`repo`, `notes`, `project-files`, plus `artifact` for an artifact's
 * content), `id` the root id (repo or project id), `name` the root name (a
 * named notes root, or the artifact id), and `path` the file. Each root kind
 * registers its own handler here; `download=1` asks for an attachment.
 *
 *   GET /api/raw?root=repo&id=<repo>&path=<path>             image or PDF bytes
 *   GET /api/raw?root=repo&id=<repo>&download=1&path=<path>  any file, as a download
 *   GET /api/raw?root=repo&id=<repo>&as=html&path=<path>     opted-in HTML, sandboxed
 *   GET /api/raw?root=notes&id=<repo>[&name=<root>]&path=<.attachments/...>
 *   GET /api/raw?root=project-files&id=<project>[&download=1]&path=<path>
 *   GET /api/raw?root=artifact&id=<repo>&name=<artifact>[&download=1]
 *   GET /api/raw?root=artifact&id=<repo>&name=<artifact>&thumb=1  an image up to 2 MB, ETag per revision
 */

import type * as http from 'http';
import { sendError } from '../core/api-handler';
import type { Route } from '../types';

/** Root kinds `/api/raw` serves. */
export type RawRootKind = 'repo' | 'notes' | 'project-files' | 'artifact';

export type RawRootHandler = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    query: URLSearchParams,
) => void | Promise<void>;

const tables = new WeakMap<Route[], Map<string, RawRootHandler>>();

/**
 * Serve `root=<kind>` requests of `/api/raw` with `handler`. The first call on
 * a route table mounts the route itself.
 */
export function registerRawRoot(routes: Route[], kind: RawRootKind, handler: RawRootHandler): void {
    let table = tables.get(routes);
    if (!table) {
        const handlers = new Map<string, RawRootHandler>();
        table = handlers;
        tables.set(routes, handlers);
        routes.push({
            method: 'GET',
            pattern: '/api/raw',
            handler: async (req, res) => {
                const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
                const root = query.get('root') ?? '';
                const serve = handlers.get(root);
                if (!serve) {return sendError(res, 400, `Unknown root "${root}" (expected ${[...handlers.keys()].join(', ')})`);}
                await serve(req, res, query);
            },
        });
    }
    table.set(kind, handler);
}
