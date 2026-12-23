/**
 * `GET /api/raw?root=repo`: a repo's file bytes, for browsers that load them
 * as URLs (`<a download>`, `<iframe src>`, `<img src>`). File previews and
 * path resolution are FileService GetFile preview views.
 *
 *   download=1   any regular file as an attachment (the GetFile preview path rules)
 *   as=html      an opted-in local HTML file, sandboxed
 *   (neither)    an image, or a PDF inside the repo
 */

import * as path from 'path';
import * as fs from 'fs';
import { pipeline } from 'stream/promises';
import type * as http from 'http';
import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { handleAPIError, notFound } from '../errors';
import { sendError } from '../core/api-handler';
import { FilePreviewError, isWithinDirectory } from '@plusplusoneplusplus/coc-native';
import { registerRawRoot } from '../raw/raw-route';
import type { Route } from '../types';
import { createFilePreviewOps } from './file-preview-ops';

const HTML_EMBED_MAX_BYTES = 4 * 1024 * 1024;
const HTML_EMBED_CONTENT_SECURITY_POLICY = [
    'sandbox allow-scripts',
    "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob: https:",
    'img-src * data: blob:',
    "style-src * 'unsafe-inline'",
    "script-src * 'unsafe-inline' 'unsafe-eval'",
].join('; ');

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

/**
 * Serve `root=repo` on `/api/raw` (see the module comment).
 * Mutates the `routes` array in-place.
 */
export function registerTaskRoutes(routes: Route[], store: ProcessStore, dataDir: string): void {
    const previews = createFilePreviewOps(store, dataDir);

    /** A regular file's bytes as an attachment. The path rules are FileService.GetFile's preview views'. */
    async function download(res: http.ServerResponse, ws: WorkspaceInfo, filePath: string): Promise<void> {
        try {
            const { resolvedPath, realPath } = await previews.target(ws.id, filePath);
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
    }

    /** An opted-in local HTML preview, for a sandboxed iframe. */
    async function html(res: http.ServerResponse, ws: WorkspaceInfo, filePath: string): Promise<void> {
        try {
            const resolved = await previews.resolveHtml(ws.id, filePath);
            const stat = await fs.promises.stat(resolved);
            if (!stat.isFile()) return sendError(res, 404, 'Not a file');
            if (stat.size > HTML_EMBED_MAX_BYTES) {
                return sendError(res, 413, 'HTML file too large (max 4MB)');
            }

            const data = await fs.promises.readFile(resolved);
            res.writeHead(200, {
                'Content-Type': 'text/html; charset=utf-8',
                'Content-Length': data.length,
                'Content-Security-Policy': HTML_EMBED_CONTENT_SECURITY_POLICY,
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
    }

    /**
     * An image (local paths from LLM-generated `![alt](path)` markdown in chat,
     * images a Markdown document or note links) or a PDF a note embeds. Relative
     * paths resolve against the repo root; PDFs must sit inside it.
     */
    async function inline(res: http.ServerResponse, ws: WorkspaceInfo, filePath: string): Promise<void> {
        const ext = path.extname(filePath).toLowerCase();
        const contentType = ext === '.pdf' ? 'application/pdf' : IMAGE_TYPES[ext];
        if (!contentType) return sendError(res, 415, 'Unsupported image type');
        const resolved = path.resolve(ws.rootPath, filePath);
        if (ext === '.pdf' && (!ws.rootPath || !isWithinDirectory(resolved, ws.rootPath))) {
            return sendError(res, 403, 'Access denied: path is outside workspace root');
        }
        try {
            const stat = await fs.promises.stat(resolved);
            if (!stat.isFile()) return sendError(res, 404, 'Image not found');
            res.writeHead(200, {
                'Content-Type': contentType,
                'Content-Length': stat.size,
                'Cache-Control': 'private, max-age=3600',
                'X-Content-Type-Options': 'nosniff',
                // An SVG opened as a page must not run its scripts with the dashboard's origin.
                ...(ext === '.svg' ? { 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox" } : {}),
            });
            await pipeline(fs.createReadStream(resolved), res);
        } catch (err: any) {
            if (res.headersSent || res.destroyed) {
                res.destroy();
                return;
            }
            if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return sendError(res, 404, 'Image not found');
            return sendError(res, 500, 'Failed to read image: ' + (err.message || 'Unknown error'));
        }
    }

    registerRawRoot(routes, 'repo', async (_req, res, query) => {
        const id = query.get('id') ?? '';
        const ws = (await store.getWorkspaces()).find(w => w.id === id);
        if (!ws) return void handleAPIError(res, notFound('Workspace'));
        const filePath = query.get('path') ?? '';
        if (!filePath) return sendError(res, 400, 'Missing required query parameter: path');
        if (query.get('download') === '1') return download(res, ws, filePath);
        if (query.get('as') === 'html') return html(res, ws, filePath);
        return inline(res, ws, filePath);
    });
}
