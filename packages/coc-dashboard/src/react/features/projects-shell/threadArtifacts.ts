/**
 * The artifacts a project's sandbox threads saved, as files the Artifacts page
 * and the project's Artifacts strip list beside the project's own. They come
 * from the project's thread listing (one read per project): each host lists
 * the artifacts of its sandboxes' chats from the workspace files, so threads
 * in closed sandboxes and on connected servers show too. A deleted thread
 * leaves the listing, and its artifacts leave with it.
 */

import { create } from '@bufbuild/protobuf';
import { timestampMs } from '@bufbuild/protobuf/wkt';
import { FileSchema, recordDocumentId, type File, type SandboxArtifact, type SandboxThread } from '@plusplusoneplusplus/coc-api';
import { chatDisplayTitle } from '@plusplusoneplusplus/coc-shared/chat/visible-prompt-text';
import { isLocalSandboxChat, sandboxChatRoute } from './RemoteProjectChats';
import { remoteChatHash, type ShellProject } from './projectsModel';

export interface ThreadArtifactFile {
    file: File;
    /** Where it is stored: the sandbox's workspace, and the server that hosts it (none when this server does). */
    source: { workspaceId: string; baseUrl?: string; selectionId?: string };
    /** The thread that saved it, and the link to it. */
    thread: { title: string; hash: string };
    /** The server that hosts the sandbox, when it is not the project's own. */
    serverLabel?: string;
}

export function sandboxThreadArtifacts(project: ShellProject, links: readonly SandboxThread[] | null | undefined): ThreadArtifactFile[] {
    const out: ThreadArtifactFile[] = [];
    for (const link of links ?? []) {
        const route = sandboxChatRoute(project, link);
        if (!route) continue;
        const source = { workspaceId: link.workspaceId, ...(route.baseUrl ? { baseUrl: route.baseUrl, selectionId: route.selectionId ?? link.workspaceId } : {}) };
        const serverLabel = isLocalSandboxChat(link) ? undefined : link.serverLabel || link.serverId;
        const chats: Array<{ chatId: string; title: string; hash: string; artifacts: readonly SandboxArtifact[] }> = [
            { chatId: link.chatId, title: link.title, hash: remoteChatHash(project.selectionId, link.id), artifacts: link.artifacts },
            ...link.sandboxChats.map(c => ({
                chatId: c.chatId, title: chatDisplayTitle(c) || 'Untitled chat', hash: remoteChatHash(project.selectionId, link.id, c.chatId), artifacts: c.artifacts,
            })),
        ];
        for (const { chatId, title, hash, artifacts } of chats) {
            for (const a of artifacts) {
                out.push({
                    file: create(FileSchema, {
                        path: recordDocumentId(link.workspaceId, a.id), name: a.title, updatedAt: a.updatedAt,
                        document: { format: a.kind, chatId },
                    }),
                    source, thread: { title, hash }, ...(serverLabel ? { serverLabel } : {}),
                });
            }
        }
    }
    return out;
}

/** Hosts whose sandboxes' artifacts cannot be read now: offline, or with no address to read from. */
export function unreadableSandboxHosts(links: readonly SandboxThread[] | null | undefined): string[] {
    return [...new Set((links ?? []).filter(l => !isLocalSandboxChat(l) && (!l.online || !l.baseUrl)).map(l => l.serverLabel || l.serverId))];
}

/** Hosts the registry reports offline, among those `unreadableSandboxHosts` names. */
export function offlineSandboxHosts(links: readonly SandboxThread[] | null | undefined): string[] {
    return [...new Set((links ?? []).filter(l => !isLocalSandboxChat(l) && !l.online).map(l => l.serverLabel || l.serverId))];
}

/** The project's own artifacts and its threads', newest first. */
export function mergeThreadArtifacts(own: File[], threads: readonly ThreadArtifactFile[]): File[] {
    if (threads.length === 0) return own;
    const time = (f: File) => (f.updatedAt ? timestampMs(f.updatedAt) : 0);
    return [...own, ...threads.map(t => t.file)].sort((a, b) => time(b) - time(a));
}
