/**
 * `thread.message`: a project thread's `send_message` across servers.
 *
 * A thread running in a sandbox on a remote server cannot reach its project
 * chat, which lives on the server that asked for the sandbox (usually the
 * user's machine, which the remote cannot dial). Its message goes to that
 * server as an event instead. The same event carries a message on to a
 * sibling thread on another remote, and a project owner's message into one of
 * its sandbox threads.
 *
 * A server posts a received message only where the sender may write:
 * - into a project it owns, when the sender hosts one of that project's
 *   threads (its sandbox, checked against the stored thread links);
 * - into a chat in a sandbox it hosts for the sender (the sender is the
 *   sandbox's origin server).
 * Anything else is refused. A refusal is an answer, not a failure, so the
 * sender does not retry it.
 *
 * Running the handler twice for one event (a crash after it posted, before
 * the channel recorded it) posts once: the post carries the event id as its
 * request id and is skipped when the chat already has it, and a forward
 * reuses an id derived from the event's.
 */

import { routeThreadMessage } from '@plusplusoneplusplus/coc-native';
import type { ChatRelaySource } from '@plusplusoneplusplus/forge';
import type { PeerChannel, PeerEventIn } from './peer-channel';

export const THREAD_MESSAGE = 'thread.message';

/** The sender's chat, shown as "From <title>" where the message lands. */
export interface ThreadMessageSender {
    chatId: string;
    title?: string;
}

export interface ThreadMessagePayload {
    /** The project, as the receiver knows it: the sender's sandbox was made for it. */
    project?: string;
    /** The sender's sandbox on its host (with `project`). */
    sandboxId?: string;
    /** `project` for the project chat, else a chat id. */
    target: string;
    content: string;
    from: ThreadMessageSender;
}

export type ThreadMessageResult =
    | { status: 'delivered'; chatId: string; delivery?: 'steered' | 'queued' }
    | { status: 'forwarded'; chatId: string }
    | { status: 'refused'; reason: string };

export interface ThreadMessageDeps {
    channel: Pick<PeerChannel, 'on' | 'send'>;
    /** The project chat of a project this server owns. */
    projectChat(projectId: string): string | undefined;
    /** The project's thread in `sandboxId` hosted by server identity `peer` (stored links). */
    threadOnPeer(projectId: string, sandboxId: string, peer: string): { workspaceId: string; processId?: string; title: string } | undefined;
    /** A thread of the project on another server, by chat id (stored links). */
    remoteThread(projectId: string, target: { processId: string }): { serverId: string; workspaceId: string; processId: string } | undefined;
    peerIdentity(serverId: string): string | undefined;
    /** A chat on this server: its project if it is one of this server's project chats or threads, or the origin server of the sandbox hosting it for another server. */
    localChat(chatId: string): Promise<{ projectId?: string; hostedFor?: string } | undefined>;
    /** Post into a chat; `requestId` marks the message so a repeat is skipped. */
    post(input: { processId: string; content: string; relayFrom: ChatRelaySource; requestId: string }): Promise<{ delivery?: 'steered' | 'queued' }>;
    /** Whether the chat already has the message posted with `requestId`. */
    posted(processId: string, requestId: string): Promise<boolean>;
}

/** Register the `thread.message` handler. */
export function registerThreadMessages(deps: ThreadMessageDeps): void {
    deps.channel.on<ThreadMessagePayload>(THREAD_MESSAGE, event => handleThreadMessage(deps, event));
}

export async function handleThreadMessage(deps: ThreadMessageDeps, event: PeerEventIn<ThreadMessagePayload>): Promise<ThreadMessageResult> {
    const { payload, from } = event;
    const { project, sandboxId, target } = payload ?? {};
    // The sender is one of this server's project threads, hosted by the sender.
    const thread = project && sandboxId ? deps.threadOnPeer(project, sandboxId, from) : undefined;
    const chat = typeof target === 'string' && target !== 'project' ? target : undefined;
    const local = chat ? await deps.localChat(chat) : undefined;
    // A sibling thread on another remote: this server owns the project and passes it on.
    const sibling = chat && thread && !local ? deps.remoteThread(project!, { processId: chat }) : undefined;
    const route = routeThreadMessage({
        payload, from, thread, local, sibling,
        projectChat: thread && target === 'project' ? deps.projectChat(project!) : undefined,
        peer: sibling && deps.peerIdentity(sibling.serverId),
    });
    if ('refused' in route) return { status: 'refused', reason: route.refused };
    const { content } = payload;
    const { relayFrom } = route;
    if ('post' in route) {
        const requestId = `peer:${from}:${event.id}`;
        if (await deps.posted(route.post, requestId)) return { status: 'delivered', chatId: route.post };
        const { delivery } = await deps.post({ processId: route.post, content, relayFrom, requestId });
        return { status: 'delivered', chatId: route.post, ...(delivery ? { delivery } : {}) };
    }
    const { chatId, title } = relayFrom;
    const forward: ThreadMessagePayload = { target: route.forward, content, from: { chatId, ...(title ? { title } : {}) } };
    await deps.channel.send(route.peer, THREAD_MESSAGE, forward, { id: `${event.id}:forward` });
    return { status: 'forwarded', chatId: route.forward };
}
