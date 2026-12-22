/**
 * Open a clicked `canvas://<id>` or `artifact://<id>` link as a tab in the unified panel.
 *
 * Shared by the markdown file viewer and the Notes editor. The tab is the same one the inline embed's "Open in panel"
 * and the "+" menu file, so the three paths never create duplicate tabs. A canvas tab belongs to a chat, so with no
 * panel or no visible chat the click declines instead of filing an unowned tab.
 */

import type { UnifiedPanelHost } from './unifiedPanelHost';
import { canvasEmbedTabInput, type CanvasEmbedWorkspace } from './unifiedCanvasEmbeds';
import { openUnifiedPanelTab } from './unifiedPanelOpen';
import type { CanvasReferenceOwner } from '@plusplusoneplusplus/coc-shared/coc';
import { canvasReferenceRoute } from '../../../shared/reportedCanvasOwners';
import { tr } from '../../../../i18n';

export const CANVAS_LINK_NO_CHAT_MESSAGE = tr('repoDetail.openAChatInThisRepo');

export interface OpenCanvasLinkArgs {
    canvasId: string;
    /** Written as `artifact://`: open the Artifact page. */
    artifact?: boolean;
    owner?: CanvasReferenceOwner;
    /** The clone that owns the markdown resource (a member clone, never a group id). */
    ownerWorkspaceId: string;
    host: UnifiedPanelHost | null;
    workspaces?: readonly CanvasEmbedWorkspace[];
}

export function openCanvasLink(args: OpenCanvasLinkArgs): { ok: true } | { ok: false; reason: string } {
    const { host } = args;
    const source = args.owner ? canvasReferenceRoute(args.owner) : undefined;
    if (args.owner && !source) return { ok: false, reason: tr('repoDetail.artifactSourceServerUnavailableReconnectIt') };
    const input = host === null ? null : canvasEmbedTabInput({
        canvasId: args.canvasId,
        ...(args.artifact ? { artifact: true } : {}),
        ownerWorkspaceId: source?.workspaceId ?? args.ownerWorkspaceId,
        ...(source ? { ownerRoutingRef: source.selectionId === source.workspaceId ? null : source.selectionId } : {}),
        scopeWorkspaceId: host.workspaceId,
        chatId: host.chatId,
        workspaces: args.workspaces,
    });
    if (host === null || input === null) return { ok: false, reason: CANVAS_LINK_NO_CHAT_MESSAGE };
    openUnifiedPanelTab(host.workspaceId, input);
    return { ok: true };
}
