/**
 * The process database: schema, migrations and the process store's row
 * queries, in Rust over a shared {@link NativeDatabase}.
 *
 * Every call is synchronous and runs on the database's writer connection, so
 * it joins an enclosing `NativeDatabase.transaction` (`…Async` reads run on a
 * native worker). The row methods return plain SQLite rows; the domain
 * methods take and return forge's `AIProcess`, `ConversationTurn` and
 * `WorkspaceInfo` shapes, mapped in Rust (`rust/core/src/store/domain.rs`):
 * only turning stored date strings into `Date`s happens here. There is no
 * JavaScript fallback.
 *
 * A turn's tool args and results are stored once per turn: inserts pack the
 * `tool_calls` and `timeline` columns and every turn read resolves them
 * (`rust/core/src/store/tool_output.rs`), so rows read as they were written.
 *
 * These shapes alias `native-bindings.ts`, generated from the `#[napi]` items
 * in `rust/napi/src/process_store.rs`.
 */

import { internalChannel } from './internal-channel';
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
import { storeOwner } from './store-owner';

export type NativeProcessRecord = Bindings.NativeProcessRecord;
export type NativeProcessHistoryPage = Bindings.NativeProcessHistoryPage;
export type NativeProcessFilter = Bindings.NativeProcessReadFilter;
export type NativeProcessSchemaInfo = Bindings.NativeProcessSchemaInfo;
export type NativePromptCompletion = Bindings.NativePromptCompletion;
export type NativePromptAutocompleteQuery = Bindings.NativePromptAutocompleteQuery;
export type NativeRelayProjection = Bindings.NativeRelayProjection;
export type NativeStorageCounts = Bindings.NativeStorageCounts;
export type NativeCompactionBatch = Bindings.NativeCompactionBatch;
export type NativeForkOptions = Bindings.NativeForkOptions;
export type NativeResetStart = Bindings.NativeResetStart;
export type NativeAutocompleteOptions = Bindings.NativeAutocompleteOptions;

/** One prompt history entry for autocomplete. */
export interface NativePromptAutocompleteItem {
    text: string;
    source: 'initial' | 'follow-up';
    workspaceId?: string;
    processId?: string;
    timestamp: string;
    /** The text starts with the trimmed prefix, ignoring case. */
    prefixMatch: boolean;
}

/** Prompt history around a typed prefix. */
export interface NativePromptAutocompleteContext {
    exactPrefixMatches: NativePromptAutocompleteItem[];
    recentWorkspacePrompts: NativePromptAutocompleteItem[];
    recentProcessTurns: NativePromptAutocompleteItem[];
    historyFingerprint: string;
}

/** A process, turn or workspace in forge's domain shape, `Date` fields revived. */
export type NativeDomainObject = Record<string, any>;

/** A history page: `process.conversationTurns` is `turns`. */
export interface NativeDomainHistoryPage {
    process: NativeDomainObject;
    turns: NativeDomainObject[];
    hasMore: boolean;
    totalTurns: number;
    historyRevision: number;
}

/** Fields of a process the store writes; everything else is left out of the JSON sent. */
const PROCESS_FIELDS = ['id', 'type', 'promptPreview', 'fullPrompt', 'status', 'startTime', 'endTime', 'error', 'result',
    'resultFilePath', 'rawStdoutFilePath', 'metadata', 'groupMetadata', 'codeReviewMetadata', 'discoveryMetadata',
    'codeReviewGroupMetadata', 'structuredResult', 'parentProcessId', 'sdkSessionId', 'activeProviderSession', 'backend',
    'workingDirectory', 'title', 'customTitle', 'lastMessagePreview', 'tokenLimit', 'currentTokens', 'systemTokens',
    'toolDefinitionsTokens', 'conversationTokens', 'cumulativeTokenUsage', 'stale', 'dataFilePath', 'pendingMessages',
    'pendingAskUser', 'pendingAskUserAnswer', 'decisions', 'lastEventAt', 'pinnedAt', 'archived'] as const;

/** Fields of a conversation turn the store writes. */
const TURN_FIELDS = ['turnIndex', 'role', 'content', 'timestamp', 'streaming', 'interrupted', 'interruptionReason',
    'toolCalls', 'timeline', 'images', 'historical', 'suggestions', 'tokenUsage', 'pasteExternalized', 'model', 'mode',
    'sdkEventId', 'displayOnly', 'compactionSummary', 'repoGroupContext', 'chatModeContext', 'provider', 'segmentId',
    'relayRequestId', 'turnSource', 'deletedAt', 'pinnedAt', 'archived'] as const;

function pick(value: object, fields: readonly string[]): Record<string, unknown> {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const field of fields) if (field in source) out[field] = source[field];
    return out;
}

/** A stored date, or the epoch when it is missing or does not parse. */
function safeDate(value: unknown): Date {
    if (!value) return new Date(0);
    const date = new Date(value as string);
    return isNaN(date.getTime()) ? new Date(0) : date;
}

function safeDateOptional(value: unknown): Date | undefined {
    if (!value) return undefined;
    const date = new Date(value as string);
    return isNaN(date.getTime()) ? undefined : date;
}

function reviveToolCall(call: NativeDomainObject): void {
    call.startTime = safeDate(call.startTime);
    if ('endTime' in call) call.endTime = safeDateOptional(call.endTime);
    if (call.permissionRequest) call.permissionRequest.timestamp = safeDate(call.permissionRequest.timestamp);
    if (call.permissionResult) call.permissionResult.timestamp = safeDate(call.permissionResult.timestamp);
}

function reviveTurn(turn: NativeDomainObject): NativeDomainObject {
    turn.timestamp = new Date(turn.timestamp);
    if (turn.toolCalls) for (const call of turn.toolCalls) reviveToolCall(call);
    for (const item of turn.timeline) {
        item.timestamp = safeDate(item.timestamp);
        if (item.toolCall) reviveToolCall(item.toolCall);
    }
    if ('deletedAt' in turn) turn.deletedAt = new Date(turn.deletedAt);
    if ('pinnedAt' in turn) turn.pinnedAt = new Date(turn.pinnedAt);
    return turn;
}

/** A process read as JSON, its dates (all present ones valid) as `Date` objects. */
export function reviveProcess(process: NativeDomainObject): NativeDomainObject {
    process.startTime = new Date(process.startTime);
    if ('endTime' in process) process.endTime = new Date(process.endTime);
    if ('lastEventAt' in process) process.lastEventAt = new Date(process.lastEventAt);
    if (process.conversationTurns) for (const turn of process.conversationTurns) reviveTurn(turn);
    return process;
}

function processFromJson(json: string | null): NativeDomainObject | undefined {
    return json === null ? undefined : reviveProcess(JSON.parse(json));
}

function turnsFromJson(json: string): NativeDomainObject[] {
    const turns = JSON.parse(json) as NativeDomainObject[];
    for (const turn of turns) reviveTurn(turn);
    return turns;
}

/** A turn as `insertDomainTurn` sends it: `JSON.stringify` of its stored fields. */
export function domainTurnJson(turn: object): string {
    return JSON.stringify(pick(turn, TURN_FIELDS));
}

/** A process update as `updateDomainProcess` sends it: the JSON text and its keys. */
export function domainProcessUpdate(updates: object): { json: string; keys: string[] } {
    const fields = pick(updates, PROCESS_FIELDS);
    return { json: JSON.stringify(fields), keys: Object.keys(fields) };
}

/** Turns read as JSON, their dates as `Date` objects. */
export function reviveDomainTurns(json: string): NativeDomainObject[] {
    return turnsFromJson(json);
}

async function nativeAsync<T>(operation: () => Promise<T>): Promise<T> {
    try {
        return await operation();
    } catch (error) {
        return withSqliteError(() => { throw error; });
    }
}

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
    processDatabaseInUse: typeof Bindings.processDatabaseInUse;
    processSchemaInfo: typeof Bindings.processSchemaInfo;
}

function isProcessStoreAddon(addon: unknown): addon is NativeProcessStoreAddon {
    const candidate = addon as NativeProcessStoreAddon | null;
    return (
        typeof candidate?.NativeProcessStoreHandle === 'function' &&
        // The last capability added; a binary without it predates the full store.
        typeof candidate.NativeProcessStoreHandle.prototype?.truncateConversationJson === 'function' &&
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
 * anything is written. When `coc-server` owns the database, this only joins it:
 * it checks the version and never migrates or checkpoints (call
 * {@link prepareProcessDatabase} first).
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

/** Whether `coc-server` owns the process database, so this process only joins it. */
export function processDatabaseIsJoined(): boolean {
    return storeOwner('sqlite') === 'server';
}

/** An upgrade of a large database takes minutes. */
const PREPARE_TIMEOUT_MS = 15 * 60_000;

/**
 * Before opening `<dataDir>/processes.db`: have `coc-server` open and upgrade
 * it, when it is the owner. Does nothing when Node is.
 */
export async function prepareProcessDatabase(dataDir: string): Promise<void> {
    if (processDatabaseIsJoined()) await internalChannel().call('sqlite', 'open', { dataDir }, PREPARE_TIMEOUT_MS);
}

/** Whether any process, this one included, has the process database at `dbPath` open. */
export function processDatabaseInUse(dbPath: string): boolean {
    return withSqliteError(() => loadNativeProcessStore().processDatabaseInUse(dbPath));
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

    /** Delete some of the matching processes, in one short write. Call it until it returns 0. */
    public clearProcesses(filter?: NativeProcessFilter): number {
        return withSqliteError(() => this.handle.clearProcesses(filter));
    }

    /** Delete a batch and return the removed process heads. */
    public clearProcessesWithHeads(filter?: NativeProcessFilter): NativeDomainObject[] {
        return withSqliteError(() => this.handle.clearProcessesWithHeads(filter).map(json => reviveProcess(JSON.parse(json))));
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

    // ── Domain objects (store::domain) ──────────────────────────────────

    /** The process and every turn, on a native worker. */
    public async getDomainProcess(id: string): Promise<NativeDomainObject | undefined> {
        return processFromJson(await nativeAsync(() => this.handle.getProcessJsonAsync(id)));
    }

    /** The process without turns; `info` leaves out the full prompt and results. */
    public getDomainProcessHead(id: string, info: boolean): NativeDomainObject | undefined {
        return processFromJson(withSqliteError(() => this.handle.getProcessHeadJson(id, info)));
    }

    public getDomainProcessBySdkSessionId(sdkSessionId: string): NativeDomainObject | undefined {
        return processFromJson(withSqliteError(() => this.handle.getProcessBySdkSessionIdJson(sdkSessionId)));
    }

    /** A page of history on a native worker; `undefined` for a missing process or another workspace's. */
    public async getDomainHistory(
        id: string,
        workspaceId: string | undefined,
        limit: number,
        beforeTurnIndex?: number,
        light?: boolean,
    ): Promise<NativeDomainHistoryPage | undefined> {
        const json = await nativeAsync(() => this.handle.getProcessHistoryJsonAsync(id, workspaceId, limit, beforeTurnIndex, light));
        if (json === null) return undefined;
        const page = JSON.parse(json) as NativeDomainHistoryPage;
        reviveProcess(page.process);
        for (const turn of page.turns) reviveTurn(turn);
        page.process.conversationTurns = page.turns;
        return page;
    }

    /** Every turn of a process, soft-deleted ones included. */
    public getDomainTurns(processId: string): NativeDomainObject[] {
        return turnsFromJson(withSqliteError(() => this.handle.getTurnsJson(processId)));
    }

    public getDomainPinnedTurns(processId: string): NativeDomainObject[] {
        return turnsFromJson(withSqliteError(() => this.handle.getPinnedTurnsJson(processId)));
    }

    /** Rewind: drop the turns at or after `fromTurnIndex` and restamp the process; `undefined` when missing. */
    public truncateConversation(processId: string, fromTurnIndex: number): { removed: NativeDomainObject[]; allTurns: NativeDomainObject[] } | undefined {
        const json = withSqliteError(() => this.handle.truncateConversationJson(processId, fromTurnIndex));
        if (json === null) return undefined;
        const result = JSON.parse(json) as { removed: NativeDomainObject[]; allTurns: NativeDomainObject[] };
        result.removed.forEach(reviveTurn);
        result.allTurns.forEach(reviveTurn);
        return result;
    }

    /** Buffer a message; the process's pending messages, `undefined` when it is missing. */
    public appendPendingMessage(processId: string, message: object): NativeDomainObject[] | undefined {
        const json = withSqliteError(() => this.handle.appendPendingMessageJson(processId, JSON.stringify(message)));
        return json === null ? undefined : JSON.parse(json);
    }

    /** Drop a buffered message by id; the process's pending messages, `undefined` when it is missing. */
    public removePendingMessage(processId: string, messageId: string): NativeDomainObject[] | undefined {
        const json = withSqliteError(() => this.handle.removePendingMessageJson(processId, messageId));
        return json === null ? undefined : JSON.parse(json);
    }

    /**
     * The chat list, reply previews included, read on a native worker.
     * `lastOutput` maps streaming chats to when they last produced output (ISO).
     */
    public async getProcessSummaries(filter: NativeProcessFilter, lastOutput: Record<string, string>): Promise<{ entries: NativeDomainObject[]; total: number }> {
        return JSON.parse(await nativeAsync(() => this.handle.getProcessSummariesJson(filter, lastOutput)));
    }

    /** Recently active chats as list entries, read on a native worker. */
    public async listRecentProcesses(filter: Bindings.NativeRecentProcessFilter): Promise<NativeDomainObject[]> {
        return JSON.parse(await nativeAsync(() => this.handle.listRecentProcessesJson(filter)));
    }

    /** A workspace's pinned chats as list entries. */
    public getPinnedProcesses(workspaceId: string): NativeDomainObject[] {
        return JSON.parse(withSqliteError(() => this.handle.getPinnedProcessesJson(workspaceId)));
    }

    /**
     * A workspace's chats as a JSON array of `[id, type, status, archived, pinnedAt, startTime, endTime,
     * lastEventAt, hasDreamStep, hasOpenMarks]`; every status when `statuses` is empty.
     */
    public processHeadsJson(workspaceId: string, statuses: string[]): string {
        return withSqliteError(() => this.handle.processHeadsJson(workspaceId, statuses));
    }

    /** The index after the process's last turn. */
    public nextTurnIndex(processId: string): number {
        return withSqliteError(() => this.handle.nextTurnIndex(processId));
    }

    /** A process's turns on a read connection. */
    public async getDomainConversationTurns(processId: string): Promise<NativeDomainObject[]> {
        return turnsFromJson(await nativeAsync(() => this.handle.getConversationTurnsJsonAsync(processId)));
    }

    /**
     * Processes on a read connection. `filter.excludeConversation` leaves out
     * turns, `fullPrompt` and `result`; `withoutToolCalls` each turn's `toolCalls`.
     */
    public async getDomainProcesses(filter: NativeProcessFilter, withoutToolCalls: boolean): Promise<NativeDomainObject[]> {
        const processes = JSON.parse(await nativeAsync(() => this.handle.getAllProcessesJsonAsync(filter, withoutToolCalls))) as NativeDomainObject[];
        for (const process of processes) reviveProcess(process);
        return processes;
    }

    /** Insert a process and its `conversationTurns` in one transaction. */
    public insertDomainProcess(process: object): void {
        const turns = (process as { conversationTurns?: object[] }).conversationTurns ?? [];
        const json = JSON.stringify(pick(process, PROCESS_FIELDS));
        const turnsJson = JSON.stringify(turns.map(turn => pick(turn, TURN_FIELDS)));
        withSqliteError(() => this.handle.insertProcessJson(json, turnsJson));
    }

    public insertDomainTurn(processId: string, turn: object): void {
        withSqliteError(() => this.handle.insertTurnJson(processId, JSON.stringify(pick(turn, TURN_FIELDS))));
    }

    /**
     * Apply a partial process update. Metadata fields merge into the stored
     * envelope; a bare `sdkSessionId` also moves the active binding. With
     * `madeFrom`, the metadata that new `metadata` was made from, only what
     * differs between the two is written. False when there was nothing to write.
     */
    public updateDomainProcess(id: string, updates: object, madeFrom?: object): boolean {
        const fields = pick(updates, PROCESS_FIELDS);
        return withSqliteError(() => this.handle.updateProcessJson(id, JSON.stringify(fields), Object.keys(fields), madeFrom && JSON.stringify(madeFrom)));
    }

    public getDomainWorkspaces(): NativeDomainObject[] {
        return JSON.parse(withSqliteError(() => this.handle.getWorkspacesJson()));
    }

    public registerDomainWorkspace(workspace: object): void {
        withSqliteError(() => this.handle.registerWorkspaceJson(JSON.stringify(workspace)));
    }

    /** Apply a workspace update; the workspace afterwards, `undefined` when missing. */
    public updateDomainWorkspace(id: string, updates: object): NativeDomainObject | undefined {
        const json = withSqliteError(() => this.handle.updateWorkspaceJson(id, JSON.stringify(updates), Object.keys(updates)));
        return json === null ? undefined : JSON.parse(json);
    }

    /** Create or update the live assistant turn on a native worker; `timeline` holds domain items. */
    public async upsertDomainStreamingTurn(processId: string, content: string, streaming: boolean, timeline: readonly object[], timestamp: string): Promise<void> {
        const json = JSON.stringify(timeline);
        await nativeAsync(() => this.handle.upsertStreamingTurnJson(processId, content, streaming, json, timestamp));
    }

    /** Copy a process (turns through `upToTurnIndex`) as a finished chat; the copy with its turns. */
    public forkProcess(sourceId: string, newId: string, upToTurnIndex: number | undefined, options: NativeForkOptions): NativeDomainObject {
        const json = withSqliteError(() => this.handle.forkProcessJson(sourceId, newId, upToTurnIndex, options, new Date().toISOString()));
        return reviveProcess(JSON.parse(json));
    }

    /** Clear the transcript, results and native-session binding; false for a missing process. */
    public resetConversation(id: string, start?: NativeResetStart): boolean {
        return withSqliteError(() => this.handle.resetConversation(id, start));
    }

    /** Rebuild previews that start with an injected block; how many were repaired. */
    public repairInjectedPromptPreviews(): number {
        return withSqliteError(() => this.handle.repairInjectedPromptPreviews());
    }

    /** The completion suffix for a typed prefix, or `undefined`. */
    public promptCompletion(prefix: string, minPrefixLen: number): NativePromptCompletion | undefined {
        return withSqliteError(() => this.handle.promptCompletion(prefix, minPrefixLen) ?? undefined);
    }

    public promptAutocompleteContext(prefix: string, options: NativeAutocompleteOptions): NativePromptAutocompleteContext {
        return JSON.parse(withSqliteError(() => this.handle.promptAutocompleteContextJson(prefix, options)));
    }
}
