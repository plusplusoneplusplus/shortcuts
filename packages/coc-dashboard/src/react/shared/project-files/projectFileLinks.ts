/**
 * Project file links across servers.
 *
 * A project's shared files live in `<dataDir>/repos/<groupId>/files/` on the
 * server that owns the project. A chat on that server names them by that
 * server's absolute path, which means nothing on the computer viewing the
 * dashboard. This module maps such a path to the project row (server + project
 * id) whose files folder holds it, so the file opens through that server's
 * guarded preview route, never through the page-origin server.
 *
 * Rules, in order:
 *  - Content attributed to a server (a thread result names its thread's
 *    server) resolves only against that server's projects. A remote attribution
 *    with no match is an error: a local file of the same name is never used.
 *  - A chat on a remote clone resolves only against its own server's projects.
 *  - A local chat keeps local paths local. A path outside every local root
 *    routes to a remote project only when exactly one project files folder,
 *    across all servers, holds it; more than one is reported as ambiguous.
 *
 * Only plain relative paths inside `files/` match (no `.`/`..`/empty segment).
 * The owning server checks the path again (realpath containment) on read.
 */

import { toForwardSlashes } from '@plusplusoneplusplus/coc-core/platform/path-utils';
import { getRemoteCloneKey, getWorkspaceSelectionId, parseRemoteCloneKey } from '../../repos/cloneIdentity';
import { getRemoteGroupWorkspacesSnapshot, isRemoteWorkspace, type RemoteWorkspaceInfo } from '../../repos/remoteWorkspaceAggregation';
import { isRepoGroupWorkspaceId } from '../../repos/virtualWorkspaceIds';
import { isAbsolutePath } from '../../utils/path-resolution';
import { getDashboardTopology } from '../dashboard-discovery/topology';
import { WORKSPACE_PREVIEW_PREFIX } from '../file-viewer/workspacePreview';
import type { OpenUnifiedTabInput } from '../../features/repo-detail/unified-right-panel/unifiedPanelTabsModel';

/** The project files folder name inside a project's own CoC folder. */
export const PROJECT_FILES_DIR = 'files';

/** A project as link routing needs it. */
export interface ProjectFileGroup {
    id: string;
    rootPath: string;
    /** Clone key for a remote project, else the bare project id. */
    selectionId: string;
    remote: boolean;
    serverId?: string;
    serverIdentity?: string;
    serverLabel?: string;
    offline?: boolean;
}

export interface ProjectFileLinkScope {
    /** Durable identity of the server the content came from (thread results). */
    serverIdentity?: string;
    /** The page-origin server's identity, to tell a local attribution apart. */
    localServerIdentity?: string;
    /** Selection that owns the chat; a remote clone key scopes to that server. */
    ownerSelectionId?: string | null;
    /** Root paths of local workspaces; a path inside one stays local. */
    localRoots: ReadonlyArray<string>;
}

export type ProjectFileLinkRoute =
    | { kind: 'project-file'; group: ProjectFileGroup; relativePath: string; absolutePath: string }
    | { kind: 'error'; message: string };

function normalize(p: string): string {
    return toForwardSlashes(p).replace(/\/+$/, '');
}

function caseInsensitive(root: string): boolean {
    return /^[a-z]:\//i.test(root) || root.startsWith('//');
}

/** Path of `filePath` inside `root`, or null. Empty string when equal. */
function relativeInside(filePath: string, root: string): string | null {
    const file = normalize(filePath);
    const base = normalize(root);
    if (!base) {return null;}
    const [f, b] = caseInsensitive(base) ? [file.toLowerCase(), base.toLowerCase()] : [file, base];
    if (f === b) {return '';}
    return f.startsWith(`${b}/`) ? file.slice(base.length + 1) : null;
}

/** A plain relative path: no empty, `.` or `..` segment, no control characters. */
export function isSafeProjectFileRelativePath(relative: string): boolean {
    return relative.length > 0 && relative.length <= 2_000
        && !/[\u0000-\u001f\u007f\\]/.test(relative)
        && relative.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..');
}

/** Project rows from local and aggregated remote workspaces (non-projects ignored). */
export function projectFileGroups(
    local: ReadonlyArray<{ id: string; rootPath?: string | null }>,
    remote: ReadonlyArray<RemoteWorkspaceInfo>,
): ProjectFileGroup[] {
    const out: ProjectFileGroup[] = [];
    const seen = new Set<string>();
    for (const ws of local) {
        if (isRemoteWorkspace(ws) || !isRepoGroupWorkspaceId(ws.id) || !ws.rootPath || seen.has(ws.id)) {continue;}
        seen.add(ws.id);
        out.push({ id: ws.id, rootPath: ws.rootPath, selectionId: ws.id, remote: false });
    }
    for (const ws of remote) {
        if (!isRepoGroupWorkspaceId(ws.id) || !ws.rootPath) {continue;}
        const selectionId = getRemoteCloneKey(ws) ?? getWorkspaceSelectionId(ws);
        if (seen.has(selectionId)) {continue;}
        seen.add(selectionId);
        out.push({
            id: ws.id,
            rootPath: ws.rootPath,
            selectionId,
            remote: true,
            serverId: ws.remote.serverId,
            ...(ws.remote.serverIdentity ? { serverIdentity: ws.remote.serverIdentity } : {}),
            serverLabel: ws.remote.serverLabel,
            offline: ws.remote.offline || ws.remote.connection !== 'online',
        });
    }
    return out;
}

function serverName(group: ProjectFileGroup): string {
    return group.serverLabel || group.serverId || 'its server';
}

/**
 * Route an absolute path to the project files folder that holds it.
 * `null` means "not a cross-server project file": the caller keeps its normal
 * resolution. An `error` must be shown instead of opening anything.
 */
export function routeProjectFileLink(
    filePath: string,
    groups: ReadonlyArray<ProjectFileGroup>,
    scope: ProjectFileLinkScope,
): ProjectFileLinkRoute | null {
    if (!isAbsolutePath(filePath)) {return null;}
    const matchesIn = (candidates: ReadonlyArray<ProjectFileGroup>) => candidates.flatMap(group => {
        const relativePath = relativeInside(filePath, `${normalize(group.rootPath)}/${PROJECT_FILES_DIR}`);
        return relativePath !== null && isSafeProjectFileRelativePath(relativePath)
            ? [{ group, relativePath }] : [];
    });
    const pick = (matches: ReturnType<typeof matchesIn>): ProjectFileLinkRoute => {
        if (matches.length > 1) {
            return { kind: 'error', message: 'More than one server has a project file at this path, so it was not opened.' };
        }
        const [{ group, relativePath }] = matches;
        if (group.offline) {
            return { kind: 'error', message: `This project file is on ${serverName(group)}, which is offline. Reconnect it and try again.` };
        }
        return {
            kind: 'project-file', group, relativePath,
            absolutePath: `${normalize(group.rootPath)}/${PROJECT_FILES_DIR}/${relativePath}`,
        };
    };

    const attributed = scope.serverIdentity?.trim();
    if (attributed && attributed !== scope.localServerIdentity) {
        const matches = matchesIn(groups.filter(group => group.remote && group.serverIdentity === attributed));
        if (matches.length > 0) {return pick(matches);}
        return { kind: 'error', message: 'This file is on another server and is not in a project files folder there, so it cannot be opened here.' };
    }
    if (attributed) {return null;} // Attributed to this server: normal local resolution.

    const owner = parseRemoteCloneKey(scope.ownerSelectionId);
    if (owner) {
        const matches = matchesIn(groups.filter(group => group.remote && group.serverId === owner.serverId));
        return matches.length > 0 ? pick(matches) : null;
    }

    if (scope.localRoots.some(root => relativeInside(filePath, root) !== null)) {return null;}
    const matches = matchesIn(groups.filter(group => group.remote));
    return matches.length > 0 ? pick(matches) : null;
}

/** The page-origin server's durable identity, once observed. */
export function localServerIdentity(): string | undefined {
    return getDashboardTopology().servers.find(server => server.serverKind === 'local')?.serverIdentity;
}

/**
 * {@link routeProjectFileLink} against the current dashboard: the given local
 * workspaces (local projects included) plus every aggregated remote project.
 */
export function routeProjectFileLinkNow(
    filePath: string,
    localWorkspaces: ReadonlyArray<{ id: string; rootPath?: string | null }>,
    scope: { serverIdentity?: string; ownerSelectionId?: string | null },
): ProjectFileLinkRoute | null {
    const local = localWorkspaces.filter(ws => !isRemoteWorkspace(ws));
    return routeProjectFileLink(filePath, projectFileGroups(local, getRemoteGroupWorkspacesSnapshot()), {
        ...scope,
        localServerIdentity: localServerIdentity(),
        localRoots: local.flatMap(ws => (ws.rootPath ? [ws.rootPath] : [])),
    });
}

/** A read-only file tab for a routed project file, read through its owning server. */
export function projectFileTabInput(
    route: Extract<ProjectFileLinkRoute, { kind: 'project-file' }>,
    chatId: string | null,
    line?: number,
    endLine?: number,
): OpenUnifiedTabInput {
    return {
        kind: 'file',
        ownerWorkspaceId: route.group.id,
        ownerRoutingRef: route.group.remote ? route.group.selectionId : null,
        chatId,
        resourceId: WORKSPACE_PREVIEW_PREFIX + route.absolutePath,
        label: route.relativePath.split('/').pop() || route.relativePath,
        ...(route.group.remote && route.group.serverLabel ? { repoLabel: route.group.serverLabel } : {}),
        ...(line === undefined ? {} : { line, endLine: endLine ?? line }),
    };
}
