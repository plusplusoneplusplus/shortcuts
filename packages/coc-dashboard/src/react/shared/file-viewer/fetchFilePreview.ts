import { create } from '@bufbuild/protobuf';
import { FilePreviewSchema, FileService, FileView, RootKind, type FilePreview } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '../../api/coc-client';
import { createRpcClient, rpcTargetOf } from '../../api/rpc';

/**
 * FileService.GetFile with a view on a repo (or project) path, through the
 * server the client reaches: a preview (default), what the path names (STAT),
 * or an HTML check (HTML).
 */
export async function fetchFilePreview(
    client: Pick<CocClient, 'options'>, repoId: string, path: string,
    options: { view?: FileView; lines?: number; signal?: AbortSignal } = {},
): Promise<FilePreview> {
    const res = await createRpcClient(FileService, rpcTargetOf(client)).getFile(
        { root: { kind: RootKind.REPO, id: repoId }, path, view: options.view ?? FileView.PREVIEW, lines: options.lines },
        { signal: options.signal },
    );
    return res.preview ?? create(FilePreviewSchema);
}

