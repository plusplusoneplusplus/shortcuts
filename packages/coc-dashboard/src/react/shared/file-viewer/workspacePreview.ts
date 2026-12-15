import { getCocClientFor } from '../../api/cocClient';
import { resolveCloneRoute } from '../../repos/cloneRegistry';
import { getApiBase } from '../../utils/config';
import { toFileBlob } from '../../features/chat/source-canvas/previewResponse';
import { filePreviews } from '../../api/filePreviews';

/** Workspace-authorized, read-only paths; never sent to the writable repo blob API. */
export const WORKSPACE_PREVIEW_PREFIX = '__workspace_preview__:';

export function workspacePreviewClient(workspaceId: string, routingRef?: string | null) {
    const route = resolveCloneRoute(routingRef === undefined ? workspaceId : routingRef);
    if (route.kind === 'unresolved-remote') throw new Error('The owning remote server is unavailable.');
    return getCocClientFor(route.kind === 'remote' ? route.baseUrl : undefined);
}

export function workspacePreviewUrl(workspaceId: string, path: string, routingRef?: string | null): string {
    return `${workspaceFileApiBase(workspaceId, routingRef)}/workspaces/${encodeURIComponent(workspaceId)}/files/preview?path=${encodeURIComponent(path)}&download=true`;
}

export function workspaceFileApiBase(workspaceId: string, routingRef?: string | null): string {
    const route = resolveCloneRoute(routingRef === undefined ? workspaceId : routingRef);
    if (route.kind === 'unresolved-remote') throw new Error('The owning remote server is unavailable.');
    const base = route.kind === 'remote' ? `${route.baseUrl.replace(/\/+$/, '')}/api` : getApiBase();
    return base;
}

export async function readWorkspacePreview(
    workspaceId: string, path: string, routingRef: string | null | undefined, signal: AbortSignal,
) {
    const result = await filePreviews(workspacePreviewClient(workspaceId, routingRef))
        .previewWorkspaceFile(workspaceId, path, { lines: 0, signal });
    if (!result || typeof result !== 'object') throw new Error('Invalid file preview.');
    return toFileBlob(result);
}

/** The path a document's relative image reference points at, `/`-separated. */
export function resolveDocumentImagePath(documentPath: string, src: string): string {
    const target = src.replace(/[?#].*$/, '');
    let decoded = target;
    try { decoded = decodeURIComponent(target); } catch { /* keep as written */ }
    if (decoded.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(decoded)) return decoded;
    const base = documentPath.replace(/\\/g, '/').split('/').slice(0, -1);
    const absolute = documentPath.startsWith('/');
    const parts = [...base];
    for (const segment of decoded.replace(/\\/g, '/').split('/')) {
        if (!segment || segment === '.') continue;
        if (segment === '..') { if (parts.length > (absolute ? 1 : 0)) parts.pop(); continue; }
        parts.push(segment);
    }
    return parts.join('/');
}

/**
 * Image resolver for a Markdown document shown from a workspace: relative image
 * paths load through the workspace image route of the server that owns the file.
 */
export function workspaceImageResolver(workspaceId: string, documentPath: string, routingRef?: string | null) {
    return (src: string): string | null => {
        try {
            const base = workspaceFileApiBase(workspaceId, routingRef);
            const path = resolveDocumentImagePath(documentPath, src);
            return `${base}/workspaces/${encodeURIComponent(workspaceId)}/files/image?path=${encodeURIComponent(path)}`;
        } catch {
            return null;
        }
    };
}
