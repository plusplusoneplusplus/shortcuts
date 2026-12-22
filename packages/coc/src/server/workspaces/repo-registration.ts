/**
 * Registering a folder as a repo (workspace) and forgetting it, shared by
 * POST/DELETE /api/workspaces and ProjectService.CreateRepo/DeleteRepo.
 */
import * as os from 'os';
import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { computeWorkspaceId } from '@plusplusoneplusplus/coc-native';
import { detectRemoteUrl } from '@plusplusoneplusplus/coc-native';
import { disposeLanguageServersForWorkspace } from '../language-servers/active';

export interface RepoFolderInput {
    name: string;
    rootPath: string;
    /** Explicit id (virtual workspaces, imports); else derived from this machine and the path. */
    id?: string;
    color?: string;
    /** Detected from the folder's git remote when unset. */
    remoteUrl?: string;
}

/**
 * Registers the folder and answers its workspace. The id is machine-scoped
 * (hostname + root path) unless given, so registering the same folder again
 * updates the same workspace.
 */
export async function registerRepoFolder(store: ProcessStore, input: RepoFolderInput): Promise<WorkspaceInfo> {
    const remoteUrl = input.remoteUrl || await detectRemoteUrl(input.rootPath);
    const id = input.id?.trim() || computeWorkspaceId(os.hostname(), input.rootPath);
    const workspace: WorkspaceInfo = { id, name: input.name, rootPath: input.rootPath, color: input.color, remoteUrl };
    await store.registerWorkspace(workspace);
    return workspace;
}

/** Forgets the workspace and stops its language servers; false when it was unknown. */
export async function removeRepoFolder(store: ProcessStore, id: string): Promise<boolean> {
    if (!(await store.removeWorkspace(id))) {return false;}
    // Language servers are child processes rooted in the workspace
    // directory; a removed workspace must not leave one running.
    await disposeLanguageServersForWorkspace(id);
    return true;
}
