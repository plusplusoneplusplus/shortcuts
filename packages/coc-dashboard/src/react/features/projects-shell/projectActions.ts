/**
 * projectActions — the Projects shell's writes, built on existing APIs:
 * a multi-repo or empty project is a repo group; attaching a local folder
 * registers it as a workspace first, then adds it to the group. Remote
 * projects route to their owning server through `baseUrl`.
 */

import { LOCAL_SANDBOX_SERVER_ID, type WorkspaceInfo } from '@plusplusoneplusplus/coc-client';
import { getCocClientFor } from '../../api/cocClient';
import { createRepoGroup, deleteRepoGroup, getRepoGroup, updateRepoGroup } from '../../repos/repoGroupService';
import { registerWorkspace } from '../../repos/repositoryService';

/** Last path segment of a folder path, on either separator. */
export function folderName(folderPath: string): string {
    const trimmed = folderPath.trim().replace(/[\\/]+$/, '');
    const leaf = trimmed.split(/[\\/]/).pop() ?? '';
    return leaf || trimmed;
}

/**
 * Register a folder as a workspace on the given server. The folder must exist
 * there: it is listed first, so a mistyped path fails before anything is saved.
 */
export async function registerFolder(folderPath: string, baseUrl?: string): Promise<WorkspaceInfo> {
    const rootPath = folderPath.trim();
    if (!rootPath) throw new Error('Enter a folder path.');
    await getCocClientFor(baseUrl).workspaces.browseFolders(rootPath);
    return registerWorkspace({ name: folderName(rootPath), rootPath }, baseUrl);
}

/**
 * Create a project (a repo group) with the given members; members may be empty.
 * A project on this server runs its chats in sandboxes here by default, each
 * chat in its own worktrees; Run chats on can switch it back to the folders.
 */
export async function createProject(name: string, members: string[], baseUrl?: string): Promise<WorkspaceInfo> {
    const trimmed = name.trim();
    if (!trimmed) throw new Error('Enter a project name.');
    const { workspace } = await createRepoGroup({
        name: trimmed, members, ...(baseUrl ? {} : { runOn: { serverId: LOCAL_SANDBOX_SERVER_ID } }),
    }, baseUrl);
    return workspace;
}

/** Add workspaces to a multi-repo project, keeping its current members first. */
export async function attachToProject(groupId: string, workspaceIds: string[], baseUrl?: string): Promise<void> {
    const current = await getRepoGroup(groupId, baseUrl);
    const members = [...current.members.map(m => m.workspaceId)];
    for (const id of workspaceIds) if (!members.includes(id)) members.push(id);
    await updateRepoGroup(groupId, { members }, baseUrl);
}

/** Remove one workspace from a multi-repo project; the workspace stays registered. */
export async function detachFromProject(groupId: string, workspaceId: string, baseUrl?: string): Promise<void> {
    const current = await getRepoGroup(groupId, baseUrl);
    await updateRepoGroup(groupId, { members: current.members.map(m => m.workspaceId).filter(id => id !== workspaceId) }, baseUrl);
}

/** Rename a project. */
export async function renameProject(groupId: string, name: string, baseUrl?: string): Promise<void> {
    const trimmed = name.trim();
    if (!trimmed) throw new Error('Enter a project name.');
    await updateRepoGroup(groupId, { name: trimmed }, baseUrl);
}

/** Save the settings dialog: name, icon and color (`null` clears icon or color). */
export async function saveProjectSettings(
    groupId: string,
    values: { name?: string; icon: string | null; color: string | null },
    baseUrl?: string,
): Promise<void> {
    const name = values.name?.trim();
    await updateRepoGroup(groupId, { ...(name ? { name } : {}), icon: values.icon, color: values.color }, baseUrl);
}

/** Archive hides a project under Archived; nothing is deleted. */
export async function setProjectArchived(groupId: string, archived: boolean, baseUrl?: string): Promise<void> {
    await updateRepoGroup(groupId, { archived }, baseUrl);
}

/** Remove the project entry only: its chats, threads, files and member repos stay. */
export async function deleteProject(groupId: string, baseUrl?: string): Promise<void> {
    await deleteRepoGroup(groupId, baseUrl);
}
