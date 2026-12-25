/**
 * Which files of a workspace the raw download and HTML routes may serve. The
 * rules are coc-native's {@link WorkspacePreviews}; this looks up the
 * workspace, its project members and its sandbox checkouts.
 */

import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { FilePreviewError, WorkspacePreviews, type PreviewTarget } from '@plusplusoneplusplus/coc-native';
import { isRepoGroupWorkspaceId } from '../workspaces/repo-group-workspace';
import { resolveRepoGroupReadRoots, TRUSTED_READ_ONLY_DIRS } from './tasks-handler-utils';
import { sandboxCheckoutRoots } from '../sandboxes/sandbox-repo-ids';

export interface FilePreviewOps {
    /** Resolves and checks a path; throws FilePreviewError (404 when it doesn't exist). */
    target(workspaceId: string, filePath: string): Promise<PreviewTarget>;
    /** The real path of an HTML file that may be embedded as a sandboxed preview. */
    resolveHtml(workspaceId: string, filePath: string): Promise<string>;
}

export function createFilePreviewOps(store: ProcessStore, dataDir: string): FilePreviewOps {
    const workspace = async (id: string): Promise<WorkspaceInfo> => {
        const ws = (await store.getWorkspaces()).find(w => w.id === id);
        if (!ws) {throw new FilePreviewError(404, 'Workspace not found');}
        return ws;
    };
    const previews = async (id: string): Promise<WorkspacePreviews> => {
        const ws = await workspace(id);
        return new WorkspacePreviews({
            dataDir,
            workspaceId: ws.id,
            rootPath: ws.rootPath,
            isProject: isRepoGroupWorkspaceId(ws.id),
            members: await resolveRepoGroupReadRoots(dataDir, store, ws.id),
            checkouts: sandboxCheckoutRoots(store, ws.id),
            trustedDirs: TRUSTED_READ_ONLY_DIRS,
        });
    };

    return {
        target: async (id, filePath) => (await previews(id)).target(filePath),
        resolveHtml: async (id, filePath) => (await previews(id)).html(filePath),
    };
}
