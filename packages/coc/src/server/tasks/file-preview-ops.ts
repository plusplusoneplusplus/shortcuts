/**
 * Workspace file previews and path resolution, shared by FileService
 * GetFile preview views and the raw download / HTML routes. Which paths may
 * be read and what a preview shows is coc-native's {@link WorkspacePreviews};
 * this looks up the workspace, its project members and its sandbox checkouts.
 */

import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { FilePreviewError, WorkspacePreviews, type FilePreview, type PreviewTarget, type ResolvedFile } from '@plusplusoneplusplus/coc-native';
import { isRepoGroupWorkspaceId } from '../workspaces/repo-group-workspace';
import { resolveRepoGroupReadRoots, TRUSTED_READ_ONLY_DIRS } from './tasks-handler-utils';
import { sandboxCheckoutRoots } from '../sandboxes/sandbox-repo-ids';

export interface FilePreviewOps {
    /** Resolves and checks a path; throws FilePreviewError (404 when it doesn't exist). */
    target(workspaceId: string, filePath: string): Promise<PreviewTarget>;
    /** A file's first `lines` lines (default 20, 0 = all, at most 500), an image, or a folder's first entries. */
    preview(workspaceId: string, filePath: string, lines?: number): Promise<FilePreview>;
    /** What a path names, without reading it. */
    resolve(workspaceId: string, filePath: string): Promise<ResolvedFile>;
    /** The real path of an HTML file that may be embedded as a sandboxed preview. */
    resolveHtml(workspaceId: string, filePath: string): Promise<string>;
    workspace(workspaceId: string): Promise<WorkspaceInfo>;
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
        workspace,
        target: async (id, filePath) => (await previews(id)).target(filePath),
        preview: async (id, filePath, lines) => (await previews(id)).preview(filePath, lines),
        resolve: async (id, filePath) => (await previews(id)).resolve(filePath),
        resolveHtml: async (id, filePath) => (await previews(id)).html(filePath),
    };
}
