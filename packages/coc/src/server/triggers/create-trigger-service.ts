/**
 * Shared trigger creation for REST and server-owned tools. Request
 * validation, the record a request builds and reuse of the chat's existing
 * monitor are decided by coc-native (`validateCreateTriggerBody`,
 * `buildTriggerFromCreateRequest`, `planTriggerMonitorReuse`); this file
 * checks ownership and persists, arms and broadcasts.
 */
import {
    applyTriggerPatch,
    buildTriggerFromCreateRequest,
    planTriggerMonitorReuse,
    validateCreateTriggerBody,
} from '@plusplusoneplusplus/coc-native';
import type { TriggerStore } from './trigger-store';
import type { TriggerManager, TriggerEventEmit } from './trigger-manager';
import type { Trigger } from './trigger-types';

export interface CreateTriggerContext {
    store: TriggerStore;
    manager: TriggerManager;
    /** Optional WebSocket emitter for broadcasting trigger state changes. */
    emit?: TriggerEventEmit;
    /** Clock injection for deterministic tests. Defaults to `Date.now`. */
    now?: () => number;
    /**
     * Resolve a process (conversation) ID to its owning workspace. Used on
     * create to verify that `processId` and `action.processId` belong to the
     * route workspace, so a trigger cannot be stored under one workspace while
     * firing follow-ups into another. When omitted, cross-workspace process
     * verification is skipped.
     */
    resolveWorkspaceId?: (processId: string) => Promise<string | undefined>;
    validatePrOwner?: (workspaceId: string, processId: string, originId: string, prId: string) => Promise<void>;
}

export class CreateTriggerError extends Error {
    constructor(readonly statusCode: number, message: string) {
        super(message);
        this.name = 'CreateTriggerError';
    }
}

export type CreateTriggerFn = (
    workspaceId: string,
    body: Record<string, unknown>,
    reuseCiMonitor?: boolean,
) => Promise<Trigger>;

/** Validate ownership, persist, schedule and broadcast on the owning server. */
export async function createTrigger(
    ctx: CreateTriggerContext,
    workspaceId: string,
    body: Record<string, unknown>,
    reuseCiMonitor = false,
    watch = true,
): Promise<Trigger> {
    const validation = validateCreateTriggerBody(body);
    if (!validation.valid) {
        throw new CreateTriggerError(400, validation.error!);
    }
    const processId = body.processId as string;
    const action = body.action as Record<string, unknown> | undefined;
    const actionProcessId = action?.processId as string | undefined;
    if (ctx.resolveWorkspaceId) {
        for (const id of new Set([processId, actionProcessId ?? processId])) {
            const owner = await ctx.resolveWorkspaceId(id);
            if (owner !== undefined && owner !== workspaceId) {
                throw new CreateTriggerError(400, `${id === processId ? 'processId' : 'action.processId'} belongs to a different workspace`);
            }
        }
    }
    const now = ctx.now ?? Date.now;
    const candidate = buildTriggerFromCreateRequest<Trigger>(workspaceId, body, now);
    if (candidate.action.processId !== processId) {
        throw new CreateTriggerError(400, 'PR repairs must target their originating owner conversation');
    }
    if (candidate.event.monitor === 'ci-failure' && ctx.validatePrOwner) {
        try {
            await ctx.validatePrOwner(workspaceId, processId, candidate.event.originId, candidate.event.prId);
        } catch (error) {
            throw new CreateTriggerError(409, error instanceof Error ? error.message : String(error));
        }
    }
    // No awaits between lookup and insertion: concurrent retries cannot insert duplicates.
    if (reuseCiMonitor) {
        const triggers = ctx.store.getByWorkspace(workspaceId);
        const reuse = planTriggerMonitorReuse(candidate, triggers, now(), watch);
        if (reuse) {
            const existing = triggers[reuse.index];
            if (reuse.error) throw new CreateTriggerError(409, reuse.error);
            if (reuse.update) {
                const paused = { ...existing };
                // Widening replaces the event object, so the rollback copy keeps the old one.
                if (reuse.upgrade) existing.event = { ...existing.event };
                applyTriggerPatch(existing, reuse.update);
                ctx.store.update(existing);
                try { ctx.manager.arm(existing); } catch (err) {
                    ctx.store.update(paused);
                    throw err;
                }
                try { ctx.emit?.({ type: 'trigger-updated', trigger: existing }); } catch { /* best-effort */ }
            }
            return existing;
        }
    }
    if (!watch) {
        candidate.status = 'paused';
        candidate.nextTickAt = null;
    }
    try { ctx.store.insert(candidate); } catch (err) {
        throw new CreateTriggerError(409, err instanceof Error ? err.message : String(err));
    }
    try { ctx.manager.arm(candidate); } catch (err) {
        ctx.store.delete(candidate.id);
        throw err;
    }
    try { ctx.emit?.({ type: 'trigger-created', trigger: candidate }); } catch { /* best-effort */ }
    return candidate;
}
