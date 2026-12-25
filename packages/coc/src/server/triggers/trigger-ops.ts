/**
 * Pull request watch (CI auto-fix trigger) operations behind AutomationService:
 * scope checks, create, pause / resume, delete and a one-time repair. The REST
 * routes are gone; clients use the RPC. Bound Sentinel To-do rules are not
 * reachable here.
 */

import { changeTriggerStatus, removeTrigger } from '@plusplusoneplusplus/coc-native';
import { logAutomationScopeMismatch } from '../shared/automation-scope';
import type { TriggerStore } from './trigger-store';
import type { TriggerEventEmit } from './trigger-watches';
import type { Trigger, TriggerChangeEvent } from './trigger-types';
import { createTrigger, type CreateTriggerContext } from './create-trigger-service';
export { CreateTriggerError } from './create-trigger-service';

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
    const before = structuredClone(trigger);
    const change = changeTriggerStatus(trigger, target, now());
    if (!change.arm) ctx.manager.disarm(trigger.id);
    ctx.store.update(trigger);
    if (change.arm) {
        try { ctx.manager.arm(trigger); } catch (err) {
            ctx.store.update(before);
            throw err;
        }
    }
    safeEmit(ctx.emit, { type: change.emit, trigger });
    return change.error;
}

/** The status of a watch whose sandbox was deleted. */
export const SANDBOX_DELETED_STATUS = 'Its sandbox was deleted';

/** End the active and paused watches of a workspace, for good: a deleted sandbox leaves nothing to fix. */
export function endWorkspaceWatches(ctx: TriggerOpsContext, workspaceId: string): void {
    for (const trigger of ctx.store.getByWorkspace(workspaceId)) {
        if (trigger.status !== 'active' && trigger.status !== 'paused') {continue;}
        if (trigger.event.type === 'condition-monitor' && trigger.event.monitor === 'ci-failure') {
            trigger.event.repairStatus = SANDBOX_DELETED_STATUS;
        }
        setTriggerStatus(ctx, trigger, 'disarmed');
    }
}

/** Disarm and delete a watch; one with a fix in flight is kept, disarmed, until it lands. */
export function deleteTrigger(ctx: TriggerOpsContext, trigger: Trigger): void {
    ctx.manager.disarm(trigger.id);
    const { keep } = removeTrigger(trigger);
    if (keep) ctx.store.update(trigger);
    else ctx.store.delete(trigger.id);
    safeEmit(ctx.emit, { type: 'trigger-disarmed', trigger });
}
