/**
 * What this process does with the WhatsApp group's messages: commands,
 * requests, answers, questions and job notices, on a connection that this
 * process or `coc-server` keeps. With `COC_STORE_OWNER_MESSAGING=server` all of
 * it is `coc-server`'s (`rust/server/src/messaging.rs` in coc-native) and this
 * is never made.
 */
import type { MessagingChatMode } from '@plusplusoneplusplus/coc-native';
import type { ProcessStore, TaskQueueManager } from '@plusplusoneplusplus/forge';
import type { BotControlMetadata } from '@plusplusoneplusplus/forge/ai';
import type { AskUserQuestionRelayHub } from './ask-user-relay';
import { createAutoCompactionOrigins } from './auto-compaction-origins';
import { incomingImageTaskPayload } from './incoming-images';
import type { ConnectorEcho, MessagingJobNotices } from './job-notices';
import { createWhatsAppNoticeTransport, createWhatsAppQuestionTransport, WhatsAppAnswerRelay } from './whatsapp-answer-relay';
import { WhatsAppBindingReleaseError, WhatsAppBindings } from './whatsapp-bindings';
import { WhatsAppCommandRouter, type WhatsAppRouterDeps } from './whatsapp-command-router';
import type { WhatsAppConnection } from './whatsapp-messaging-manager';

/** A chat request from the group. It continues the chat `processId`, unless that is the one its own task starts. */
export interface WhatsAppChatRequest {
    workspaceId: string;
    text: string;
    /** Unset for plain text: a chat keeps its mode. */
    mode: MessagingChatMode | undefined;
    processId: string;
    taskId: string;
    botControl?: BotControlMetadata;
    /** What its images add to the task (`incomingImageTaskPayload`). */
    images?: object;
}

/** `admissionHeld`: the caller already holds the chat's admission. */
export type EnqueueWhatsAppChat = (request: WhatsAppChatRequest, admissionHeld?: boolean) => Promise<string>;

export function connectWhatsAppBridge({ dataDir, store, queue, connection, jobNotices, questions, controlsChats, isOwnDesktopMessagingPost, commands, enqueue }: {
    dataDir: string;
    store: ProcessStore;
    queue: TaskQueueManager;
    connection: WhatsAppConnection;
    jobNotices: MessagingJobNotices;
    questions: AskUserQuestionRelayHub;
    /** Whether a chat belongs to the bridge that started it. */
    controlsChats: () => boolean;
    isOwnDesktopMessagingPost: (message: ConnectorEcho) => boolean | Promise<boolean>;
    commands: Pick<WhatsAppRouterDeps, 'getQuota' | 'compact' | 'remotes' | 'projectOrchestrator'>;
    enqueue: EnqueueWhatsAppChat;
}) {
    const whatsappBindings = new WhatsAppBindings(dataDir, { store, queue: queue });
    let whatsappBindingRestore: Promise<void> | undefined;
    const ensureWhatsAppBindingsReady = () => whatsappBindingRestore ??= whatsappBindings.restore(store).catch(error => {
        whatsappBindingRestore = undefined;
        throw error;
    });
    const restoreWhatsAppBindings = async () => {
        try {
            await whatsappBindings.restore(store);
        } catch (error) {
            if (!(error instanceof WhatsAppBindingReleaseError)) throw error;
            console.error('[whatsapp-messaging] Binding release reconciliation failed');
        }
    };
    void ensureWhatsAppBindingsReady().catch(() =>
        console.error('[whatsapp-messaging] Failed to restore binding lifecycle'));
    const whatsappRelay = new WhatsAppAnswerRelay({
        bindings: whatsappBindings,
        store,
        queue,
        connected: () => {
            const status = connection.getStatus();
            return status.enabled && status.status === 'connected' && !!status.groupJid;
        },
        groupJid: () => connection.getStatus().groupJid,
        send: (text, quotedId) => connection.send(text, quotedId),
        onSettled: () => { void jobNotices.reconcile('whatsapp').catch(error =>
            console.error('[job-notices] Could not reconcile notices:', error)); },
    });
    const autoCompactionOrigins = createAutoCompactionOrigins({
        bindings: whatsappBindings,
        ready: ensureWhatsAppBindingsReady,
        whatsappGroup: () => {
            const status = connection.getStatus();
            return status.enabled ? status.groupJid : undefined;
        },
        isDeliveringAnswer: inboundId => whatsappRelay.isDelivering(inboundId),
    });
    questions.register(createWhatsAppQuestionTransport({
        bindings: whatsappBindings,
        connected: () => {
            const status = connection.getStatus();
            return status.enabled && status.status === 'connected' && !!status.groupJid;
        },
        groupJid: () => connection.getStatus().groupJid,
        send: (text, quotedId) => connection.send(text, quotedId),
    }));
    jobNotices.register(createWhatsAppNoticeTransport({
        bindings: whatsappBindings,
        connected: () => {
            const status = connection.getStatus();
            return status.enabled && status.status === 'connected' && !!status.groupJid;
        },
        groupJid: () => connection.getStatus().groupJid,
        send: (text, quotedId) => connection.send(text, quotedId),
    }));
    const whatsappRouter = new WhatsAppCommandRouter({
        isOwnMirrorMessage: message => message.fromMe && isOwnDesktopMessagingPost({
            connector: 'whatsapp', chatKey: message.chatJid, threadId: message.quotedMessageId,
            text: message.text, accountKey: connection.getMirrorAccountKey(), isSelf: message.fromMe,
        }),
        store,
        dataDir,
        bindings: whatsappBindings,
        getBotManagedConversationsEnabled: controlsChats,
        groupJid: () => connection.getStatus().groupJid ?? undefined,
        send: (text, quotedId) => connection.send(text, quotedId),
        react: messageId => connection.react(messageId),
        ...commands,
        questions,
        getTask: taskId => queue.getTask(taskId),
        topicQueue: queue,
        enqueue: (workspaceId, text, mode, processId, taskId, botControl, images, admissionHeld) =>
            enqueue({ workspaceId, text, mode, processId, taskId, botControl, images: incomingImageTaskPayload(images) }, admissionHeld),
        queued: binding => { void whatsappRelay.reconcileTask(binding.taskId).catch(() =>
            console.error('[whatsapp-answer-relay] Could not reconcile queued request')); },
    });
    connection.setConnectionResetHandler(() => whatsappRouter.resetPendingImages());
    connection.setMessageHandler(async (message, signal) => {
        await restoreWhatsAppBindings();
        if (signal) await whatsappRouter.handle(message, signal);
        else await whatsappRouter.handle(message);
    });
    connection.setConnectedHandler(async () => {
        await restoreWhatsAppBindings();
        await whatsappRelay.reconnected();
        await jobNotices.reconcile('whatsapp');
    });
    return {
        autoCompactionOrigins,
        /** Drops the queue subscriptions. */
        dispose() {
            whatsappRouter.dispose();
            whatsappRelay.dispose();
        },
    };
}
