/**
 * `Trigger` records in the shared `processes.db`, through coc-native's
 * `NativeTriggerStore` (Rust; it creates the `triggers` table and adds the
 * Sentinel To-do columns to older tables, and enforces the server-wide
 * active-trigger limit on insert).
 *
 * `event`, `action`, `binding` and `delivery` are discriminated unions,
 * persisted as JSON TEXT that is serialized and parsed here. A
 * never-expiring trigger (`expiresAt: null`) is stored as an empty
 * `expires_at` so the NOT NULL column survives.
 */

import { NativeTriggerStore, type NativeDatabase, type NativeTriggerRecord } from '@plusplusoneplusplus/coc-native';
import type { Trigger, TriggerStatus, TriggerEvent, TriggerAction, TriggerOutcome } from './trigger-types';

export class TriggerStore {
    private readonly db: NativeDatabase;
    private readonly native: NativeTriggerStore;

    constructor(db: NativeDatabase) {
        this.db = db;
        this.native = new NativeTriggerStore(db);
    }

    /**
     * Insert a new trigger.
     * Throws if the server-wide active trigger limit would be exceeded.
     */
    insert(trigger: Trigger): void {
        this.native.insert(toRecord(trigger));
    }

    /** Update an existing trigger (by id). */
    update(trigger: Trigger): void {
        this.native.update(toRecord(trigger));
    }

    /**
     * Write `trigger` only if the stored revision still equals
     * `expectedRevision`. Returns false (nothing written) on a lost race.
     */
    updateIfRevision(trigger: Trigger, expectedRevision: number): boolean {
        return this.native.updateIfRevision(toRecord(trigger), expectedRevision);
    }

    /** Reserve the SQLite writer before reading state shared with the to-do ledger. */
    transaction<T>(operation: () => T): T {
        return this.db.transaction(() => {
            this.native.reserveWriter();
            return operation();
        })();
    }

    /** Get a trigger by id, or null if not found. */
    getById(id: string): Trigger | null {
        const record = this.native.getById(id);
        return record ? toTrigger(record) : null;
    }

    /** Get all triggers for a given process, newest first. */
    getByProcess(processId: string): Trigger[] {
        return this.native.getByProcess(processId).map(toTrigger);
    }

    /** Get all triggers for a given workspace, newest first. */
    getByWorkspace(workspaceId: string): Trigger[] {
        return this.native.getByWorkspace(workspaceId).map(toTrigger);
    }

    /** Get all active triggers, oldest first. */
    getActive(): Trigger[] {
        return this.native.getActive().map(toTrigger);
    }

    /** Get all triggers (any status). */
    getAll(): Trigger[] {
        return this.native.getAll().map(toTrigger);
    }

    /** Delete a trigger by id. */
    delete(id: string): boolean {
        return this.native.delete(id);
    }

    /** Count active triggers server-wide. */
    countActive(): number {
        return this.native.countActive();
    }
}

function toTrigger(record: NativeTriggerRecord): Trigger {
    return {
        id: record.id,
        workspaceId: record.workspaceId,
        processId: record.processId,
        status: record.status as TriggerStatus,
        event: JSON.parse(record.event) as TriggerEvent,
        action: JSON.parse(record.action) as TriggerAction,
        inFlight: record.inFlight,
        createdAt: record.createdAt,
        expiresAt: record.expiresAt ?? null,
        lastTickAt: record.lastTickAt ?? null,
        nextTickAt: record.nextTickAt ?? null,
        revision: record.revision,
        ...(record.binding ? { binding: JSON.parse(record.binding) } : {}),
        ...(record.outcome ? { outcome: record.outcome as TriggerOutcome } : {}),
        ...(record.outcomeReason ? { outcomeReason: record.outcomeReason } : {}),
        ...(record.delivery ? { delivery: JSON.parse(record.delivery) } : {}),
    };
}

function toRecord(trigger: Trigger): NativeTriggerRecord {
    return {
        id: trigger.id,
        workspaceId: trigger.workspaceId,
        processId: trigger.processId,
        status: trigger.status,
        event: JSON.stringify(trigger.event),
        action: JSON.stringify(trigger.action),
        inFlight: !!trigger.inFlight,
        createdAt: trigger.createdAt,
        expiresAt: trigger.expiresAt || undefined,
        lastTickAt: trigger.lastTickAt ?? undefined,
        nextTickAt: trigger.nextTickAt ?? undefined,
        revision: trigger.revision ?? 1,
        binding: trigger.binding ? JSON.stringify(trigger.binding) : undefined,
        outcome: trigger.outcome ?? undefined,
        outcomeReason: trigger.outcomeReason ?? undefined,
        delivery: trigger.delivery ? JSON.stringify(trigger.delivery) : undefined,
    };
}
