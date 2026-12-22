/**
 * The process database: schema, migrations and the process store's row
 * queries, in Rust over a shared {@link NativeDatabase}.
 *
 * Every call is synchronous and runs on the database's writer connection, so
 * it joins an enclosing `NativeDatabase.transaction`. Rows come back as plain
 * SQLite rows; mapping them to domain objects stays with the caller (forge's
 * `SqliteProcessStore`). There is no JavaScript fallback.
 *
 * A turn's tool args and results are stored once per turn: inserts pack the
 * `tool_calls` and `timeline` columns and every turn read resolves them
 * (`rust/core/src/store/tool_output.rs`), so rows read as they were written.
 *
 * These shapes alias `native-bindings.ts`, generated from the `#[napi]` items
 * in `rust/napi/src/process_store.rs`.
 */

import { observed } from './observe';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import {
    type NativeDatabase,
    nativeDatabaseHandle,
    type NativeSqliteRow,
    normalizeValue,
    withSqliteError,
} from './sqlite';

export type NativeProcessRecord = Bindings.NativeProcessRecord;
export type NativeProcessHistoryPage = Bindings.NativeProcessHistoryPage;
export type NativeProcessFilter = Bindings.NativeProcessReadFilter;
export type NativeProcessSchemaInfo = Bindings.NativeProcessSchemaInfo;
export type NativePromptCompletion = Bindings.NativePromptCompletion;
export type NativePromptAutocompleteQuery = Bindings.NativePromptAutocompleteQuery;
export type NativeRelayProjection = Bindings.NativeRelayProjection;
export type NativeStorageCounts = Bindings.NativeStorageCounts;
export type NativeCompactionBatch = Bindings.NativeCompactionBatch;

/** Rows of `text`, `source`, `workspaceId`, `processId` and `timestamp`, newest first. */
export interface NativePromptAutocompleteRows {
    exactPrefixMatches: NativeSqliteRow[];
    recentWorkspacePrompts: NativeSqliteRow[];
    recentProcessTurns: NativeSqliteRow[];
}

/** The exact addon slice the process store requires. */
export interface NativeProcessStoreAddon {
    NativeProcessStoreHandle: typeof Bindings.NativeProcessStoreHandle;
    initializeProcessDatabase: typeof Bindings.initializeProcessDatabase;
    processSchemaInfo: typeof Bindings.processSchemaInfo;
}

function isProcessStoreAddon(addon: unknown): addon is NativeProcessStoreAddon {
    const candidate = addon as NativeProcessStoreAddon | null;
    return (
        typeof candidate?.NativeProcessStoreHandle === 'function' &&
        // The last capability added; a binary without it predates the full store.
        typeof candidate.NativeProcessStoreHandle.prototype?.compactTurnToolOutput === 'function' &&
        typeof candidate.initializeProcessDatabase === 'function' &&
        typeof candidate.processSchemaInfo === 'function'
    );
}

/** Throws {@link NativeAddonLoadError} for a missing, unloadable or capability-stale binary. */
export function loadNativeProcessStore(): NativeProcessStoreAddon {
    const addon = loadNativeAddon();
    if (isProcessStoreAddon(addon)) return addon;
    const { binaryPath } = nativeAddonStatus();
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${binaryPath} loaded but does not export the process store.\n` +
            'The binary predates it — rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/**
 * The text stored as a process's `result`: a string as is, an object as JSON
 * without the fields its final turn already holds (`toolCalls`, `timeline`,
 * `pendingSuggestions`).
 */
export function processResultText(result: unknown): string {
    if (typeof result === 'string') return result;
    if (result && typeof result === 'object' && !Array.isArray(result)) {
        const addon = loadNativeAddon() as Partial<Pick<typeof Bindings, 'processResultText'>> | null;
        if (typeof addon?.processResultText !== 'function') {
            throw new NativeAddonLoadError(
                `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export processResultText.\n` +
                    'Rebuild it with `npm run build:native -w packages/coc-native`.',
            );
        }
        return addon.processResultText(JSON.stringify({ ...(result as Record<string, unknown>) }));
    }
    return JSON.stringify(result);
}

/** Thrown by {@link initializeProcessDatabase} for a database below the supported floor. */
export class NativeSchemaTooOldError extends Error {
    constructor(readonly version: number, message: string) {
        super(message);
        this.name = 'NativeSchemaTooOldError';
    }
}

/**
 * Apply PRAGMAs, tables, indexes, triggers and migrations, then stamp the
 * current `user_version`. Idempotent. A database older than
 * `processSchemaInfo().minSupportedVersion` (or unversioned but holding
 * `processes`) is refused with {@link NativeSchemaTooOldError} before
 * anything is written.
 */
export function initializeProcessDatabase(database: NativeDatabase): void {
    const handle = nativeDatabaseHandle(database);
    try {
        withSqliteError(() => loadNativeProcessStore().initializeProcessDatabase(handle));
    } catch (error) {
        const match = error instanceof Error ? error.message.match(/^\[sqlite-schema:too-old:(-?\d+)\] /) : null;
        if (match) throw new NativeSchemaTooOldError(Number(match[1]), (error as Error).message.slice(match[0].length));
        throw error;
    }
}

/** The schema version the native initializer stamps and the oldest it upgrades. */
export function processSchemaInfo(): NativeProcessSchemaInfo {
    return loadNativeProcessStore().processSchemaInfo();
}

function normalizeRow(row: Record<string, unknown>): NativeSqliteRow {
    const result: NativeSqliteRow = {};
    for (const [name, value] of Object.entries(row)) result[name] = normalizeValue(value);
    return result;
}

/**
 * The process store's row queries over one shared database. Values accept
 * the same shapes as `NativeStatement` parameters: `undefined` binds NULL and
 * booleans bind 0/1.
 */
export class NativeProcessStore {
    private readonly handle: Bindings.NativeProcessStoreHandle;

    public constructor(database: NativeDatabase) {
        const databaseHandle = nativeDatabaseHandle(database);
        this.handle = observed(new (loadNativeProcessStore().NativeProcessStoreHandle)(databaseHandle), 'process');
    }

    /** Insert a process row and its turn rows in one transaction. */
    public insertProcess(process: Record<string, unknown>, turns: Array<Record<string, unknown>> = []): void {
        withSqliteError(() => this.handle.insertProcess(normalizeRow(process), turns.map(normalizeRow)));
    }

    public getProcessRow(id: string): NativeSqliteRow | undefined {
        return withSqliteError(() => (this.handle.getProcessRow(id) as NativeSqliteRow | null) ?? undefined);
    }

    public getProcess(id: string): NativeProcessRecord | undefined {
        return withSqliteError(() => this.handle.getProcess(id) ?? undefined);
    }

    /** {@link getProcess} on a native worker: the Node thread stays free while it reads every turn. */
    public async getProcessAsync(id: string): Promise<NativeProcessRecord | undefined> {
        const handle = this.handle as Partial<Pick<Bindings.NativeProcessStoreHandle, 'getProcessAsync'>>;
        // An addon built before the async reads: read on this thread.
        if (typeof handle.getProcessAsync !== 'function') return this.getProcess(id);
        try {
            return (await handle.getProcessAsync(id)) ?? undefined;
        } catch (error) {
            return withSqliteError(() => { throw error; });
        }
    }

    public getProcessBySdkSessionId(sdkSessionId: string): NativeProcessRecord | undefined {
        return withSqliteError(() => this.handle.getProcessBySdkSessionId(sdkSessionId) ?? undefined);
    }

    public getTurnRows(processId: string): NativeSqliteRow[] {
        return withSqliteError(() => this.handle.getTurnRows(processId) as NativeSqliteRow[]);
    }

    public getSdkSessionIds(workspaceId: string): string[] {
        return withSqliteError(() => this.handle.getSdkSessionIds(workspaceId));
    }

    public getPendingAskUserCounts(processIds: readonly string[]): Bindings.NativePendingAskUserCount[] {
        return withSqliteError(() => this.handle.getPendingAskUserCounts([...processIds]));
    }

    /** `undefined` for a missing process or one in another workspace. */
    public getProcessHistory(
        id: string,
        workspaceId: string | undefined,
        limit: number,
        beforeTurnIndex?: number,
        light?: boolean,
    ): NativeProcessHistoryPage | undefined {
        return withSqliteError(() => this.handle.getProcessHistory(id, workspaceId, limit, beforeTurnIndex, light) ?? undefined);
    }

    /** {@link getProcessHistory} on a native worker (a read connection): the Node thread stays free. */
    public async getProcessHistoryAsync(
        id: string,
        workspaceId: string | undefined,
        limit: number,
        beforeTurnIndex?: number,
        light?: boolean,
    ): Promise<NativeProcessHistoryPage | undefined> {
        const handle = this.handle as Partial<Pick<Bindings.NativeProcessStoreHandle, 'getProcessHistoryAsync'>>;
        if (typeof handle.getProcessHistoryAsync !== 'function') return this.getProcessHistory(id, workspaceId, limit, beforeTurnIndex, light);
        try {
            return (await handle.getProcessHistoryAsync(id, workspaceId, limit, beforeTurnIndex, light)) ?? undefined;
        } catch (error) {
            return withSqliteError(() => { throw error; });
        }
    }

    public countProcesses(filter?: NativeProcessFilter): number {
        return withSqliteError(() => this.handle.countProcesses(filter));
    }

    /** Ids newest activity first. */
    public getProcessIds(filter?: NativeProcessFilter): string[] {
        return withSqliteError(() => this.handle.getProcessIds(filter));
    }

    public clearProcesses(filter?: NativeProcessFilter): number {
        return withSqliteError(() => this.handle.clearProcesses(filter));
    }

    public deleteProcess(id: string): number {
        return withSqliteError(() => this.handle.deleteProcess(id));
    }

    /**
     * Assign process columns (`{ column: value }`, insertion order kept).
     * `syncSessionId` also moves the active provider binding's `sessionId`.
     */
    public updateProcess(id: string, assignments: Record<string, unknown>, syncSessionId?: string): number {
        const columns = Object.keys(assignments);
        const values = columns.map(column => normalizeValue(assignments[column]));
        return withSqliteError(() => this.handle.updateProcess(id, columns, values, syncSessionId));
    }

    public setProcessPinned(id: string, pinnedAt: string | null): number {
        return withSqliteError(() => this.handle.setProcessPinned(id, pinnedAt));
    }

    public setPinOrder(workspaceId: string, entries: Array<{ id: string; pinnedAt: string }>): string[] {
        return withSqliteError(() => this.handle.setPinOrder(workspaceId, entries));
    }

    public setProcessesArchived(ids: string[], archived: boolean): number {
        return withSqliteError(() => this.handle.setProcessesArchived(ids, archived));
    }

    public getPinnedProcessRows(workspaceId: string): NativeSqliteRow[] {
        return withSqliteError(() => this.handle.getPinnedProcessRows(workspaceId) as NativeSqliteRow[]);
    }

    public setTurnDeleted(processId: string, turnIndex: number, deletedAt: string | null): number {
        return withSqliteError(() => this.handle.setTurnDeleted(processId, turnIndex, deletedAt));
    }

    public hardDeleteTurn(processId: string, turnIndex: number): number {
        return withSqliteError(() => this.handle.hardDeleteTurn(processId, turnIndex));
    }

    public setTurnPinned(processId: string, turnIndex: number, pinnedAt: string | null): number {
        return withSqliteError(() => this.handle.setTurnPinned(processId, turnIndex, pinnedAt));
    }

    public setTurnArchived(processId: string, turnIndex: number, archived: boolean): number {
        return withSqliteError(() => this.handle.setTurnArchived(processId, turnIndex, archived));
    }

    public getPinnedTurnRows(processId: string): NativeSqliteRow[] {
        return withSqliteError(() => this.handle.getPinnedTurnRows(processId) as NativeSqliteRow[]);
    }

    public updateTurnContent(processId: string, turnIndex: number, content: string): number {
        return withSqliteError(() => this.handle.updateTurnContent(processId, turnIndex, content));
    }

    public updateUserTurnField(
        processId: string,
        turnIndex: number,
        field: 'sdk_event_id' | 'repo_group_context' | 'chat_mode_context',
        value: string,
    ): number {
        return withSqliteError(() => this.handle.updateUserTurnField(processId, turnIndex, field, value));
    }

    /** Copy visible turns (through `upToTurnIndex`) as historical, finished turns. */
    public copyTurns(targetId: string, sourceId: string, upToTurnIndex?: number): number {
        return withSqliteError(() => this.handle.copyTurns(targetId, sourceId, upToTurnIndex));
    }

    public getSeenMap(workspaceId: string): Record<string, string> {
        const map: Record<string, string> = {};
        for (const entry of withSqliteError(() => this.handle.getSeenMap(workspaceId))) {
            if (entry.seenAt != null) map[entry.processId] = entry.seenAt;
        }
        return map;
    }

    /** `seenAt: null` marks the process unseen. One transaction. */
    public markSeen(entries: Array<{ processId: string; seenAt: string | null }>): void {
        const native = entries.map(({ processId, seenAt }) => ({ processId, seenAt: seenAt ?? undefined }));
        withSqliteError(() => this.handle.markSeen(native));
    }

    public getUnseenCount(workspaceId: string): number {
        return withSqliteError(() => this.handle.getUnseenCount(workspaceId));
    }

    // ── Conversation appends and truncation ─────────────────────────────

    /**
     * The index for a turn about to be appended. `filterStreaming` first drops
     * live streaming placeholders (not a history edit) and reuses the
     * assistant placeholder's index unless a later turn exists.
     */
    public claimTurnIndex(processId: string, filterStreaming: boolean): number {
        return withSqliteError(() => this.handle.claimTurnIndex(processId, filterStreaming));
    }

    /** Insert turn rows as given; each carries its own `process_id`. */
    public insertTurns(turns: Array<Record<string, unknown>>): void {
        withSqliteError(() => this.handle.insertTurns(turns.map(normalizeRow)));
    }

    /** Stamp `last_event_at`; `preview` also replaces `last_message_preview`. */
    public touchProcess(processId: string, lastEventAt: string, preview?: string): number {
        return withSqliteError(() => this.handle.touchProcess(processId, lastEventAt, preview));
    }

    /** Assign `last_event_at` and `last_message_preview`, `null` included. */
    public setLastActivity(processId: string, lastEventAt: string | null, preview: string | null): number {
        return withSqliteError(() => this.handle.setLastActivity(processId, lastEventAt, preview));
    }

    /** Hard-delete turns from `fromTurnIndex` on and return them in order. */
    public truncateTurns(processId: string, fromTurnIndex: number): NativeSqliteRow[] {
        return withSqliteError(() => this.handle.truncateTurns(processId, fromTurnIndex) as NativeSqliteRow[]);
    }

    // ── Tool output compaction ──────────────────────────────────────────

    /** Pack up to `batchSize` finished turns stored, before packing, after row id `afterId`. */
    public compactTurnToolOutput(afterId: number, batchSize: number): NativeCompactionBatch {
        return withSqliteError(() => this.handle.compactTurnToolOutput(afterId, batchSize));
    }

    /** Drop the fields the final turn holds from up to `batchSize` stored results after `afterRowId`. */
    public compactProcessResults(afterRowId: number, batchSize: number): NativeCompactionBatch {
        return withSqliteError(() => this.handle.compactProcessResults(afterRowId, batchSize));
    }

    // ── Workspaces ──────────────────────────────────────────────────────

    /** Insert or replace a workspace row. */
    public registerWorkspace(workspace: Record<string, unknown>): void {
        withSqliteError(() => this.handle.registerWorkspace(normalizeRow(workspace)));
    }

    public getWorkspaceRows(): NativeSqliteRow[] {
        return withSqliteError(() => this.handle.getWorkspaceRows() as NativeSqliteRow[]);
    }

    public getWorkspaceRow(id: string): NativeSqliteRow | undefined {
        return withSqliteError(() => (this.handle.getWorkspaceRow(id) as NativeSqliteRow | null) ?? undefined);
    }

    public removeWorkspace(id: string): number {
        return withSqliteError(() => this.handle.removeWorkspace(id));
    }

    public clearWorkspaces(): number {
        return withSqliteError(() => this.handle.clearWorkspaces());
    }

    /** Assign workspace columns (`{ column: value }`, insertion order kept); `id` is not assignable. */
    public updateWorkspace(id: string, assignments: Record<string, unknown>): number {
        const columns = Object.keys(assignments);
        const values = columns.map(column => normalizeValue(assignments[column]));
        return withSqliteError(() => this.handle.updateWorkspace(id, columns, values));
    }

    /**
     * Re-key every reference to workspace `oldId` in one transaction. False,
     * with nothing changed, for empty or equal ids, an unknown `oldId` or a
     * taken `newId`.
     */
    public renameWorkspaceId(oldId: string, newId: string): boolean {
        return withSqliteError(() => this.handle.renameWorkspaceId(oldId, newId));
    }

    public storageCounts(): NativeStorageCounts {
        return withSqliteError(() => this.handle.storageCounts());
    }

    // ── Prompt history ──────────────────────────────────────────────────

    /** `likePattern` is escaped with `\\`; candidates are longer than `minLength` characters. */
    public bestPromptCompletion(likePattern: string, minLength: number): NativePromptCompletion | undefined {
        return withSqliteError(() => this.handle.bestPromptCompletion(likePattern, minLength) ?? undefined);
    }

    public promptAutocompleteRows(query: NativePromptAutocompleteQuery): NativePromptAutocompleteRows {
        return withSqliteError(() => this.handle.promptAutocompleteRows(query) as NativePromptAutocompleteRows);
    }

    /** Up to `limit` (clamped to 1–200) distinct prompts, most recent first. */
    public recentUserPrompts(workspaceId: string, limit: number): string[] {
        return withSqliteError(() => this.handle.recentUserPrompts(workspaceId, limit));
    }

    // ── Relay projections ───────────────────────────────────────────────

    /** `id`, `status`, `error`, and the metadata's `owner` (workspace id) and `mode`. */
    public getProcessOwnerRow(id: string): NativeSqliteRow | undefined {
        return withSqliteError(() => (this.handle.getProcessOwnerRow(id) as NativeSqliteRow | null) ?? undefined);
    }

    public hasRelayRequestAdmission(processId: string, relayRequestId: string): boolean {
        return withSqliteError(() => this.handle.hasRelayRequestAdmission(processId, relayRequestId));
    }

    public hasRelayReceiptTurn(processId: string, relayRequestId: string): boolean {
        return withSqliteError(() => this.handle.hasRelayReceiptTurn(processId, relayRequestId));
    }

    public getRelayRequestProjection(processId: string, relayRequestId: string): NativeRelayProjection {
        return withSqliteError(() => this.handle.getRelayRequestProjection(processId, relayRequestId));
    }
}
