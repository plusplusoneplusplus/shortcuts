/**
 * Read-only browsing of remote CoC servers from the messaging connectors:
 * `list remotes` and `list topics <n.m|name@server>`. Remote repos are never
 * selectable for chatting; this module only lists.
 *
 * Lookups go through the route-layer {@link WorkspaceDirectory} (each remote's
 * own `/api/workspaces` and ChatService, short per-server timeouts).
 * Replies carry server display names and repo names only — never URLs, hosts
 * or credentials; failure details are logged server-side.
 */

import {
    findNamedRemote, findNumberedRemote, formatRemotes, formatRemoteTopics, isNumberedRemote, REMOTE_TOPIC_LIMIT,
    type ChatRemoteRepo, type ChatRemoteServer, type ChatTextFormat, type RemoteRepoRef,
} from '@plusplusoneplusplus/coc-native';
import { parseRemoteCloneKey, RemoteServerOfflineError, type WorkspaceDirectory } from '../servers/workspace-directory';

export type MessagingRemoteDirectory = Pick<WorkspaceDirectory, 'list' | 'listRemoteChats'>;

/** Last `list remotes` numbering for one chat (WhatsApp group / Teams thread). */
export interface RemoteRefSlot {
    get(): readonly RemoteRepoRef[] | undefined;
    set(refs: RemoteRepoRef[]): void;
}

const MAX_REMEMBERED_CHATS = 200;

/** In-memory `list remotes` numbering keyed by chat; oldest chats are evicted first. */
export class RemoteRefMemory {
    private readonly byChat = new Map<string, RemoteRepoRef[]>();

    slot(chatKey: string): RemoteRefSlot {
        return {
            get: () => this.byChat.get(chatKey),
            set: refs => {
                this.byChat.delete(chatKey);
                this.byChat.set(chatKey, refs);
                if (this.byChat.size > MAX_REMEMBERED_CHATS) {
                    this.byChat.delete(this.byChat.keys().next().value!);
                }
            },
        };
    }
}

const REMOTES_UNAVAILABLE_REPLY = 'Remote servers are unavailable.';

/** The configured servers and their repos, as the list and reference lookups read them. */
export async function readRemotes(directory: MessagingRemoteDirectory): Promise<{ servers: ChatRemoteServer[]; repos: ChatRemoteRepo[] }> {
    const listing = await directory.list();
    return {
        servers: listing.servers.flatMap(({ serverId, server, serverKind, online }) =>
            serverId ? [{ id: serverId, name: server, kind: serverKind, online }] : []),
        repos: listing.entries.flatMap(entry => {
            const key = entry.type === 'repo' ? parseRemoteCloneKey(entry.id) : null;
            return key ? [{ ...key, name: entry.name, online: entry.online }] : [];
        }),
    };
}

export async function listRemotesReply(
    directory: MessagingRemoteDirectory | undefined,
    slot: RemoteRefSlot | undefined,
    format: ChatTextFormat,
): Promise<string> {
    if (!directory) return REMOTES_UNAVAILABLE_REPLY;
    let remotes;
    try {
        remotes = await readRemotes(directory);
    } catch (error) {
        console.error('[messaging] Listing remote servers failed:', error);
        return 'Could not list remote servers. Please try again later.';
    }
    const { reply, refs } = formatRemotes(remotes.servers, remotes.repos, format);
    if (remotes.servers.length) slot?.set(refs);
    return reply;
}

async function resolveRemoteRef(
    directory: MessagingRemoteDirectory,
    slot: RemoteRefSlot | undefined,
    arg: string,
): Promise<RemoteRepoRef | string> {
    if (isNumberedRemote(arg)) return findNumberedRemote(arg, slot?.get());
    const { servers, repos } = await readRemotes(directory);
    return findNamedRemote(arg, servers, repos);
}

/** `list topics <n.m|name@server> [-v]`: the remote repo's most recent chats, read-only. */
export async function listRemoteTopicsReply(
    directory: MessagingRemoteDirectory | undefined,
    slot: RemoteRefSlot | undefined,
    arg: string,
    format: ChatTextFormat,
    { verbose, now = Date.now() }: { verbose?: boolean; now?: number } = {},
): Promise<string> {
    if (!directory) return REMOTES_UNAVAILABLE_REPLY;
    let target: RemoteRepoRef | string | undefined;
    try {
        target = await resolveRemoteRef(directory, slot, arg);
        if (typeof target === 'string') return target;
        const topics = await directory.listRemoteChats(target.serverId, target.workspaceId, REMOTE_TOPIC_LIMIT);
        return formatRemoteTopics(target, arg, topics, format, { verbose, now });
    } catch (error) {
        console.error('[messaging] Listing remote topics failed:', error);
        const server = typeof target === 'object' ? target.server : undefined;
        if (error instanceof RemoteServerOfflineError) return `${server ?? error.server} is offline.`;
        return server ? `Could not load topics from ${server}. Please try again later.` : 'Could not list remote servers. Please try again later.';
    }
}
