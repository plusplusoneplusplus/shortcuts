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
 */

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
    post(input: { processId: string; content: string; relayFrom: ChatRelaySource }): Promise<{ delivery?: 'steered' | 'queued' }>;
}

/** Register the `thread.message` handler. */
export function registerThreadMessages(deps: ThreadMessageDeps): void {
    deps.channel.on<ThreadMessagePayload>(THREAD_MESSAGE, event => handleThreadMessage(deps, event));
}

function refused(reason: string): ThreadMessageResult {
    return { status: 'refused', reason };
}

export async function handleThreadMessage(deps: ThreadMessageDeps, event: PeerEventIn<ThreadMessagePayload>): Promise<ThreadMessageResult> {
    const p = event.payload;
    if (!p || typeof p.content !== 'string' || !p.content.trim() || typeof p.target !== 'string' || !p.from?.chatId) {
        return refused('malformed thread message');
    }
    // The sender is one of this server's project threads, hosted by the sender.
    const senderThread = p.project && p.sandboxId ? deps.threadOnPeer(p.project, p.sandboxId, event.from) : undefined;
    const relayFrom: ChatRelaySource = {
        source: 'chat',
        chatId: p.from.chatId,
        ...(senderThread ? { workspaceId: senderThread.workspaceId } : {}),
        ...(p.from.title || senderThread?.title ? { title: p.from.title || senderThread!.title } : {}),
        role: 'thread',
    };
    const deliver = async (processId: string): Promise<ThreadMessageResult> => {
        const { delivery } = await deps.post({ processId, content: p.content, relayFrom });
        return { status: 'delivered', chatId: processId, ...(delivery ? { delivery } : {}) };
    };

    if (p.target === 'project') {
        if (!senderThread) return refused('the sender is not a thread of that project on this server');
        const chat = deps.projectChat(p.project!);
        if (!chat) return refused('that project has no project chat here');
        return deliver(chat);
    }

    const local = await deps.localChat(p.target);
    if (local) {
        if (local.hostedFor === event.from) return deliver(p.target);
        if (senderThread && local.projectId === p.project) return deliver(p.target);
        return refused('the sender may not message that chat');
    }
    // A sibling thread on another remote: this server owns the project and passes it on.
    if (!senderThread) return refused('unknown chat');
    const sibling = deps.remoteThread(p.project!, { processId: p.target });
    const peer = sibling ? deps.peerIdentity(sibling.serverId) : undefined;
    if (!sibling || !peer) return refused('unknown chat');
    const forward: ThreadMessagePayload = { target: sibling.processId, content: p.content, from: { chatId: p.from.chatId, ...(relayFrom.title ? { title: relayFrom.title } : {}) } };
    deps.channel.send(peer, THREAD_MESSAGE, forward);
    return { status: 'forwarded', chatId: sibling.processId };
}
