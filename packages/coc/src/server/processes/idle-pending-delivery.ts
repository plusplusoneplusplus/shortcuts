/**
 * Deliver queued messages to a chat whose agent is idle but whose turn is
 * still open because background tasks (a dev server, a long test run) keep
 * running. Without this, a message queued during that wait sits behind the
 * tasks — for as long as an hour — although the agent could answer now.
 *
 * Each message is steered into the open turn in order, exactly like a message
 * sent with "steer" while the turn runs: its user turn is recorded as steered
 * and the dashboard gets the same `message-steering` event. A message that
 * carries something a steer cannot (images, files, skills, a resume target,
 * queue scheduling, a server-owned review receipt, another provider) stops
 * the walk, so the queue order is kept and the rest drains as before.
 */

import type { SteeringBoundary } from '@plusplusoneplusplus/coc-shared/coc';
import type { PendingMessage, ProcessStore } from '@plusplusoneplusplus/forge';
import { emitMessageQueued, emitMessageSteering } from '../streaming/sse-handler';
import { readActiveProviderSession, turnProviderAttribution } from './active-provider-session';
import { isLegacyPrOutcomeReview } from './legacy-sentinel-tasks';

export interface IdlePendingDeliveryDeps {
    store: ProcessStore;
    /** Steer `content` into the running turn; false when it could not join. */
    steer(processId: string, content: string, steeringId: string): Promise<boolean | SteeringBoundary>;
    /** Provider of the running turn, when known. */
    provider?: string;
    now?: () => Date;
}

/** True when a queued message can join the running turn as a steer without losing anything. */
export function canSteerPendingMessage(message: PendingMessage, provider?: string): boolean {
    if (message.images?.length || message.attachments?.length || message.fileAttachmentMeta?.length) return false;
    if (message.skillNames?.length || message.resumeSessionId) return false;
    if (message.queuePriority || message.respectQueueBarriers) return false;
    // Server-owned reviews use their receipt as the message id and never steer.
    if (message.relayRequestId !== undefined && message.relayRequestId === message.id) return false;
    const context = message.context as Record<string, unknown> | undefined;
    if (context && (context.browserDemo || context.sentinelRemoteResultReview || isLegacyPrOutcomeReview(context))) return false;
    if (provider && message.provider && message.provider !== provider) return false;
    return message.content.trim().length > 0;
}

/**
 * Steer queued messages into the running turn, oldest first. Returns how many
 * were delivered. Caller holds the process's operation admission.
 */
export async function steerPendingMessagesWhileIdle(deps: IdlePendingDeliveryDeps, processId: string): Promise<number> {
    const now = deps.now ?? (() => new Date());
    let delivered = 0;
    for (;;) {
        const proc = await deps.store.getProcess(processId);
        const message = proc?.pendingMessages?.[0];
        if (!proc || proc.status !== 'running' || !message || !canSteerPendingMessage(message, deps.provider)) break;
        const steered = await deps.steer(processId, message.content, message.id);
        if (!steered) break;
        const boundary = typeof steered === 'object' ? steered : undefined;
        const binding = readActiveProviderSession(proc);
        await deps.store.removePendingMessage(processId, message.id);
        const appended = await deps.store.appendConversationTurn(processId, (turnIndex) => ({
            role: 'user' as const,
            content: message.displayContent ?? message.content,
            timestamp: now(),
            turnIndex,
            ...(message.relayRequestId !== undefined ? { relayRequestId: message.relayRequestId } : {}),
            ...(message.relayFrom ? { turnSource: message.relayFrom } : {}),
            timeline: [{
                type: 'steering' as const,
                steeringId: message.id,
                ...(boundary ? {
                    contentOffset: boundary.contentOffset,
                    timelineIndex: boundary.timelineIndex,
                    eventOffset: boundary.eventOffset,
                } : {}),
                timestamp: boundary ? new Date(boundary.timestamp) : now(),
            }],
            optimisticId: message.id,
            steered: true,
            ...(message.pasteExternalized ? { pasteExternalized: true } : {}),
            ...turnProviderAttribution(message.provider, message.provider === binding.provider ? binding.segmentId : undefined),
        }));
        const turnIndex = appended?.turn.turnIndex ?? -1;
        emitMessageQueued(deps.store, processId, {
            turnIndex, deliveryMode: 'immediate', delivered: 'steered', queuePosition: 0, optimisticId: message.id,
        });
        emitMessageSteering(deps.store, processId, {
            turnIndex, optimisticId: message.id,
            ...(boundary ? { boundary } : {}),
            ...(appended?.turn ? { userTurn: appended.turn } : {}),
        });
        delivered++;
    }
    return delivered;
}
