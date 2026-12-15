/**
 * The REST workspace file preview answers (`GET /workspaces/:id/files/preview`,
 * `?resolve=true`, `/files/html/resolve`) over FileService PreviewFile and
 * ResolveFile, so callers keep their preview shapes. Images come back
 * base64-encoded, as the route sent them. Browser-safe.
 */
import type { Client } from '@connectrpc/connect';
import { PreviewKind, type FileService, type PreviewFileResponse } from './gen/coc/v1/file_pb';

/** The old `/files/preview` JSON answer. */
export interface FilePreviewJson {
    type: 'file' | 'directory' | 'image' | 'image-too-large';
    path: string;
    resolvedWorkspaceId: string;
    fileName?: string;
    dirName?: string;
    entries?: Array<{ name: string; isDirectory: boolean }>;
    totalEntries?: number;
    lines?: string[];
    totalLines?: number;
    truncated?: boolean;
    language?: string;
    mtime?: number;
    content?: string;
    mimeType?: string;
    size?: number;
}

/** The old `/files/preview?resolve=true` JSON answer. */
export interface ResolvedFileJson {
    type: 'file' | 'directory';
    path: string;
    resolvedWorkspaceId: string;
    fileName: string;
    size: number;
}

function base64(bytes: Uint8Array): string {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
}

export function filePreviewJson(res: PreviewFileResponse): FilePreviewJson {
    const base = { path: res.path, resolvedWorkspaceId: res.resolvedRepoId };
    switch (res.kind) {
        case PreviewKind.DIRECTORY:
            return {
                type: 'directory', ...base, dirName: res.name,
                entries: res.entries.map(e => ({ name: e.name, isDirectory: e.isDir })),
                totalEntries: res.totalEntries, truncated: res.truncated,
            };
        case PreviewKind.IMAGE:
            return { type: 'image', ...base, fileName: res.name, mimeType: res.mimeType, content: base64(res.data), size: Number(res.size) };
        case PreviewKind.IMAGE_TOO_LARGE:
            return { type: 'image-too-large', ...base, fileName: res.name, size: Number(res.size) };
        default:
            return {
                type: 'file', ...base, fileName: res.name, lines: res.lines, totalLines: res.totalLines,
                truncated: res.truncated, language: res.language, mtime: res.mtimeMs,
                ...(res.content !== undefined ? { content: res.content } : {}),
            };
    }
}

export function createFilePreviewFacade(rpc: Client<typeof FileService>) {
    return {
        /** A file's first lines (default 20; 0 = all, with `content`), an image, or a folder's entries. */
        async previewWorkspaceFile(ws: string, path: string, options?: { lines?: number; signal?: AbortSignal }): Promise<FilePreviewJson> {
            return filePreviewJson(await rpc.previewFile({ repoId: ws, path, lines: options?.lines }, { signal: options?.signal }));
        },

        /** What a path names, without reading it. */
        async resolveWorkspaceFile(ws: string, path: string, options?: { signal?: AbortSignal }): Promise<ResolvedFileJson> {
            const res = await rpc.resolveFile({ repoId: ws, path }, { signal: options?.signal });
            return { type: res.isDir ? 'directory' : 'file', path: res.path, resolvedWorkspaceId: res.resolvedRepoId, fileName: res.name, size: Number(res.size) };
        },

        /** The real path of an HTML file the server lets the dashboard embed. */
        async resolveWorkspaceHtml(ws: string, path: string, options?: { signal?: AbortSignal }): Promise<{ path: string }> {
            const res = await rpc.resolveFile({ repoId: ws, path, html: true }, { signal: options?.signal });
            return { path: res.path };
        },
    };
}

export type FilePreviewFacade = ReturnType<typeof createFilePreviewFacade>;
