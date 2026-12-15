/**
 * Raw workspace file routes: byte downloads, sandboxed HTML previews and
 * local images. They stay REST because browsers load them as URLs
 * (`<a download>`, `<iframe src>`, `<img src>`). File previews and path
 * resolution are FileService PreviewFile / ResolveFile.
 */

import * as url from 'url';
import * as path from 'path';
import * as fs from 'fs';
import { pipeline } from 'stream/promises';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { sendError } from '../core/api-handler';
import { resolveWorkspaceOrFail } from '../shared/handler-utils';
import type { Route } from '../types';
import { createFilePreviewOps, FilePreviewError, HTML_EMBED_MAX_BYTES, htmlEmbedContentSecurityPolicy, resolveAllowedHtmlPath } from './file-preview-ops';

const IMAGE_TYPES: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.bmp': 'image/bmp',
    '.ico': 'image/x-icon',
};

function queryPath(reqUrl: string | undefined): string {
    const parsed = url.parse(reqUrl || '/', true);
    return typeof parsed.query.path === 'string' ? parsed.query.path : '';
}

/**
 * Register the raw workspace file routes on the given route table.
 * Mutates the `routes` array in-place.
 */
export function registerTaskRoutes(routes: Route[], store: ProcessStore, dataDir: string): void {
    const previews = createFilePreviewOps(store, dataDir);

    // ------------------------------------------------------------------
    // GET /api/workspaces/:id/files/preview?download=true — Download a file's bytes.
    // The path rules are FileService.PreviewFile's.
    // ------------------------------------------------------------------
    routes.push({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/files\/preview$/,
        handler: async (req, res, match) => {
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;

            const parsed = url.parse(req.url || '/', true);
            if (parsed.query.download !== 'true') {
                return sendError(res, 400, 'Only downloads are served here (download=true); previews are FileService.PreviewFile');
            }
            try {
                const { resolvedPath, realPath } = await previews.target(ws.id, queryPath(req.url));
                // Stream from an open handle; never apply preview limits or buffer the file.
                const file = await fs.promises.open(realPath, 'r');
                try {
                    const stat = await file.stat();
                    if (!stat.isFile()) {
                        return sendError(res, 400, 'Only regular files can be downloaded');
                    }
                    const fileName = path.basename(resolvedPath).replace(/[\x00-\x1f\x7f]/g, '_');
                    const fallbackName = fileName.replace(/[^\x20-\x7e]|["\\]/g, '_');
                    const encodedName = encodeURIComponent(fileName).replace(/['()*]/g, char => (
                        '%' + char.charCodeAt(0).toString(16).toUpperCase()
                    ));
                    res.writeHead(200, {
                        'Content-Type': 'application/octet-stream',
                        'Content-Length': stat.size,
                        'Content-Disposition': `attachment; filename="${fallbackName}"; filename*=UTF-8''${encodedName}`,
                        'X-Content-Type-Options': 'nosniff',
                        'Cache-Control': 'no-store',
                    });
                    await pipeline(file.createReadStream({ autoClose: false }), res);
                } finally {
                    await file.close();
                }
            } catch (err: any) {
                if (res.headersSent || res.destroyed) {
                    res.destroy();
                    return;
                }
                if (err instanceof FilePreviewError) return sendError(res, err.status, err.message);
                if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return sendError(res, 404, 'File not found');
                return sendError(res, 500, 'Failed to read file: ' + (err?.message || 'Unknown error'));
            }
        },
    });

    // GET /api/workspaces/:id/files/html — Serve opted-in local HTML previews in sandboxed iframes.
    routes.push({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/files\/html$/,
        handler: async (req, res, match) => {
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;

            const filePath = queryPath(req.url);
            if (!filePath) return sendError(res, 400, 'Missing required query parameter: path');

            try {
                const resolved = await resolveAllowedHtmlPath(filePath, ws, dataDir);
                const stat = await fs.promises.stat(resolved);
                if (!stat.isFile()) return sendError(res, 404, 'Not a file');
                if (stat.size > HTML_EMBED_MAX_BYTES) {
                    return sendError(res, 413, 'HTML file too large (max 4MB)');
                }

                const data = await fs.promises.readFile(resolved);
                res.writeHead(200, {
                    'Content-Type': 'text/html; charset=utf-8',
                    'Content-Length': data.length,
                    'Content-Security-Policy': htmlEmbedContentSecurityPolicy(),
                    'Cache-Control': 'private, max-age=60',
                    'X-Content-Type-Options': 'nosniff',
                    'Referrer-Policy': 'no-referrer',
                });
                res.end(data);
            } catch (err: any) {
                if (err instanceof FilePreviewError) return sendError(res, err.status, err.message);
                if (err.code === 'ENOENT') return sendError(res, 404, 'HTML file not found');
                return sendError(res, 500, 'Failed to read HTML file: ' + (err.message || 'Unknown error'));
            }
        },
    });

    // GET /api/workspaces/:id/files/image — Serve local image file as raw binary.
    // Used to proxy local paths from LLM-generated ![alt](path) markdown in chat and
    // relative images in rendered Markdown documents.
    // Security: restricted to image extensions only; relies on OS file permissions.
    routes.push({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/files\/image$/,
        handler: async (req, res, match) => {
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;

            const filePath = queryPath(req.url);
            if (!filePath) return sendError(res, 400, 'Missing required query parameter: path');

            const contentType = IMAGE_TYPES[path.extname(filePath).toLowerCase()];
            if (!contentType) return sendError(res, 415, 'Unsupported image type');

            try {
                // Relative paths (images a Markdown document links) resolve against the workspace root.
                const data = await fs.promises.readFile(path.resolve(ws.rootPath, filePath));
                res.writeHead(200, {
                    'Content-Type': contentType,
                    'Content-Length': data.length,
                    'Cache-Control': 'private, max-age=3600',
                });
                res.end(data);
            } catch (err: any) {
                if (err.code === 'ENOENT') return sendError(res, 404, 'Image not found');
                return sendError(res, 500, 'Failed to read image: ' + (err.message || 'Unknown error'));
            }
        },
    });
}
