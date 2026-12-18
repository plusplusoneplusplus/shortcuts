import { createContext } from 'react';
import {
    isThreadResultReceipt, parseCanvasReference, parseThreadResultPayload, threadResultEntries,
    type CanvasReferenceOwner,
} from '@plusplusoneplusplus/coc-shared/coc';
import { buildRemoteCloneKey } from '../repos/cloneIdentity';
import { getDashboardTopology } from './dashboard-discovery/topology';

export type ReportedCanvasOwners = ReadonlyMap<string, CanvasReferenceOwner | null>;
export const ReportedCanvasOwnersContext = createContext<ReportedCanvasOwners>(new Map());

/** Recover bare links in saved replies from server-receipted reports, never arbitrary user text. */
export function reportedCanvasOwners(
    turns: readonly { role: string; content?: string; relayRequestId?: string }[],
    localRecordIds: readonly string[] = [],
): ReportedCanvasOwners {
    const owners = new Map<string, CanvasReferenceOwner | null>();
    for (const turn of turns) {
        if (turn.role !== 'user' || !isThreadResultReceipt(turn.relayRequestId)) continue;
        for (const result of threadResultEntries(parseThreadResultPayload(turn.content))) {
            const thread = result.thread;
            if (!thread || typeof thread !== 'object' || Array.isArray(thread)) continue;
            const { serverIdentity, workspaceId, processId } = thread as Record<string, unknown>;
            if (typeof serverIdentity !== 'string' || typeof workspaceId !== 'string' || typeof processId !== 'string') continue;
            const owner = { serverIdentity, workspaceId, processId };
            const summary = typeof result.summary === 'string' ? result.summary : '';
            for (const match of summary.matchAll(/\b(?:canvas|artifact):\/\/[a-z0-9][a-z0-9-]{0,127}(?:\?[a-z0-9%_=&-]+)?(?=$|[\s<>"'`*\[\](),.!;:])/gi)) {
                const reference = parseCanvasReference(match[0]);
                if (!reference) continue;
                const previous = owners.get(reference.canvasId);
                owners.set(reference.canvasId, owners.has(reference.canvasId)
                    && (!previous || previous.serverIdentity !== owner.serverIdentity || previous.workspaceId !== owner.workspaceId
                        || previous.processId !== owner.processId) ? null : owner);
            }
        }
    }
    for (const id of localRecordIds) if (owners.has(id)) owners.set(id, null);
    return owners;
}

/** Resolve a durable identity through observed topology, including hosts with closed sandbox workspaces. */
export function canvasReferenceRoute(owner: CanvasReferenceOwner): {
    workspaceId: string; selectionId: string; baseUrl?: string;
} | null {
    const server = getDashboardTopology().servers.find(s => s.serverIdentity === owner.serverIdentity && s.online);
    if (!server) return null;
    if (server.serverKind === 'local') return { workspaceId: owner.workspaceId, selectionId: owner.workspaceId };
    if (!server.baseUrl || !server.serverId) return null;
    return { workspaceId: owner.workspaceId, selectionId: buildRemoteCloneKey(server.serverId, owner.workspaceId), baseUrl: server.baseUrl };
}
