/**
 * Workspace file previews and path resolution over FileService PreviewFile /
 * ResolveFile, aimed at the same server (and through the same fetch) as the
 * clone-aware `CocClient` the caller holds. Answers keep the old
 * `/files/preview` JSON shapes (images base64). Connect errors throw as plain
 * `Error`s with the server's message.
 *
 * Downloads stay a REST URL (`workspacePreviewUrl`).
 */

import { ConnectError } from '@connectrpc/connect';
import { FileService, createFilePreviewFacade, type FilePreviewJson, type ResolvedFileJson } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import { targetOf } from './notesGit';
import { createRpcClient } from './rpc';

export type { FilePreviewJson, ResolvedFileJson };

async function call<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (error) {
        if (error instanceof ConnectError) {throw new Error(error.rawMessage || error.message);}
        throw error;
    }
}

export function filePreviews(client: Pick<CocClient, 'options'>) {
    const files = createFilePreviewFacade(createRpcClient(FileService, targetOf(client as CocClient)));
    return {
        previewWorkspaceFile: (ws: string, path: string, options?: { lines?: number; signal?: AbortSignal }): Promise<FilePreviewJson> =>
            call(() => files.previewWorkspaceFile(ws, path, options)),
        resolveWorkspaceFile: (ws: string, path: string, options?: { signal?: AbortSignal }): Promise<ResolvedFileJson> =>
            call(() => files.resolveWorkspaceFile(ws, path, options)),
        resolveWorkspaceHtml: (ws: string, path: string, options?: { signal?: AbortSignal }): Promise<{ path: string }> =>
            call(() => files.resolveWorkspaceHtml(ws, path, options)),
    };
}
