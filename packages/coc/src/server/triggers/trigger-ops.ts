/**
 * Pull request watch (CI auto-fix trigger) operations behind AutomationService:
 * scope checks, create, pause / resume, delete and a one-time repair. The REST
 * routes are gone; clients use the RPC. Bound Sentinel To-do rules are not
 * reachable here.
 */

import { logAutomationScopeMismatch } from '../shared/automation-scope';
import type { TriggerStore } from './trigger-store';
import type { TriggerEventEmit } from './trigger-manager';
import type { Trigger, TriggerEvent, TriggerChangeEvent } from './trigger-types';
import { DEFAULT_CI_POLL_INTERVAL_MS, isTriggerExpired } from './trigger-types';
import { createTrigger, type CreateTriggerContext } from './create-trigger-service';
export { validateCreateTriggerBody, buildTriggerFromCreateRequest, CreateTriggerError, type CreateTriggerValidation } from './create-trigger-service';

export type TriggerOpsContext = CreateTriggerContext;

/**
 * Resolve a trigger by ID, returning it only when it belongs to the requested
 * workspace and is not a bound Sentinel rule. Returns `null` (→ NotFound) for
 * unknown, removed or bound triggers and for another workspace's triggers,
 * logging a structured warning in the mismatch case.
 */
export function resolveTriggerForWorkspace(
    store: TriggerStore,
    workspaceId: string,
    triggerId: string,
): Trigger | null {
    const trigger = store.getById(triggerId);
    if (!trigger || trigger.binding) return null;
    if (trigger.workspaceId === workspaceId) return trigger;
    logAutomationScopeMismatch('trigger', triggerId, workspaceId, trigger.workspaceId);
    return null;
}

/** The workspace's PR watches (bound Sentinel rules left out). */
export function listWorkspaceTriggers(store: TriggerStore, workspaceId?: string): Trigger[] {
    const all = workspaceId ? store.getByWorkspace(workspaceId) : store.getAll();
    return all.filter(trigger => !trigger.binding);
}

function safeEmit(emit: TriggerEventEmit | undefined, event: TriggerChangeEvent): void {
    if (!emit) return;
    try {
        emit(event);
    } catch {
        // Best-effort broadcast — never fail the request.
    }
}

function pollInterval(event: TriggerEvent): number {
    return event.type === 'condition-monitor' ? event.pollIntervalMs : DEFAULT_CI_POLL_INTERVAL_MS;
}

/** Create (or reuse the chat's existing) CI watch for a pull request. */
export function createPrWatch(ctx: TriggerOpsContext, workspaceId: string, body: Record<string, unknown>): Promise<Trigger> {
    return createTrigger(ctx, workspaceId, body, true);
}

/**
 * Send the chat one fix for the pull request's current failed checks now,
 * without keeping a watch.
 */
export async function repairPrNow(ctx: TriggerOpsContext, workspaceId: string, body: Record<string, unknown>): Promise<Trigger> {
    const event = body.event as Record<string, unknown>;
    const trigger = await createTrigger(ctx, workspaceId, { ...body, event: { ...event, repairScope: 'ci' } }, true, false);
    await ctx.manager.repairNow(trigger.id);
    return ctx.store.getById(trigger.id) ?? trigger;
}

/**
 * Set a watch to active, paused or disarmed. Resuming one past its expiry marks
 * it expired instead. Returns an error message when it can't resume.
 */
export function setTriggerStatus(
    ctx: TriggerOpsContext,
    trigger: Trigger,
    target: 'active' | 'paused' | 'disarmed',
): string | undefined {
    const now = ctx.now ?? Date.now;
    trigger.revision += 1;
    if (target === 'active') {
        if (isTriggerExpired(trigger, now())) {
            ctx.manager.disarm(trigger.id);
            trigger.status = 'expired';
            trigger.nextTickAt = null;
            ctx.store.update(trigger);
            safeEmit(ctx.emit, { type: 'trigger-expired', trigger });
            return 'Trigger has expired and cannot be resumed';
        }
        trigger.status = 'active';
        trigger.nextTickAt = new Date(now() + pollInterval(trigger.event)).toISOString();
        ctx.store.update(trigger);
        ctx.manager.arm(trigger);
        safeEmit(ctx.emit, { type: 'trigger-updated', trigger });
        return undefined;
    }
    ctx.manager.disarm(trigger.id);
    trigger.status = target;
    trigger.nextTickAt = null;
    ctx.store.update(trigger);
    safeEmit(ctx.emit, { type: target === 'paused' ? 'trigger-paused' : 'trigger-disarmed', trigger });
    return undefined;
}

/** Disarm and delete a watch; one with a fix in flight is kept, disarmed, until it lands. */
export function deleteTrigger(ctx: TriggerOpsContext, trigger: Trigger): void {
    ctx.manager.disarm(trigger.id);
    trigger.status = 'disarmed';
    trigger.revision += 1;
    trigger.nextTickAt = null;
    if (trigger.inFlight) ctx.store.update(trigger);
    else ctx.store.delete(trigger.id);
    safeEmit(ctx.emit, { type: 'trigger-disarmed', trigger });
}
