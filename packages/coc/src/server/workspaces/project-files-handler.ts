/**
 * Project files raw bytes (`GET /api/raw?root=project-files&id=<project>&path=`,
 * `download=1` to save), so the browser can open and download a file by URL.
 * Every other project files call (list, write, folders, move, pin, delete) is
 * FileService's PROJECT_FILES root (`rpc/file-service.ts` over
 * `project-file-ops.ts`).
 */

import * as fs from 'fs';
import * as path from 'path';
import { handleAPIError, badRequest, notFound } from '../errors';
import type { Route } from '../types';
import { registerRawRoot } from '../raw/raw-route';
import { ACTIVE_ARTIFACT_CSP } from '../artifacts/artifact-raw';
import { ProjectFileNotFoundError, ProjectFilePathError, projectFileContentType, projectFileForRead } from '@plusplusoneplusplus/coc-native';
import { projectFilesRoot, readRepoGroup } from './repo-group-workspace';

export function registerProjectFilesRoutes(routes: Route[], dataDir: string): void {
    registerRawRoot(routes, 'project-files', async (_req, res, params) => {
        try {
            const id = params.get('id') ?? '';
            if (!readRepoGroup(dataDir, id)) throw notFound('Project');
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
    });
}
