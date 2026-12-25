import { getRemoteCloneKey, parseRemoteCloneKey } from '../../../repos/cloneIdentity';
import { isAbsolutePath } from '../../../utils/path-resolution';
import { workspacePreviewClient } from '../../../shared/file-viewer/workspacePreview';
import { fetchFilePreview } from '../../../shared/file-viewer/fetchFilePreview';
import { FileView, PreviewKind } from '@plusplusoneplusplus/coc-api';
import { getSourceCanvasWorkspaceRelativePath, isSourceCanvasResolveError, resolveSourceCanvasTarget } from '../../chat/source-canvas/resolve';
import { sourceLinkTabInput, sourceLinkWorkspaces, type SourceLinkTabInputArgs } from './unifiedSourceLinks';
import { noteTabInput } from './unifiedNoteTabs';
import { routingRefForPanelOwner } from './unifiedPanelOwnerRouting';
import type { OpenUnifiedTabInput } from './unifiedPanelTabsModel';
import { tr } from '../../../../i18n';

export const OPEN_PANEL_DIRECTORY_EVENT = 'coc-open-panel-directory';
/** Shows the Explorer of the panel scoped to `detail.workspaceId`, full width when the panel is narrow. */
export const SHOW_PANEL_EXPLORER_EVENT = 'coc-show-panel-explorer';
export interface ShowPanelExplorerDetail {
    workspaceId: string;
    toggle?: boolean;
    handled?: boolean;
}

export interface OpenPanelDirectoryDetail {
    scopeWorkspaceId: string;
    chatId: string | null;
    ownerWorkspaceId: string;
    ownerRoutingRef?: string | null;
    path: string;
    handled?: boolean;
}

export type ChatFileLinkTarget =
    | { type: 'tab'; input: OpenUnifiedTabInput }
    | { type: 'directory'; detail: OpenPanelDirectoryDetail };

/** Probe group ownership without reading bytes or granting a group write route. */
export async function resolveChatFileLink(
    args: SourceLinkTabInputArgs, signal: AbortSignal,
): Promise<ChatFileLinkTarget> {
    const candidates = sourceLinkWorkspaces(args.workspaces, args.sourceSelectionId);
    let ref = args.fileRef;
    let forceSourceViewer = args.forceSourceViewer === true;
    const resolved = resolveSourceCanvasTarget(ref, candidates);
    if (isSourceCanvasResolveError(resolved)) throw new Error(resolved.error);
    const group = resolved.wsId.startsWith('group-');
    let directory = ref.kind === 'dir';
    if (group || directory) {
        const owner = candidates.find(ws => ws.id === resolved.wsId);
        const route = getRemoteCloneKey(owner)
            ?? routingRefForPanelOwner(args.sourceSelectionId ?? null, resolved.wsId);
        const metadata = await fetchFilePreview(workspacePreviewClient(resolved.wsId, route), resolved.wsId, resolved.path, { view: FileView.STAT, signal });
        if (!isAbsolutePath(metadata.path) || !metadata.resolvedRepoId
            || (metadata.kind !== PreviewKind.FILE && metadata.kind !== PreviewKind.DIRECTORY)) {
            throw new Error(tr('repoDetail.theFileOwnerCouldNotBe'));
        }
        ref = { ...ref, fullPath: metadata.path, wsId: metadata.resolvedRepoId, sourceFilePath: undefined };
        directory = metadata.kind === PreviewKind.DIRECTORY;
        // Group Markdown remains read-only, even when its member is now known.
        forceSourceViewer ||= group;
    }
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');

    if (directory) {
        const sourceRemote = parseRemoteCloneKey(args.sourceSelectionId);
        const owner = candidates.find(ws => ws.id === ref.wsId);
        const path = getSourceCanvasWorkspaceRelativePath(ref.fullPath, owner?.rootPath);
        if (!owner || isAbsolutePath(path)) throw new Error(tr('repoDetail.thisFolderIsOutsideTheWorkspace'));
        return {
            type: 'directory',
            detail: {
                scopeWorkspaceId: args.scopeWorkspaceId,
                chatId: args.chatId,
                ownerWorkspaceId: owner.id,
                ownerRoutingRef: getRemoteCloneKey(owner)
                    ?? routingRefForPanelOwner(sourceRemote ? args.sourceSelectionId : null, owner.id),
                path,
            },
        };
    }
    const input = ref.kind === 'note' && !forceSourceViewer
        ? noteTabInput({ ...args, fileRef: ref, workspaces: candidates })
        : sourceLinkTabInput({ ...args, fileRef: { ...ref, kind: 'code' }, workspaces: candidates, forceSourceViewer });
    if (!input) throw new Error(tr('repoDetail.noWorkspaceCanOpenThisFile'));
    return { type: 'tab', input };
}
