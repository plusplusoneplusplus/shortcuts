/**
 * Post-mode delivery capability for `send_message`.
 *
 * Wraps the exact `ProcessMessageDeliveryService.deliver` path
 * `POST /api/processes/:id/message` uses, resolving the target process (with
 * the same queue_-prefix fallback) and returning the appended user-turn index.
 * The tool's `'steer'` delivery mode maps onto the service's `'immediate'`
 * mode — the service steers a running process, and queues the message when
 * the target's provider cannot steer (ACP) or no turn is live.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isQueueProcessId, toTaskId, type ProcessStore } from '@plusplusoneplusplus/forge';
import { processMessageAttachments } from '@plusplusoneplusplus/coc-native';
import type { QueueExecutorBridge } from '../core/api-handler';
import { buildFollowUpChatModeDisplayBlock, prependChatModeDirective } from '../executors/chat-mode-directive';
import { resolveFollowUpMode } from '../executors/follow-up-mode';
import type { SendMessageFn } from '../llm-tools/send-to-conversation-tool';
import { normalizeChatModeOrDefault } from '../tasks/task-types';
import { prepareWorkspaceForSend } from './prepare-send-workspace';
import { emitDeliveryEvents, ProcessMessageDeliveryService, type FollowUpMessageInput } from './process-message-delivery-service';

export function createSendMessageCapability(
    store: ProcessStore,
    bridge: QueueExecutorBridge,
    prepareChatWorkspace?: (workspaceId: string | undefined) => Promise<unknown>,
): SendMessageFn {
    return async (input) => {
        const { processId, content, mode, model, effort, deliveryMode, relayFrom, attachments, relayRequestId } = input;
        let proc = await store.getProcess(processId);
        if (!proc && isQueueProcessId(processId)) {
            proc = await store.getProcess(toTaskId(processId));
        }
        if (!proc) {
            throw new Error(`Process '${processId}' not found.`);
        }
        // A closed sandbox is restored first, or the send is refused before anything is queued.
        await prepareWorkspaceForSend(prepareChatWorkspace, proc.metadata?.workspaceId as string | undefined);
        // Cross-chat messages steer unless the caller explicitly queues.
        const resolvedDeliveryMode: 'immediate' | 'enqueue' = deliveryMode === 'enqueue' ? 'enqueue' : 'immediate';
        const previousMode = normalizeChatModeOrDefault(proc.metadata?.mode);
        // An omitted mode keeps the conversation's current mode.
        const followUpMode = await resolveFollowUpMode(store, proc.id, mode);
        if (mode !== undefined && followUpMode !== mode) {
            throw new Error(`Cannot change this conversation to mode '${mode}'.`);
        }
        // Forwarded images become this turn's uploads, exactly as the composer's would.
        const uploads = attachments?.length
            ? processMessageAttachments({ attachments }, fs.mkdtempSync(path.join(os.tmpdir(), 'coc-attach-')))
            : undefined;
        const deliveryInput: FollowUpMessageInput = {
            content,
            // Mirrors the decision FollowUpExecutor makes for this turn, so the
            // stored turn discloses the directive exactly when the turn carries
            // one — same as the POST /message route. A message from another chat
            // shows only its own text: the mode notice still reaches the model.
            displayContent: (relayFrom ? content : prependChatModeDirective(
                content,
                buildFollowUpChatModeDisplayBlock({
                    mode: followUpMode,
                    previousMode,
                    process: proc,
                }),
            )) + (uploads?.textContext ?? ''),
            ...(uploads?.textContext ? {
                contentWithContext: content + uploads.textContext,
                attachmentContext: uploads.textContext,
                attachmentPaths: uploads.fileAttachmentPaths,
            } : {}),
            deliveryMode: resolvedDeliveryMode,
            pasteExternalized: false,
            // Always populated — FollowUpExecutor treats a missing mode as an
            // enqueue-site bug.
            mode: followUpMode,
            ...(mode !== undefined ? { modeBoundary: true } : {}),
            ...(model ? { model } : {}),
            ...(effort ? { effort } : {}),
            ...(relayFrom ? { relayFrom } : {}),
            ...(relayRequestId ? { relayRequestId } : {}),
            ...(uploads?.sdkAttachments.length ? {
                attachments: uploads.sdkAttachments,
                imageTempDir: uploads.imageTempDir,
                ...(uploads.validatedImages ? { images: uploads.validatedImages } : {}),
                ...(uploads.fileAttachmentMeta ? { fileAttachmentMeta: uploads.fileAttachmentMeta } : {}),
            } : {}),
        };
        let result: Awaited<ReturnType<ProcessMessageDeliveryService['deliver']>>;
        try {
            result = await new ProcessMessageDeliveryService({ store, bridge }).deliver(proc, deliveryInput);
        } catch (error) {
            if (uploads) fs.rmSync(uploads.imageTempDir, { recursive: true, force: true });
            throw error;
        }
        // Same as POST /message: an open target chat sees the steered or pending
        // message live instead of after a refresh.
        emitDeliveryEvents(store, proc.id, result.events);
        return { turnIndex: result.turnIndex, delivery: result.path === 'steered' ? 'steered' : 'queued' };
    };
}
