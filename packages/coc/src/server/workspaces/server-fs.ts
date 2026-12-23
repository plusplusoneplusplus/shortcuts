/**
 * Trusted read-only file reads for FileService on ROOT_KIND_SERVER. The
 * reading (and the repo folder picker) is coc-native's
 * (`packages/coc-native/src/server-folders.ts`); which paths are trusted is
 * decided here.
 */

import { isWithinDirectory, readServerFile, resolveServerPath, ServerFsError, type ServerFile } from '@plusplusoneplusplus/coc-native';
import { isWithinTrustedReadOnlyDir } from '../tasks/tasks-handler-utils';

export interface ServerFsOptions {
    dataDir?: string;
    workspaceProvider?: {
        getWorkspaces(): Promise<Array<{ rootPath: string }>>;
    };
}

async function isWithinRegisteredWorkspace(target: string, options?: ServerFsOptions): Promise<boolean> {
    const workspaces = await options?.workspaceProvider?.getWorkspaces() ?? [];
    return workspaces.some(({ rootPath }) => rootPath && isWithinDirectory(target, rootPath));
}

/** Read a file under the data folder or a registered repo (read-only, at most 1 MiB). */
export async function readTrustedServerFile(rawPath: string, options?: ServerFsOptions): Promise<ServerFile> {
    if (!rawPath.trim()) {throw new ServerFsError('File not found', 404);}
    const resolved = resolveServerPath(rawPath);
    if (!isWithinTrustedReadOnlyDir(resolved, options?.dataDir) && !(await isWithinRegisteredWorkspace(resolved, options))) {
        throw new ServerFsError('Path is outside trusted directories', 403);
    }
    return readServerFile(resolved);
}
