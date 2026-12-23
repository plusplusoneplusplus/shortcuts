/** Which folders outside a workspace may be read, and a project's member roots. */

import * as path from 'path';
import * as os from 'os';
import { isWithinDirectory } from '@plusplusoneplusplus/coc-native';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { isRepoGroupWorkspaceId, resolveRepoGroupMembers } from '../workspaces/repo-group-workspace';

/**
 * Directories outside the workspace that are trusted for **read-only** access.
 * Writes to these directories are always denied.
 */
export const TRUSTED_READ_ONLY_DIRS: string[] = [
    path.join(os.homedir(), '.copilot'),
    // The OS temp directory holds tool-output and other transient files the
    // dashboard needs to read back (e.g. copilot-tool-output-*.txt).
    os.tmpdir(),
];

/** Return true when `target` is inside any of the trusted read-only directories or the server data directory. */
export function isWithinTrustedReadOnlyDir(target: string, dataDir?: string): boolean {
    return (
        TRUSTED_READ_ONLY_DIRS.some(dir => isWithinDirectory(target, dir)) ||
        !!(dataDir && isWithinDirectory(target, dataDir))
    );
}

export interface RepoGroupReadRoot {
    workspaceId: string;
    rootPath: string;
}

/**
 * Resolve the ordered live member roots that a repo-group read may access.
 * Non-group workspaces and stale members contribute no roots.
 */
export async function resolveRepoGroupReadRoots(
    dataDir: string,
    store: ProcessStore,
    workspaceId: string,
): Promise<RepoGroupReadRoot[]> {
    if (!isRepoGroupWorkspaceId(workspaceId)) {
        return [];
    }

    const members = await resolveRepoGroupMembers(dataDir, store, workspaceId);
    return members.flatMap(member => (
        !member.stale && member.rootPath
            ? [{ workspaceId: member.workspaceId, rootPath: path.resolve(member.rootPath) }]
            : []
    ));
}
