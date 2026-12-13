/**
 * Project files REST API: the shared `files/` folder of a project (repo
 * group) and its pinned files. Every path is relative to that folder and
 * checked by `resolveProjectFilePath`, so no request reaches outside it.
 *
 *   GET    /api/repo-groups/:id/files?path=          folder listing + pins + storage
 *   GET    /api/repo-groups/:id/files/content?path=  file bytes (`download=1` to save)
 *   PUT    /api/repo-groups/:id/files/content        { path, contentBase64 } write a file
 *   POST   /api/repo-groups/:id/files/folder         { path } create a folder
 *   POST   /api/repo-groups/:id/files/move           { from, to } rename or move
 *   POST   /api/repo-groups/:id/files/pin            { path, pinned } pin or unpin a file
 *   DELETE /api/repo-groups/:id/files?path=          delete a file or folder
 */

import * as fs from 'fs';
import * as path from 'path';
import { sendJSON } from '../core/api-handler';
import { badRequest, handleAPIError, notFound } from '../errors';
import { readJsonBody } from '../shared/router';
import type { Route } from '../types';
import { ACTIVE_ARTIFACT_CSP } from '../artifacts/artifact-raw';
import {
    PROJECT_FILE_MAX_BYTES,
    ProjectFileNotFoundError,
    ProjectFilePathError,
    createProjectFolder,
    deleteProjectFile,
    listProjectFiles,
    moveProjectFile,
    projectFileForRead,
    projectFilesStorage,
    resolveProjectFilePath,
    writeProjectFile,
} from './project-files';
import {
    RepoGroupValidationError,
    projectFilesRoot,
    readRepoGroup,
    updateRepoGroupPinnedFiles,
} from './repo-group-workspace';

/** Upload bodies carry base64 (4/3 of the file) plus a little JSON. */
const UPLOAD_BODY_MAX_BYTES = Math.ceil(PROJECT_FILE_MAX_BYTES * 4 / 3) + 64 * 1024;

const CONTENT_TYPES: Record<string, string> = {
    '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.json': 'application/json; charset=utf-8',
    '.csv': 'text/csv; charset=utf-8', '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
    '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
    '.webp': 'image/webp', '.pdf': 'application/pdf', '.yaml': 'text/plain; charset=utf-8', '.yml': 'text/plain; charset=utf-8',
    '.ts': 'text/plain; charset=utf-8', '.js': 'text/plain; charset=utf-8', '.py': 'text/plain; charset=utf-8',
};

export function registerProjectFilesRoutes(
    routes: Route[],
    dataDir: string,
    /** Tell dashboards the project changed (pins live in group.json). */
    onPinsChanged: (groupId: string) => void = () => {},
): void {
    const base = String.raw`^\/api\/repo-groups\/([^/]+)\/files`;

    /** The project's files folder, or a 404 when the project does not exist. */
    function rootFor(rawId: string): { id: string; root: string } {
        const id = decodeURIComponent(rawId);
        if (!readRepoGroup(dataDir, id)) throw notFound('Project');
        return { id, root: projectFilesRoot(dataDir, id) };
    }

    function query(req: { url?: string }): URLSearchParams {
        return new URL(req.url ?? '', 'http://localhost').searchParams;
    }

    function fail(res: Parameters<Route['handler']>[1], err: unknown): void {
        if (err instanceof ProjectFilePathError || err instanceof RepoGroupValidationError) return handleAPIError(res, badRequest(err.message));
        if (err instanceof ProjectFileNotFoundError) return handleAPIError(res, notFound('File'));
        handleAPIError(res, err);
    }

    async function jsonBody(req: Parameters<Route['handler']>[0], maxBytes = 64 * 1024): Promise<Record<string, unknown>> {
        try {
            const body = await readJsonBody<unknown>(req, maxBytes);
            if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new Error('not an object');
            return body as Record<string, unknown>;
        } catch (err) {
            throw new ProjectFilePathError(err instanceof Error && /size limit/.test(err.message)
                ? `Files can be at most ${PROJECT_FILE_MAX_BYTES / (1024 * 1024)} MB`
                : 'Request body must be a JSON object');
        }
    }

    function stringField(body: Record<string, unknown>, field: string): string {
        const value = body[field];
        if (typeof value !== 'string' || !value.trim()) throw new ProjectFilePathError(`${field} must be a non-empty string`);
        return value;
    }

    /** Carry the pins along with a move or delete; tell dashboards only when they changed. */
    async function followPins(id: string, change: { from: string; to: string } | { removed: string }): Promise<string[]> {
        const before = (readRepoGroup(dataDir, id)?.pinnedFiles ?? []).join('\n');
        const after = await updateRepoGroupPinnedFiles(dataDir, id, change) ?? [];
        if (after.join('\n') !== before) onPinsChanged(id);
        return after;
    }

    routes.push({
        method: 'GET',
        pattern: new RegExp(`${base}$`),
        handler: async (req, res, match) => {
            try {
                const { id, root } = rootFor(match![1]);
                const folder = query(req).get('path') ?? '';
                const { relative } = resolveProjectFilePath(root, folder);
                sendJSON(res, 200, {
                    root,
                    path: relative,
                    entries: listProjectFiles(root, relative),
                    pinnedFiles: readRepoGroup(dataDir, id)?.pinnedFiles ?? [],
                    storage: projectFilesStorage(root),
                });
            } catch (err) {
                fail(res, err);
            }
        },
    });

    routes.push({
        method: 'GET',
        pattern: new RegExp(`${base}\\/content$`),
        handler: async (req, res, match) => {
            try {
                const { root } = rootFor(match![1]);
                const params = query(req);
                const file = projectFileForRead(root, params.get('path') ?? '');
                const ext = path.extname(file.absolute).toLowerCase();
                const name = path.basename(file.absolute);
                const headers: Record<string, string | number> = {
                    'Content-Type': CONTENT_TYPES[ext] ?? 'application/octet-stream',
                    'Content-Length': file.size,
                    'X-Content-Type-Options': 'nosniff',
                    'Cache-Control': 'no-store',
                    // Active content never runs with the dashboard's origin.
                    'Content-Security-Policy': ACTIVE_ARTIFACT_CSP,
                };
                if (params.get('download') === '1') {
                    headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(name)}`;
                }
                res.writeHead(200, headers);
                fs.createReadStream(file.absolute).pipe(res);
            } catch (err) {
                fail(res, err);
            }
        },
    });

    routes.push({
        method: 'PUT',
        pattern: new RegExp(`${base}\\/content$`),
        handler: async (req, res, match) => {
            try {
                const { root } = rootFor(match![1]);
                const body = await jsonBody(req, UPLOAD_BODY_MAX_BYTES);
                const target = stringField(body, 'path');
                if (typeof body.contentBase64 !== 'string') throw new ProjectFilePathError('contentBase64 must be a string');
                const entry = writeProjectFile(root, target, Buffer.from(body.contentBase64, 'base64'));
                sendJSON(res, 200, { entry });
            } catch (err) {
                fail(res, err);
            }
        },
    });

    routes.push({
        method: 'POST',
        pattern: new RegExp(`${base}\\/folder$`),
        handler: async (req, res, match) => {
            try {
                const { root } = rootFor(match![1]);
                const entry = createProjectFolder(root, stringField(await jsonBody(req), 'path'));
                sendJSON(res, 200, { entry });
            } catch (err) {
                fail(res, err);
            }
        },
    });

    routes.push({
        method: 'POST',
        pattern: new RegExp(`${base}\\/move$`),
        handler: async (req, res, match) => {
            try {
                const { id, root } = rootFor(match![1]);
                const body = await jsonBody(req);
                const moved = moveProjectFile(root, stringField(body, 'from'), stringField(body, 'to'));
                const pinnedFiles = await followPins(id, moved);
                sendJSON(res, 200, { ...moved, pinnedFiles });
            } catch (err) {
                fail(res, err);
            }
        },
    });

    routes.push({
        method: 'POST',
        pattern: new RegExp(`${base}\\/pin$`),
        handler: async (req, res, match) => {
            try {
                const { id, root } = rootFor(match![1]);
                const body = await jsonBody(req);
                if (typeof body.pinned !== 'boolean') throw new ProjectFilePathError('pinned must be a boolean');
                const target = resolveProjectFilePath(root, stringField(body, 'path'));
                // Only an existing file can be pinned; unpinning works for anything already pinned.
                if (body.pinned) projectFileForRead(root, target.relative);
                const pinnedFiles = await updateRepoGroupPinnedFiles(dataDir, id, { pin: target.relative, pinned: body.pinned });
                onPinsChanged(id);
                sendJSON(res, 200, { pinnedFiles: pinnedFiles ?? [] });
            } catch (err) {
                fail(res, err);
            }
        },
    });

    routes.push({
        method: 'DELETE',
        pattern: new RegExp(`${base}$`),
        handler: async (req, res, match) => {
            try {
                const { id, root } = rootFor(match![1]);
                const removed = deleteProjectFile(root, query(req).get('path') ?? '');
                const pinnedFiles = await followPins(id, { removed });
                sendJSON(res, 200, { removed, pinnedFiles });
            } catch (err) {
                fail(res, err);
            }
        },
    });
}
