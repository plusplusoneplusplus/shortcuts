/**
 * A project's chat messages the project chat of a project on another server,
 * and gets the reply back.
 *
 * - `project.message.check` (request): whether the project can take a message.
 *   It changes nothing, so a failure means that nothing was sent. A server
 *   without a handler for it is too old for project messages.
 * - `project.message` (event): the message. Its event id is the sender's job.
 * - `project.message.result` (event): the outcome of the turn it started.
 *
 * Both servers keep the message in their job ledger (`delegated-jobs`): the
 * sender as remote work, the receiver as a job with `replyTo`. The channel
 * holds the events while the servers are apart and across restarts, and each
 * handler is safe to run twice for one event: the message is posted once per
 * receipt id, and the first result wins.
 */

import { randomUUID } from 'node:crypto';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { DelegationShapeError, internalChannel, storeOwner, type StoreOwner, type DelegatedJob, type DelegatedJobResult } from '@plusplusoneplusplus/coc-native';
import type { DelegatedJobStore } from '../delegation/delegated-job-store';
import { getServerLogger } from '../logging/server-logger';
import {
    emitDeliveryEvents, RemoteFollowUpRejectedError, ReviewDeliveryRejectedError, type ProcessMessageDeliveryService,
} from '../processes/process-message-delivery-service';
import { RemoteChatAdmissionError, type RemoteServerSource } from '../servers/workspace-directory';
import type { PeerChannel } from './peer-channel';

export const PROJECT_MESSAGE_CHECK = 'project.message.check';
export const PROJECT_MESSAGE = 'project.message';
export const PROJECT_MESSAGE_RESULT = 'project.message.result';

const CHECK_TIMEOUT_MS = 15_000;
/** How long a reply is queued again for a server that stays away. */
const RESULT_KEPT_MS = 7 * 24 * 60 * 60 * 1000;

export interface ProjectMessageCheckResult {
    /** The project chat that takes the message. */
    chatId?: string;
    refused?: string;
}

export interface ProjectMessagePayload {
    /** The project, as the receiver knows it. */
    project: string;
    content: string;
    /** The sender's workspace, sent back with the result. */
    workspaceId: string;
}

export interface ProjectMessageResultPayload {
    workspaceId: string;
    jobId: string;
    result: DelegatedJobResult;
}

export interface ProjectMessageInput {
    /** A registered remote server. */
    serverId: string;
    /** The project on that server. */
    projectId: string;
    title: string;
    content: string;
    /** The chat the reply goes to. */
    parent: { workspaceId: string; processId: string };
}

export interface ProjectMessageSent {
    serverIdentity: string;
    processId: string;
    jobId: string;
}

export interface ProjectMessageDeps {
    channel: Pick<PeerChannel, 'identity' | 'on' | 'onGivenUp' | 'request' | 'send'>;
    jobs: DelegatedJobStore;
    store: Pick<ProcessStore, 'getWorkspaces'>;
    remotes: RemoteServerSource;
    /** Results left from before a restart are recorded; nothing is received before that. */
    ready: Promise<unknown>;
    /** The chat of a project on this server, when it can take a message. */
    projectChat(projectId: string): Promise<string | undefined>;
    /** Post into the project chat, once per `receiptId`. */
    deliver(projectId: string, chatId: string, receiptId: string, content: string): Promise<void>;
    /** Record results that came before their job was registered. */
    settle(): Promise<void>;
    /** Hand a job's recorded result to its chat, or back to its sender. */
    onResult(job: DelegatedJob): Promise<void>;
}

export interface ProjectMessages {
    send(input: ProjectMessageInput): Promise<ProjectMessageSent>;
    /** Queue the result of a received message for its sender. */
    reply(job: DelegatedJob): Promise<void>;
}

/**
 * Posts a received message into its chat: `delivery` does, or `coc-server` with
 * `COC_STORE_OWNER_CHAT_DELIVERY=server` (`rust/server/src/chat_delivery.rs`).
 */
export function createProjectMessageDelivery(
    store: ProcessStore, delivery: Pick<ProcessMessageDeliveryService, 'deliverRemoteFollowUpOnce'>,
    owner: StoreOwner = storeOwner('chat_delivery'),
): ProjectMessageDeps['deliver'] {
    if (owner === 'server') return async (workspaceId, chatId, receipt, content) => {
        const { refused } = await internalChannel().call<{ refused: string | null }>('chat_delivery', 'receive', { workspaceId, chatId, receipt, content });
        if (refused) throw new RemoteFollowUpRejectedError(refused);
    };
    return async (workspaceId, chatId, receipt, content) => {
        const { events } = await delivery.deliverRemoteFollowUpOnce(workspaceId, chatId, receipt, { content });
        emitDeliveryEvents(store, chatId, events);
    };
}

const receivedJobId = (from: string, jobId: string) => `peer:${from}:${jobId}`;
const resultEventId = (jobId: string) => `${jobId}:result`;

export function createProjectMessages(deps: ProjectMessageDeps): ProjectMessages {
    const { channel, jobs } = deps;

    const find = async (jobId: string): Promise<DelegatedJob | undefined> => {
        for (const { id } of await deps.store.getWorkspaces()) {
            const job = jobs.list(id).find(row => row.id === jobId);
            if (job) return job;
        }
        return undefined;
    };
    const fail = (job: DelegatedJob, summary: string, reason: string) => jobs.recordResult(job.parent.workspaceId, job.id, {
        terminalEventId: `project-message:${job.id}:failed`, outcome: 'failed', summary, reason: reason.slice(0, 2_000), links: [],
    });
    const recorded = async (job: DelegatedJob) => {
        const current = jobs.list(job.parent.workspaceId).find(row => row.id === job.id);
        if (current) await deps.onResult(current);
    };
    const sendResult = (to: string, payload: ProjectMessageResultPayload) =>
        channel.send(to, PROJECT_MESSAGE_RESULT, payload, { id: resultEventId(payload.jobId) });
    const reply = async ({ replyTo, terminal }: DelegatedJob) => {
        const { serverIdentity, workspaceId, jobId } = replyTo!;
        // Links name files and chats of this server; the sender makes its own to the chat.
        await sendResult(serverIdentity, { workspaceId, jobId, result: { ...terminal!.result, links: [] } });
    };

    // Receiving side.
    channel.on<{ project?: string }>(PROJECT_MESSAGE_CHECK, async ({ payload }): Promise<ProjectMessageCheckResult> => {
        const chatId = typeof payload?.project === 'string' ? await deps.projectChat(payload.project) : undefined;
        return chatId ? { chatId } : { refused: 'The project has no project chat that can take messages.' };
    });
    channel.on<ProjectMessagePayload>(PROJECT_MESSAGE, async ({ id, from, payload }) => {
        const { project, content, workspaceId } = payload ?? {};
        if (![project, content, workspaceId].every(part => typeof part === 'string' && part)) return { refused: 'malformed project message' };
        await deps.ready;
        const jobId = receivedJobId(from, id);
        if (jobs.list(project).some(row => row.id === jobId)) return { received: true };
        const refuse = async (reason: string) => {
            await sendResult(from, { workspaceId, jobId: id, result: {
                terminalEventId: `${jobId}:refused`, outcome: 'failed', summary: 'The message was not delivered.', reason, links: [],
            } });
            return { refused: reason };
        };
        const chatId = await deps.projectChat(project);
        if (!chatId) return refuse('The project has no project chat that can take messages.');
        try {
            await deps.deliver(project, chatId, jobId, content);
        } catch (error) {
            // Anything else keeps the event queued on its server.
            if (!(error instanceof ReviewDeliveryRejectedError)) throw error;
            return refuse(error.message);
        }
        const chat = { workspaceId: project, processId: chatId };
        jobs.register({
            id: jobId, kind: 'project-message', title: 'Message from another project',
            parent: chat, child: { ...chat, requestId: jobId },
            replyTo: { serverIdentity: from, workspaceId, jobId: id },
        });
        await deps.settle();
        return { received: true };
    });
    channel.onGivenUp(PROJECT_MESSAGE_RESULT, async event => {
        const job = await find(receivedJobId(event.peer, event.id.slice(0, -resultEventId('').length)));
        if (job?.terminal && Date.now() - Date.parse(job.createdAt) < RESULT_KEPT_MS) await reply(job);
    });

    // Sending side.
    channel.on<ProjectMessageResultPayload>(PROJECT_MESSAGE_RESULT, async ({ from, payload }) => {
        const { workspaceId, jobId, result } = payload ?? {};
        const job = typeof workspaceId === 'string' ? jobs.list(workspaceId).find(row => row.id === jobId) : undefined;
        // Only the server that got the message may answer it.
        if (!job || job.remote?.serverIdentity !== from) return { refused: 'no such message' };
        try {
            jobs.recordResult(job.parent.workspaceId, job.id, result);
        } catch (error) {
            if (!(error instanceof DelegationShapeError)) throw error;
            fail(job, 'The reply could not be read.', 'The other server sent a malformed reply. Read it in the linked chat.');
        }
        await recorded(job);
        return { received: true };
    });
    channel.onGivenUp(PROJECT_MESSAGE, async event => {
        const job = await find(event.id);
        if (!job) return;
        fail(job, 'The message could not be delivered.', event.reason);
        await recorded(job);
    });

    return {
        reply,
        async send({ serverId, projectId, title, content, parent }) {
            const nothingSent = (reason: string) => new RemoteChatAdmissionError(`${reason} Nothing was sent.`, 'not-started');
            const server = deps.remotes.list().find(row => row.id === serverId);
            const peer = server?.serverIdentity;
            if (!peer) throw nothingSent('The other server has not connected yet.');
            const name = server.label || server.id;
            let check: ProjectMessageCheckResult | undefined;
            try {
                check = await channel.request<ProjectMessageCheckResult>(peer, PROJECT_MESSAGE_CHECK, { project: projectId }, CHECK_TIMEOUT_MS);
            } catch (error) {
                throw nothingSent(`Could not reach "${name}": ${error instanceof Error ? error.message : String(error)}.`);
            }
            if (!check) throw nothingSent(`"${name}" runs an older CoC that cannot take messages from other projects. Update CoC on "${name}", then send the message again.`);
            if (!check.chatId) throw nothingSent(check.refused ?? 'The project cannot take messages.');

            const jobId = `project-message-${randomUUID()}`;
            const job = jobs.register({
                id: jobId, kind: 'project-message', title, parent,
                child: { workspaceId: projectId, processId: check.chatId, serverId, requestId: jobId },
                remote: { originServerIdentity: channel.identity, serverIdentity: peer, requestId: jobId, kind: 'follow-up' },
            });
            try {
                await channel.send(peer, PROJECT_MESSAGE, { project: projectId, content, workspaceId: parent.workspaceId } satisfies ProjectMessagePayload, { id: jobId });
            } catch (error) {
                const reason = error instanceof Error ? error.message : String(error);
                getServerLogger().child({ component: 'project-messages' }).error({ err: error }, 'Could not queue a project message');
                fail(job, 'The message was not sent.', reason);
                jobs.updateDelivery(parent.workspaceId, jobId, 'pending', { state: 'failed', reason: 'Never sent; nothing to return.' });
                throw nothingSent(`${reason}.`);
            }
            return { serverIdentity: peer, processId: check.chatId, jobId };
        },
    };
}
