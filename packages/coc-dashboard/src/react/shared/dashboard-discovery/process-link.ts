import { ServerService } from '@plusplusoneplusplus/coc-api';
import { getCocClientFor } from '../../api/cocClient';
import { chatReads } from '../../api/chatReads';
import { createRpcClient, rpcTargetOf } from '../../api/rpc';
import { decodeSegment, encodeSegment, repoHashBase, stripHash } from '../../layout/routePath';
import { getDashboardTopology } from './topology';
import { tr } from '../../../i18n';

/** A `#process/<id>[?server=<identity>]` link: one chat by id, on the link's server or this one. */
export interface ProcessLinkRef {
    processId: string;
    /** The server the chat lives on; absent means the server this page came from. */
    serverIdentity?: string;
}

export type ProcessLinkFailure =
    /** The server answered and has no such chat. */
    | 'not-found'
    /** The link's server is known but offline, or did not answer. */
    | 'server-unreachable'
    /** The link names a server the dashboard has not seen (yet). */
    | 'server-unknown'
    /** The chat exists but cannot be shown from here. */
    | 'unavailable';

export class ProcessLinkError extends Error {
    constructor(readonly reason: ProcessLinkFailure, message: string, readonly serverLabel?: string) {
        super(message);
    }
}

export interface ProcessLinkTarget {
    processId: string;
    workspaceId: string;
    /** Dashboard selection id of the chat's workspace (`remote:<server>:<id>` on a connected server). */
    selectionId: string;
    serverIdentity?: string;
    serverLabel?: string;
    href: string;
}

const PROCESS_ROOTS = new Set(['process', 'processes', 'session']);

/** Parse `#process/<id>`, `#processes/<id>` and `#session/<id>` (with or without a `/` after the `#`). */
export function parseProcessLink(hash: string): ProcessLinkRef | null {
    const [path, query] = stripHash(hash).split('?');
    const parts = path.replace(/^\/+/, '').split('/');
    if (!PROCESS_ROOTS.has(parts[0]) || !parts[1]) return null;
    try {
        const processId = decodeSegment(parts[1]).trim();
        if (!processId) return null;
        const serverIdentity = new URLSearchParams(query ?? '').get('server')?.trim();
        return { processId, ...(serverIdentity ? { serverIdentity } : {}) };
    } catch {
        return null;
    }
}

/** The link to open a chat by id; pass `serverIdentity` when the chat is not on the page's own server. */
export function buildProcessLink(processId: string, serverIdentity?: string): string {
    return `#process/${encodeSegment(processId)}${serverIdentity ? `?server=${encodeURIComponent(serverIdentity)}` : ''}`;
}

/**
 * Find a chat and its workspace from the server by id alone. A link that names a server is read from that server
 * only; one that does not is read from the page's own server, never from a remote one.
 */
export async function resolveProcessLink(ref: ProcessLinkRef, signal: AbortSignal): Promise<ProcessLinkTarget> {
    signal.throwIfAborted();
    const snapshot = getDashboardTopology();
    let baseUrl: string | undefined;
    let serverLabel: string | undefined;
    if (ref.serverIdentity) {
        const server = snapshot.servers.find(s => s.serverIdentity === ref.serverIdentity);
        if (!server) throw new ProcessLinkError('server-unknown', tr('shared.theServerOfThisChatIs'));
        serverLabel = server.serverLabel;
        if (!server.online || (server.serverKind !== 'local' && !server.baseUrl)) {
            throw new ProcessLinkError('server-unreachable', tr('shared.serverLabelIsNotReachable', { serverLabel: server.serverLabel }), server.serverLabel);
        }
        baseUrl = server.serverKind === 'local' ? undefined : server.baseUrl;
    }
    const client = getCocClientFor(baseUrl);
    let workspaceId: string;
    try {
        if (ref.serverIdentity) {
            const { server } = await createRpcClient(ServerService, rpcTargetOf(client)).getServer({}, { signal });
            if (server?.identity !== ref.serverIdentity) {
                throw new ProcessLinkError('server-unreachable', tr('shared.thatAddressNowBelongsToA'), serverLabel);
            }
        }
        const { process } = await chatReads(client).get(ref.processId, { exclude: ['conversation', 'toolCalls'] }, { signal });
        workspaceId = String((process?.metadata as { workspaceId?: unknown } | undefined)?.workspaceId
            ?? (process as { workspaceId?: unknown } | undefined)?.workspaceId ?? '');
        if (process?.id !== ref.processId) throw new ProcessLinkError('not-found', tr('shared.noSuchChat'), serverLabel);
    } catch (error) {
        signal.throwIfAborted();
        if (error instanceof ProcessLinkError) throw error;
        if ((error as { status?: number })?.status === 404) throw new ProcessLinkError('not-found', tr('shared.noSuchChat'), serverLabel);
        throw new ProcessLinkError('server-unreachable', tr('shared.theServerDidNotAnswer'), serverLabel);
    }
    if (!workspaceId) throw new ProcessLinkError('unavailable', tr('shared.theChatHasNoWorkspace'), serverLabel);
    const route = getDashboardTopology().routes.find(({ row }) => row.workspaceId === workspaceId
        && (ref.serverIdentity ? row.serverIdentity === ref.serverIdentity : row.serverKind === 'local'));
    // Without a listed workspace only this server's own ids are usable as a selection.
    const selectionId = route?.selectionId ?? (ref.serverIdentity && baseUrl ? '' : workspaceId);
    if (!selectionId) throw new ProcessLinkError('unavailable', tr('shared.theChatsWorkspaceIsNotListed'), serverLabel);
    return {
        processId: ref.processId, workspaceId, selectionId,
        ...(ref.serverIdentity ? { serverIdentity: ref.serverIdentity } : {}),
        ...(serverLabel ? { serverLabel } : {}),
        href: `${repoHashBase(selectionId)}/chats/${encodeSegment(ref.processId)}`,
    };
}
