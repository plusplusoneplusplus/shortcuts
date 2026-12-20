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
 *
 * The same walk, with `minAgeMs`, also runs while the agent is busy: a message
 * that has waited that long behind a still-running turn (an autonomous turn
 * can run for hours) is steered in, so a queued message never waits
 * indefinitely. A short turn still ends first and the message becomes the next
 * turn, as before.
 */

import type { SteeringBoundary } from '@plusplusoneplusplus/coc-shared/coc';
import type { ConversationTurn, PendingMessage, ProcessStore } from '@plusplusoneplusplus/forge';
import { emitMessageQueued, emitMessageSteering } from '../streaming/sse-handler';
import { readActiveProviderSession, turnProviderAttribution, type ProcessBindingSource } from './active-provider-session';
import { isLegacyPrOutcomeReview } from './legacy-sentinel-tasks';

export interface IdlePendingDeliveryDeps {
    store: ProcessStore;
    /** Steer `content` into the running turn; false when it could not join. */
    steer(processId: string, content: string, steeringId: string): Promise<boolean | SteeringBoundary>;
    /** Provider of the running turn, when known. */
    provider?: string;
    /** Called once when the walk stops with a message still queued, with the reason. */
    onRefused?(processId: string, messageId: string, reason: string): void;
    /**
     * Steer only messages that have waited at least this long; the walk stops
     * at the first younger one so the queue order is kept. Unset: no minimum.
     */
    minAgeMs?: number;
    now?: () => Date;
}

/**
 * True when a queued message is already in the conversation as a steered user
 * turn. A steer records the message id as the turn's steering id, so a copy
 * left in (or written back to) the queue is a duplicate and must not run again.
 */
export function wasSteeredAlready(turns: readonly ConversationTurn[] | undefined, message: PendingMessage): boolean {
    return !!turns?.some(turn => turn.role === 'user' && ((turn.steered === true && turn.optimisticId === message.id)
        || turn.timeline?.some(item => item.type === 'steering' && item.steeringId === message.id)));
}

/** Why a queued message cannot join the running turn as a steer; undefined when it can. */
export function pendingSteerRefusal(message: PendingMessage, provider?: string): string | undefined {
    if (message.images?.length) return 'has images';
    if (message.attachments?.length || message.fileAttachmentMeta?.length) return 'has attachments';
    if (message.skillNames?.length) return 'has skills';
    if (message.resumeSessionId) return 'has a resume target';
    if (message.queuePriority || message.respectQueueBarriers) return 'has queue scheduling';
    // Server-owned reviews use their receipt as the message id and never steer.
    if (message.relayRequestId !== undefined && message.relayRequestId === message.id) return 'is a server-owned review';
    const context = message.context as Record<string, unknown> | undefined;
    if (context && (context.browserDemo || context.sentinelRemoteResultReview || isLegacyPrOutcomeReview(context))) return 'has a review context';
    if (provider && message.provider && message.provider !== provider) return `provider ${message.provider} differs from the running turn's ${provider}`;
    if (message.content.trim().length === 0) return 'is empty';
    return undefined;
}

/** True when a queued message can join the running turn as a steer without losing anything. */
export function canSteerPendingMessage(message: PendingMessage, provider?: string): boolean {
    return pendingSteerRefusal(message, provider) === undefined;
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
        if (!proc || !message) break;
        if (wasSteeredAlready(proc.conversationTurns, message)) {
            await deps.store.removePendingMessage(processId, message.id);
            continue;
        }
        if (deps.minAgeMs !== undefined && now().getTime() - Date.parse(message.createdAt) < deps.minAgeMs) { break; }
        if (proc.status !== 'running') { deps.onRefused?.(processId, message.id, `process is ${proc.status}`); break; }
        const refusal = pendingSteerRefusal(message, deps.provider);
        if (refusal) { deps.onRefused?.(processId, message.id, refusal); break; }
        const steered = await deps.steer(processId, message.content, message.id);
        if (!steered) { deps.onRefused?.(processId, message.id, 'the running turn did not accept the steer'); break; }
        await deps.store.removePendingMessage(processId, message.id);
        await recordSteeredUserTurn(deps.store, proc, message, steered, now);
        delivered++;
    }
    return delivered;
}

/**
 * Record a message a running turn accepted as a steer: its user turn (marked
 * steered, with the steering boundary) and the dashboard's `message-queued` /
 * `message-steering` events. `message.id` is the steering id.
 */
export async function recordSteeredUserTurn(
    store: ProcessStore,
    proc: ProcessBindingSource & { id: string },
    message: Pick<PendingMessage, 'id' | 'content' | 'displayContent' | 'relayRequestId' | 'relayFrom' | 'pasteExternalized' | 'provider'>,
    steered: true | SteeringBoundary,
    now: () => Date = () => new Date(),
): Promise<void> {
    const processId = proc.id;
    const boundary = typeof steered === 'object' ? steered : undefined;
    const binding = readActiveProviderSession(proc);
    const appended = await store.appendConversationTurn(processId, (turnIndex) => ({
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
    emitMessageQueued(store, processId, {
        turnIndex, deliveryMode: 'immediate', delivered: 'steered', queuePosition: 0, optimisticId: message.id,
    });
    emitMessageSteering(store, processId, {
        turnIndex, optimisticId: message.id,
        ...(boundary ? { boundary } : {}),
        ...(appended?.turn ? { userTurn: appended.turn } : {}),
    });
}
