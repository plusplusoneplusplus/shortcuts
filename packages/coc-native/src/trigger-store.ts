/**
 * coc's trigger records (`triggers`) in Rust over a shared
 * {@link NativeDatabase} (`rust/core/src/store/trigger.rs`).
 *
 * The table creates itself on construction (in-memory test databases need
 * no migration) and gains the Sentinel to-do columns on older databases.
 * Every call is synchronous on the writer connection, so it joins an
 * enclosing `NativeDatabase.transaction`. `event`, `action`, `binding` and
 * `delivery` are JSON text: the caller serializes and parses them.
 */

import { observed } from './observe';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { type NativeDatabase, nativeDatabaseHandle, withSqliteError } from './sqlite';

/** One `triggers` row (`expiresAt: null` never expires). */
export type NativeTriggerRecord = Bindings.NativeTriggerRecord;

/** The exact addon slice the trigger store requires. */
export interface NativeTriggerStoreAddon {
    NativeTriggerStoreHandle: typeof Bindings.NativeTriggerStoreHandle;
}

function isTriggerStoreAddon(addon: unknown): addon is NativeTriggerStoreAddon {
    return typeof (addon as NativeTriggerStoreAddon | null)?.NativeTriggerStoreHandle === 'function';
}

/** Throws {@link NativeAddonLoadError} for a missing, unloadable or capability-stale binary. */
export function loadNativeTriggerStore(): NativeTriggerStoreAddon {
    const addon = loadNativeAddon();
    if (isTriggerStoreAddon(addon)) return addon;
    const { binaryPath } = nativeAddonStatus();
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${binaryPath} loaded but does not export the trigger store.\n` +
            'The binary predates it — rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** The trigger store's queries over one shared database. */
export class NativeTriggerStore {
    private readonly handle: Bindings.NativeTriggerStoreHandle;

    public constructor(database: NativeDatabase) {
        const databaseHandle = nativeDatabaseHandle(database);
        this.handle = withSqliteError(() => observed(new (loadNativeTriggerStore().NativeTriggerStoreHandle)(databaseHandle), 'trigger'));
    }

    /** Insert a trigger; an active one throws once the server-wide limit (50) is reached. */
    public insert(record: NativeTriggerRecord): void {
        withSqliteError(() => this.handle.insert(record));
    }

    /** Overwrite a trigger by id. */
    public update(record: NativeTriggerRecord): void {
        withSqliteError(() => this.handle.update(record));
    }

    /** Write only while the stored revision is still `expectedRevision`; false on a lost race. */
    public updateIfRevision(record: NativeTriggerRecord, expectedRevision: number): boolean {
        return withSqliteError(() => this.handle.updateIfRevision(record, expectedRevision));
    }

    public getById(id: string): NativeTriggerRecord | null {
        return withSqliteError(() => this.handle.getById(id) ?? null);
    }

    /** A conversation's triggers, newest first. */
    public getByProcess(processId: string): NativeTriggerRecord[] {
        return withSqliteError(() => this.handle.getByProcess(processId));
    }

    /** A workspace's triggers, newest first. */
    public getByWorkspace(workspaceId: string): NativeTriggerRecord[] {
        return withSqliteError(() => this.handle.getByWorkspace(workspaceId));
    }

    /** Every active trigger, oldest first. */
    public getActive(): NativeTriggerRecord[] {
        return withSqliteError(() => this.handle.getActive());
    }

    /** Every trigger, newest first. */
    public getAll(): NativeTriggerRecord[] {
        return withSqliteError(() => this.handle.getAll());
    }

    public delete(id: string): boolean {
        return withSqliteError(() => this.handle.delete(id));
    }

    public countActive(): number {
        return withSqliteError(() => this.handle.countActive());
    }

    /** Take the SQLite writer inside an open transaction. */
    public reserveWriter(): void {
        withSqliteError(() => this.handle.reserveWriter());
    }
}
