/**
 * Auto-fix on by default for project threads' pull requests.
 *
 * A project thread (a chat in a project's repo-group workspace or in one of
 * its sandboxes) that opens a PR owns it: when CI fails or the PR gets merge
 * conflicts that block merging, the thread should fix it without a person
 * switching "Auto-fix CI & conflicts" on first. So the first time a PR is
 * bound to such a chat, this arms the PR's `ci-failure` monitor with the
 * `ci-and-conflicts` scope, for GitHub and Azure DevOps alike (the monitor
 * reads provider mergeability through the shared PR service).
 *
 * Armed once per (origin, PR, chat): the `pr_auto_repair_armed` row records
 * it, so a person who turns auto-fix off for a PR is never overridden by a
 * later turn re-detecting the same PR. The admin setting
 * `pullRequests.autoRepairProjectThreads` turns the default off.
 *
 * Best effort: never throws. A PR must never fail because its monitor could
 * not be armed.
 */

import type { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import { isRepoGroupWorkspaceId } from '../workspaces/repo-group-workspace';
import { isSandboxWorkspaceId } from '../sandboxes/sandbox-service';
import { bareTaskIdForProcess } from '../processes/record-pull-request-binding';
import type { CreateTriggerFn } from './create-trigger-service';
import type { Trigger } from './trigger-types';

/** Whether a chat in `workspaceId` is a project thread (project repo group or sandbox). */
export function isProjectThreadWorkspace(workspaceId: string | undefined): boolean {
    return !!workspaceId && (isRepoGroupWorkspaceId(workspaceId) || isSandboxWorkspaceId(workspaceId));
}

export interface PrAutoRepairTarget {
    originId: string;
    prId: string;
}

export interface AutoArmPrRepairDeps {
    getDatabase?(): NativeDatabase;
    createTrigger?: CreateTriggerFn;
    /** Live admin setting; defaults to on. */
    enabled?: () => boolean;
    /** Orchestrator chats never own PRs; skip them. */
    isOrchestrator?: (processId: string) => Promise<boolean> | boolean;
}

export type AutoArmPrRepairResult =
    | { armed: true; trigger: Trigger }
    | { armed: false; reason: 'disabled' | 'not-project-thread' | 'already-armed-once' | 'unavailable' | 'orchestrator' | 'failed'; error?: string };

/** Remembers which (origin, PR, chat) were auto-armed, so a person's opt-out sticks. */
export class PrAutoRepairLedger {
    private readonly db: NativeDatabase;

    constructor(db: NativeDatabase) {
        this.db = db;
        db.exec(`
            CREATE TABLE IF NOT EXISTS pr_auto_repair_armed (
                origin_id TEXT NOT NULL,
                pr_id TEXT NOT NULL,
                task_id TEXT NOT NULL,
                armed_at TEXT NOT NULL,
                PRIMARY KEY (origin_id, pr_id, task_id)
            )
        `);
    }

    has(originId: string, prId: string, taskId: string): boolean {
        return !!this.db.prepare('SELECT 1 AS hit FROM pr_auto_repair_armed WHERE origin_id = ? AND pr_id = ? AND task_id = ?')
            .get(originId, prId, taskId);
    }

    record(originId: string, prId: string, taskId: string, now = new Date().toISOString()): void {
        this.db.prepare('INSERT OR IGNORE INTO pr_auto_repair_armed (origin_id, pr_id, task_id, armed_at) VALUES (?, ?, ?, ?)')
            .run(originId, prId, taskId, now);
    }
}

/**
 * Arm auto-fix (CI and conflicts) for `target`, owned by `processId` in
 * `workspaceId`, unless it is off, not a project thread, or was armed before.
 */
export async function autoArmPrRepair(
    deps: AutoArmPrRepairDeps,
    workspaceId: string | undefined,
    processId: string,
    target: PrAutoRepairTarget,
): Promise<AutoArmPrRepairResult> {
    try {
        if (deps.enabled && !deps.enabled()) return { armed: false, reason: 'disabled' };
        if (!workspaceId || !isProjectThreadWorkspace(workspaceId)) return { armed: false, reason: 'not-project-thread' };
        const db = deps.getDatabase?.();
        if (!db || !deps.createTrigger) return { armed: false, reason: 'unavailable' };
        if (deps.isOrchestrator && await deps.isOrchestrator(processId)) return { armed: false, reason: 'orchestrator' };
        const ledger = new PrAutoRepairLedger(db);
        const taskId = bareTaskIdForProcess(processId);
        if (ledger.has(target.originId, target.prId, taskId)) return { armed: false, reason: 'already-armed-once' };
        const trigger = await deps.createTrigger(workspaceId, {
            processId,
            event: { type: 'condition-monitor', monitor: 'ci-failure', originId: target.originId, prId: target.prId, repairScope: 'ci-and-conflicts' },
        }, true);
        ledger.record(target.originId, target.prId, taskId);
        getLogger().info(LogCategory.AI, `[PrAutoRepair] Auto-fix (CI & conflicts) on for PR ${target.prId} in ${processId}`);
        return { armed: true, trigger };
    } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        getLogger().debug(LogCategory.AI, `[PrAutoRepair] Could not arm PR ${target.prId} for ${processId}: ${error}`);
        return { armed: false, reason: 'failed', error };
    }
}

/** Arm every target in turn; returns how many were armed. Never throws. */
export async function autoArmPrRepairs(
    deps: AutoArmPrRepairDeps,
    workspaceId: string | undefined,
    processId: string,
    targets: readonly PrAutoRepairTarget[],
): Promise<number> {
    let armed = 0;
    for (const target of targets) {
        if ((await autoArmPrRepair(deps, workspaceId, processId, target)).armed) armed += 1;
    }
    return armed;
}
