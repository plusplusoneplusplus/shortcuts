/**
 * Cron (chat loop) operations behind AutomationService: scope checks and
 * pause / resume / cancel. The REST routes are gone; clients use the RPC.
 */

import { logAutomationScopeMismatch } from '../shared/automation-scope';
import type { CronStore } from './cron-store';
import type { CronExecutor, CronEventEmit } from './cron-executor';
import type { CronEntry, CronChangeEvent } from './cron-types';

// ============================================================================
// Types
// ============================================================================

export interface CronOpsContext {
    store: CronStore;
    executor: CronExecutor;
    /** Optional WebSocket emitter for broadcasting cron state changes. */
    emit?: CronEventEmit;
    /**
     * Resolve a process (conversation) ID to its owning workspace. Used as the
     * compatibility path for legacy cron rows created before `workspaceId` was
     * persisted: ownership is derived from the cron's process and backfilled.
     * When omitted, legacy rows without a `workspaceId` are treated as
     * unowned and are unreachable through workspace-scoped item routes.
     */
    resolveWorkspaceId?: (processId: string) => Promise<string | undefined>;
}

/**
 * Resolve a cron by ID, returning it only when it belongs to the requested
 * workspace. Returns `null` (→ 404) for unknown crons and for crons owned by a
 * different workspace, logging a structured warning in the mismatch case.
 *
 * Legacy rows without a persisted `workspaceId` are resolved from their process
 * via `resolveWorkspaceId`; on a match the ownership is backfilled and persisted
 * before the caller mutates the record.
 */
export async function resolveCronForWorkspace(
    ctx: CronOpsContext,
    workspaceId: string,
    cronId: string,
): Promise<CronEntry | null> {
    const cron = ctx.store.getById(cronId);
    if (!cron) return null;

    if (cron.workspaceId != null) {
        if (cron.workspaceId === workspaceId) return cron;
        logAutomationScopeMismatch('cron', cronId, workspaceId, cron.workspaceId);
        return null;
    }

    // Legacy row without a persisted workspaceId — derive ownership from the
    // process record, then backfill so future scope checks are direct.
    if (ctx.resolveWorkspaceId) {
        const resolved = await ctx.resolveWorkspaceId(cron.processId);
        if (resolved === workspaceId) {
            cron.workspaceId = workspaceId;
            ctx.store.update(cron);
            return cron;
        }
        logAutomationScopeMismatch('cron', cronId, workspaceId, resolved);
        return null;
    }

    logAutomationScopeMismatch('cron', cronId, workspaceId, undefined);
    return null;
}

function safeEmit(emit: CronEventEmit | undefined, event: CronChangeEvent): void {
    if (!emit) return;
    try {
        emit(event);
    } catch {
        // Best-effort broadcast — never fail the request.
    }
}

/** Pause an active cron. Returns an error message when it isn't active. */
export function pauseCron(ctx: CronOpsContext, cron: CronEntry, reason = 'user-paused'): string | undefined {
    if (cron.status !== 'active') return `Cannot pause cron in status: ${cron.status}`;
    ctx.executor.disarmTimer(cron.id);
    cron.status = 'paused';
    cron.pausedReason = reason;
    cron.nextTickAt = null;
    ctx.store.update(cron);
    safeEmit(ctx.emit, { type: 'cron-paused', cron });
    return undefined;
}

/**
 * Resume a paused cron. A cron past its expiry is marked expired instead.
 * Returns an error message when it can't resume.
 */
export function resumeCron(ctx: CronOpsContext, cron: CronEntry, now = Date.now()): string | undefined {
    if (cron.status !== 'paused') return `Cannot resume cron in status: ${cron.status}`;
    if (now >= new Date(cron.expiresAt).getTime()) {
        cron.status = 'expired';
        cron.nextTickAt = null;
        ctx.store.update(cron);
        safeEmit(ctx.emit, { type: 'cron-expired', cron });
        return 'Cron has expired and cannot be resumed';
    }
    cron.status = 'active';
    cron.pausedReason = null;
    cron.consecutiveFailures = 0;
    cron.nextTickAt = new Date(now + cron.intervalMs).toISOString();
    ctx.store.update(cron);
    ctx.executor.armTimer(cron);
    safeEmit(ctx.emit, { type: 'cron-resumed', cron });
    return undefined;
}

/** Cancel a cron for good (it stays listed as cancelled). */
export function cancelCron(ctx: CronOpsContext, cron: CronEntry): void {
    ctx.executor.disarmTimer(cron.id);
    cron.status = 'cancelled';
    cron.nextTickAt = null;
    ctx.store.update(cron);
    safeEmit(ctx.emit, { type: 'cron-cancelled', cron });
}
