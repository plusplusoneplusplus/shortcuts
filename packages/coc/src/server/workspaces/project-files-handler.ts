/**
 * Project files raw bytes: the one REST route left for a project's shared
 * `files/` folder, so the browser can open and download a file by URL. Every
 * other project files call (list, write, folders, move, pin, delete) is
 * FileService's PROJECT_FILES root (`rpc/file-service.ts` over
 * `project-file-ops.ts`).
 *
 *   GET /api/repo-groups/:id/files/content?path=  file bytes (`download=1` to save)
 */

import * as fs from 'fs';
import * as path from 'path';
import { handleAPIError, badRequest, notFound } from '../errors';
import type { Route } from '../types';
import { ACTIVE_ARTIFACT_CSP } from '../artifacts/artifact-raw';
import { ProjectFileNotFoundError, ProjectFilePathError, projectFileContentType, projectFileForRead } from './project-files';
import { projectFilesRoot, readRepoGroup } from './repo-group-workspace';

export function registerProjectFilesRoutes(routes: Route[], dataDir: string): void {
    routes.push({
        method: 'GET',
        pattern: /^\/api\/repo-groups\/([^/]+)\/files\/content$/,
        handler: async (req, res, match) => {
            try {
                const id = decodeURIComponent(match![1]);
                if (!readRepoGroup(dataDir, id)) throw notFound('Project');
                const params = new URL(req.url ?? '', 'http://localhost').searchParams;
                const file = projectFileForRead(projectFilesRoot(dataDir, id), params.get('path') ?? '');
                const headers: Record<string, string | number> = {
                    'Content-Type': projectFileContentType(file.absolute),
                    'Content-Length': file.size,
                    'X-Content-Type-Options': 'nosniff',
                    'Cache-Control': 'no-store',
                    // Active content never runs with the dashboard's origin.
                    'Content-Security-Policy': ACTIVE_ARTIFACT_CSP,
                };
                if (params.get('download') === '1') {
                    headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(file.absolute))}`;
                }
                res.writeHead(200, headers);
                fs.createReadStream(file.absolute).pipe(res);
            } catch (err) {
                if (err instanceof ProjectFilePathError) return handleAPIError(res, badRequest(err.message));
                if (err instanceof ProjectFileNotFoundError) return handleAPIError(res, notFound('File'));
                handleAPIError(res, err);
            }
        },
    });
}
