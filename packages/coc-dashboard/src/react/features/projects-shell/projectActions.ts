/**
 * projectActions — the Projects shell's writes, built on existing APIs:
 * a multi-repo or empty project is a repo group; attaching a local folder
 * registers it as a workspace first, then adds it to the group. Remote
 * projects route to their owning server through `baseUrl`.
 */

import { LOCAL_SANDBOX_SERVER_ID, type WorkspaceInfo } from '@plusplusoneplusplus/coc-shared/coc';
import { ChatMode, ChatService, type Project } from '@plusplusoneplusplus/coc-api';
import { getCocClientFor } from '../../api/cocClient';
import { createRpcClient, rpcTargetForBaseUrl } from '../../api/rpc';
import { createRepoGroup, deleteRepoGroup, getRepoGroup, projectRpc, updateProject, type ProjectFields } from '../../repos/repoGroupService';
import { registerWorkspace } from '../../repos/repositoryService';
import { workspaceInfoFromRepo } from '../../repos/projectRepos';
import { serverFiles } from '../repo-detail/explorer/repoFiles';
import { pinProjectFile, uploadProjectFile } from './projectFilesService';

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
    await serverFiles(getCocClientFor(baseUrl)).listFolders(rootPath);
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
    const project = await createRepoGroup({
        name: trimmed, repoIds: members, ...(baseUrl ? {} : { runServerId: LOCAL_SANDBOX_SERVER_ID }),
    }, baseUrl);
    // The project's workspace row, as the repo list shows it.
    const { repos } = await projectRpc(baseUrl).listRepos({ ids: [project.id], all: true });
    return repos[0] ? workspaceInfoFromRepo(repos[0]) : { id: project.id, name: project.name, rootPath: '', virtual: true } as WorkspaceInfo;
}

/** Add workspaces to a multi-repo project, keeping its current members first. */
export async function attachToProject(groupId: string, workspaceIds: string[], baseUrl?: string): Promise<void> {
    const current = await getRepoGroup(groupId, baseUrl);
    const members = current.repos.map(r => r.id);
    for (const id of workspaceIds) if (!members.includes(id)) members.push(id);
    await updateProject(groupId, { repos: members.map(id => ({ id })) }, ['repos'], baseUrl);
}

/** Remove one workspace from a multi-repo project; the workspace stays registered. */
export async function detachFromProject(groupId: string, workspaceId: string, baseUrl?: string): Promise<void> {
    const current = await getRepoGroup(groupId, baseUrl);
    await updateProject(groupId, { repos: current.repos.filter(r => r.id !== workspaceId).map(r => ({ id: r.id })) }, ['repos'], baseUrl);
}

/** Rename a project. */
export async function renameProject(groupId: string, name: string, baseUrl?: string): Promise<void> {
    const trimmed = name.trim();
    if (!trimmed) throw new Error('Enter a project name.');
    await updateProject(groupId, { name: trimmed }, ['name'], baseUrl);
}

/** Save the Icon and color dialog (`null` clears icon or color). */
export async function saveProjectAppearance(
    groupId: string,
    values: { icon: string | null; color: string | null },
    baseUrl?: string,
): Promise<void> {
    await updateProject(groupId, { icon: values.icon ?? '', color: values.color ?? '' }, ['icon', 'color'], baseUrl);
}

/** Window event fired after a project's settings are saved: `detail.groupId`. */
export const PROJECT_SETTINGS_SAVED_EVENT = 'coc:project-settings-saved';

/** Save one change from the Project settings dialog (`paths` names the fields), then tell open views to reload. */
export async function saveProjectSettingsPatch(
    groupId: string,
    fields: ProjectFields,
    paths: string[],
    baseUrl?: string,
): Promise<Project> {
    const details = await updateProject(groupId, fields, paths, baseUrl);
    window.dispatchEvent(new CustomEvent(PROJECT_SETTINGS_SAVED_EVENT, { detail: { groupId } }));
    return details;
}

const nowTimestamp = () => ({ seconds: BigInt(Math.floor(Date.now() / 1000)), nanos: 0 });

/** Archive hides a project under Archived; nothing is deleted. */
export async function setProjectArchived(groupId: string, archived: boolean, baseUrl?: string): Promise<void> {
    await updateProject(groupId, archived ? { archivedAt: nowTimestamp() } : {}, ['archived_at'], baseUrl);
}

/** Remove the project entry only: its chats, threads, files and member repos stay. */
export async function deleteProject(groupId: string, baseUrl?: string): Promise<void> {
    await deleteRepoGroup(groupId, baseUrl);
}

/** Pin or unpin a project on its server, so every client shows the same Pinned list. */
export async function setProjectPinned(projectId: string, pinned: boolean, baseUrl?: string): Promise<void> {
    await projectRpc(baseUrl).updateProject({ project: { id: projectId, pinned }, updateMask: { paths: ['pinned'] } });
}

/**
 * Pause or resume a project. Pausing stops every running turn in the project
 * chat and its local threads and holds new ones; resuming lets them run and
 * tells each stopped chat to continue.
 */
export async function setProjectPaused(projectId: string, paused: boolean, baseUrl?: string): Promise<void> {
    await projectRpc(baseUrl).updateProject({
        project: { id: projectId, ...(paused ? { pausedAt: nowTimestamp() } : {}) },
        updateMask: { paths: ['paused_at'] },
    });
}

/** Stop the project chat's turn and close its provider process; its next turn starts a new one on the same session. */
export async function restartProjectChat(projectId: string, baseUrl?: string): Promise<void> {
    await projectRpc(baseUrl).restartProjectChat({ projectId });
}

/** Clear the orchestrator's conversation and provider session, retaining the chat identity. */
export async function resetProjectChat(projectId: string, baseUrl?: string): Promise<void> {
    await projectRpc(baseUrl).resetProjectChat({ projectId });
}

/** Move a project to a place in its server's project order (drag and drop); the ones between shift by one. */
export async function moveProject(projectId: string, sortOrder: number, baseUrl?: string): Promise<void> {
    await projectRpc(baseUrl).updateProject({ project: { id: projectId, sortOrder }, updateMask: { paths: ['sort_order'] } });
}

/**
 * Hand a new project its goal: dropped files go into the project files folder
 * and are pinned, then the goal starts the project chat (the coordinator),
 * naming the files. Returns the new chat's id.
 */
export async function startProjectWithGoal(projectId: string, goal: string, files: readonly File[], baseUrl?: string): Promise<string> {
    const text = goal.trim();
    if (!text) throw new Error('Describe what you want to work on.');
    const saved: string[] = [];
    for (const file of files) {
        const entry = await uploadProjectFile(projectId, '', file, baseUrl);
        await pinProjectFile(projectId, entry.path, true, baseUrl);
        saved.push(entry.path);
    }
    const res = await createRpcClient(ChatService, rpcTargetForBaseUrl(baseUrl)).createChat({
        projectId, mode: ChatMode.ASK, text: goalPrompt(text, saved),
    });
    const id = res.chat?.id;
    if (!id) throw new Error('The project chat did not start.');
    return id;
}

/** The project chat's first message: the goal, then the files it came with. */
export function goalPrompt(goal: string, files: readonly string[]): string {
    const text = goal.trim();
    if (files.length === 0) return text;
    return `${text}\n\nFiles I added to the project files (pinned): ${files.map(f => `\`${f}\``).join(', ')}`;
}
