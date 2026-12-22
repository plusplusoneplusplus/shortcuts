import { rawFilePath } from '@plusplusoneplusplus/coc-shared/coc';
import { getCocClientFor } from '../../api/cocClient';
import { resolveCloneRoute } from '../../repos/cloneRegistry';
import { getApiBase } from '../../utils/config';
import { toFileBlob } from '../../features/chat/source-canvas/previewResponse';
import { fetchFilePreview } from './fetchFilePreview';
import { tr } from '../../../i18n';

/** Workspace-authorized, read-only paths; never sent to the writable repo blob API. */
export const WORKSPACE_PREVIEW_PREFIX = '__workspace_preview__:';

export function workspacePreviewClient(workspaceId: string, routingRef?: string | null) {
    const route = resolveCloneRoute(routingRef === undefined ? workspaceId : routingRef);
    if (route.kind === 'unresolved-remote') throw new Error(tr('shared.theOwningRemoteServerIsUnavailable'));
    return getCocClientFor(route.kind === 'remote' ? route.baseUrl : undefined);
}

export function workspacePreviewUrl(workspaceId: string, path: string, routingRef?: string | null): string {
    return `${workspaceFileApiBase(workspaceId, routingRef)}${rawFilePath({ root: 'repo', id: workspaceId, download: true, path })}`;
}

export function workspaceFileApiBase(workspaceId: string, routingRef?: string | null): string {
    const route = resolveCloneRoute(routingRef === undefined ? workspaceId : routingRef);
    if (route.kind === 'unresolved-remote') throw new Error(tr('shared.theOwningRemoteServerIsUnavailable'));
    const base = route.kind === 'remote' ? `${route.baseUrl.replace(/\/+$/, '')}/api` : getApiBase();
    return base;
}

export async function readWorkspacePreview(
    workspaceId: string, path: string, routingRef: string | null | undefined, signal: AbortSignal,
) {
    return toFileBlob(await fetchFilePreview(workspacePreviewClient(workspaceId, routingRef), workspaceId, path, { lines: 0, signal }));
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
            return `${base}${rawFilePath({ root: 'repo', id: workspaceId, path })}`;
        } catch {
            return null;
        }
    };
}
