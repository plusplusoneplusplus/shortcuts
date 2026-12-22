import { isDashboardArtifactPath, parseDashboardChatReference } from '@plusplusoneplusplus/coc-shared/coc';
import type { DashboardChatReference } from '@plusplusoneplusplus/coc-shared/coc';
import { getCocClientFor } from '../../api/cocClient';
import { createRpcClient, rpcTargetOf } from '../../api/rpc';
import { encodeSegment, repoHashBase } from '../../layout/routePath';
import { getDashboardTopology } from './topology';
import { chatReads } from '../../api/chatReads';
import { FileView, PreviewKind, ServerService } from '@plusplusoneplusplus/coc-api';
import { fetchFilePreview } from '../file-viewer/fetchFilePreview';
import { isSandboxWorkspaceId } from '../../repos/virtualWorkspaceIds';
import { canvasReferenceRoute } from '../reportedCanvasOwners';
import type { WorkspaceOwner } from '../../repos/workspaceOwnerContext';
import { tr } from '../../../i18n';

export { parseDashboardChatReference };
export type { DashboardChatReference };

const isId = (value: unknown): value is string =>
    typeof value === 'string' && value.trim().length > 0 && value.length <= 512;
const valid = (reference: DashboardChatReference) => reference && isId(reference.serverIdentity)
    && isId(reference.workspaceId) && isId(reference.processId)
    && (reference.artifactPath === undefined || isDashboardArtifactPath(reference.artifactPath));
const unavailable = () => new Error(tr('shared.referencedChatUnavailableReconnectItsServer'));

/**
 * Resolve and verify one exact chat without changing selection or ledger state.
 * The caller owns the read deadline and must navigate or display the pinned owner after awaiting.
 */
export async function resolveDashboardChatReference(reference: DashboardChatReference, signal: AbortSignal): Promise<{
    selectionId: string;
    workspaceId: string;
    processId: string;
    href: string;
    artifactPath?: string;
    /** Hidden sandbox records open in a pinned, read-only viewer, not workspace navigation. */
    unlistedOwner?: WorkspaceOwner;
}> {
    signal.throwIfAborted();
    if (!valid(reference)) throw unavailable();
    const { serverIdentity, workspaceId, processId, artifactPath } = reference;
    const snapshot = getDashboardTopology();
    const route = snapshot.routes.find(({ row }) => row.online
        && row.serverIdentity === serverIdentity && row.workspaceId === workspaceId);
    const unlistedOwner = !route && artifactPath === undefined && isSandboxWorkspaceId(workspaceId)
        ? canvasReferenceRoute({ serverIdentity, workspaceId, processId }) : null;
    const owner = route ? { selectionId: route.selectionId, workspaceId, baseUrl: route.baseUrl } : unlistedOwner;
    if (!owner || (route && route.row.serverKind !== 'local' && !route.baseUrl)) throw unavailable();
    const current = () => {
        signal.throwIfAborted();
        if (getDashboardTopology() !== snapshot) throw unavailable();
    };
    const client = getCocClientFor(owner.baseUrl);
    const verify = async () => {
        current();
        const { server } = await createRpcClient(ServerService, rpcTargetOf(client)).getServer({}, { signal });
        current();
        if (server?.identity !== serverIdentity) throw unavailable();
    };
    try {
        await verify();
        const result = await chatReads(client).get(processId, {
            workspace: workspaceId, exclude: ['conversation', 'toolCalls'],
        }, { signal });
        current();
        if (result?.process?.id !== processId || result.process.metadata?.workspaceId !== workspaceId
            || result.process.type !== 'chat') throw unavailable();
        if (artifactPath !== undefined) {
            // Reuse the guarded, realpath-checked file resolution route; never read arbitrary bytes here.
            const preview = await fetchFilePreview(client, workspaceId, artifactPath, { view: FileView.STAT, signal });
            current();
            if (preview.kind !== PreviewKind.FILE || preview.resolvedRepoId !== workspaceId
                || preview.path.replace(/\\/g, '/') !== artifactPath.replace(/\\/g, '/')) throw unavailable();
        }
        // Detect endpoint replacement during the process read, including cached offline attachments.
        await verify();
        return { selectionId: owner.selectionId, workspaceId, processId,
            ...(artifactPath === undefined ? {} : { artifactPath }),
            ...(unlistedOwner ? { unlistedOwner } : {}),
            href: `${repoHashBase(owner.selectionId)}/chats/${encodeSegment(processId)}` };
    } catch {
        signal.throwIfAborted();
        throw unavailable();
    }
}
