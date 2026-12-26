import * as os from 'os';
import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { computeWorkspaceId } from '@plusplusoneplusplus/coc-native';
import { detectRemoteUrl } from '@plusplusoneplusplus/coc-native';

/**
 * Registers the folder and answers its workspace. The id is machine-scoped
 * (hostname + root path), so registering the same folder again
 * updates the same workspace.
 */
export async function registerRepoFolder(store: ProcessStore, input: { name: string; rootPath: string }): Promise<WorkspaceInfo> {
    const remoteUrl = await detectRemoteUrl(input.rootPath);
    const workspace: WorkspaceInfo = { ...input, id: computeWorkspaceId(os.hostname(), input.rootPath), remoteUrl };
    await store.registerWorkspace(workspace);
    return workspace;
}
