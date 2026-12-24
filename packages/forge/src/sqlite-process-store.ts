/**
 * Single-file process store over coc-native's process database. Row queries
 * and the mapping between rows and AIProcess / ConversationTurn /
 * WorkspaceInfo (metadata envelope, flags, tool calls, fork, reset, prompt
 * history) run in Rust (`NativeProcessStore`); this class keeps the change
 * events, flush handlers and WAL watch. Most methods are
 * synchronous at the SQLite level, wrapped in async to satisfy the
 * ProcessStore interface's Promise return types.
 *
 * Designed for the standalone CoC server.
 */

import * as fs from 'fs';
import { createProcessEventBus } from './process-event-bus';
import { NativeDatabase, NativeProcessStore, type NativeCompactionBatch, type NativeProcessFilter } from '@plusplusoneplusplus/coc-native';

import {
    ProcessStore,
    ProcessFilter,
    ProcessIndexEntry,
    WorkspaceInfo,
    ProcessChangeCallback,
    ProcessOutputEvent,
    StorageStats,
    SearchFilter,
    ConversationSearchResult,
    PromptAutocompleteContext,
    ProcessHistoryOptions,
    ConversationTurnsPage,
    ForkProcessOptions,
    ProcessHead,
    LiveStreamingTurn,
    ConversationResetStart,
    ProcessOwnerProjection,
    RelayRequestProjection,
} from './process-store';
import {
    AIProcess,
    AIProcessStatus,
    ConversationTurn,
    TimelineItem,
} from './ai/process-types';
import type { PendingMessage } from './ai/process-interfaces';
import { checkpointWal, initializeDatabase, type WalCheckpointResult } from './sqlite-schema';

/** How often the store checks that the WAL is being checkpointed. */
const WAL_WATCH_MS = 5 * 60 * 1000;
/** compactStoredToolOutput truncates the WAL after this many batches. */
const CHECKPOINT_EVERY_BATCHES = 20;
/** Pause between the writes of clearProcesses. */
const CLEAR_PAUSE_MS = 5;
import { getLogger } from '@plusplusoneplusplus/coc-core/logger';
import { computeMessagePreview, PAGE_TURNS, processDatabaseIsJoined } from '@plusplusoneplusplus/coc-native';

const logger = getLogger();

// ============================================================================
// Options
// ============================================================================

export interface SqliteProcessStoreOptions {
    /** Absolute path to the .db file (e.g. ~/.coc/coc.db) */
    dbPath: string;
}

/** Counts from {@link SqliteProcessStore.compactStoredToolOutput}. Bytes are UTF-16 code units of the rewritten columns. */
export interface ToolOutputCompactionResult {
    turnsScanned: number;
    turnsRewritten: number;
    resultsRewritten: number;
    bytesBefore: number;
    bytesAfter: number;
}

// ============================================================================
// Helpers
// ============================================================================

function isoToDate(iso: string | null): Date | undefined {
    if (!iso) return undefined;
    return new Date(iso);
}

/** A history page size (1–200, default {@link PAGE_TURNS}) and cursor, or a `RangeError`. */
function validateProcessHistoryOptions(options: ProcessHistoryOptions = {}): { limit: number; beforeTurnIndex?: number } {
    const limit = options.limit ?? PAGE_TURNS;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
        throw new RangeError('History limit must be an integer between 1 and 200');
    }
    if (options.beforeTurnIndex !== undefined && (!Number.isSafeInteger(options.beforeTurnIndex) || options.beforeTurnIndex < 0)) {
        throw new RangeError('History cursor must be a non-negative safe integer');
    }
    return { limit, beforeTurnIndex: options.beforeTurnIndex };
}

// ============================================================================
// SqliteProcessStore
// ============================================================================

/** The native filter for a {@link ProcessFilter}. */
function nativeProcessFilter(filter: ProcessFilter | undefined): NativeProcessFilter | undefined {
    if (!filter) return undefined;
    return {
        workspaceId: filter.workspaceId,
        parentProcessId: filter.parentProcessId,
        statuses: filter.status === undefined ? undefined :
            Array.isArray(filter.status) ? filter.status : [filter.status],
        processType: filter.type,
        since: filter.since?.toISOString(),
        until: filter.until?.toISOString(),
        archived: filter.archived,
    };
}

/**
 * Another process that writes some chats' turns (coc-native's `TurnWrites`:
 * `coc-server` with `COC_TURN_OWNER_<PROVIDER>=server` and
 * `COC_STORE_OWNER_SQLITE=server`). While it {@link owns} a chat, the store
 * writes nothing of that chat's turn: the reply's row, its final turn and its
 * events go there, and the bus is fed from there.
 */
export interface ProcessTurnWriter {
    attach(
        bus: { event(id: string, event: ProcessOutputEvent): void; complete(id: string, status: string, duration: string): void },
        log: (message: string) => void,
    ): void;
    owns(id: string): boolean;
    /** `true` when the chat is owned: the event went there (or was its own). */
    emit(id: string, event: ProcessOutputEvent): boolean;
    complete(id: string, status: string, duration: string): boolean;
    /** The reply so far: timeline items with `Date` times. */
    live(id: string): { content: string; timeline: object[] } | undefined;
    flush(id: string, streaming: boolean): Promise<void>;
    /**
     * Store the final turn with the process updates; updates made from the
     * chat's head (`additionalUpdates(current)`) are made from the head the
     * writer reads, in one step with the write.
     */
    finish(
        id: string,
        turn: ConversationTurn,
        updates: object | ((current: never) => object | undefined) | undefined,
    ): Promise<{ turnIndex: number; allTurns: unknown[] } | undefined>;
    /** How the approval gate settled a gated tool call; `true` when the chat is owned. */
    approval(id: string, record: { toolName: string; toolCallId?: string; outcome: string }): boolean;
    /** A call a tool script made, for an owned chat's reply. */
    nested(id: string, event: object): void;
    /** The executor let go of the chat. */
    turnEnded(id: string): void;
}

export class SqliteProcessStore implements ProcessStore {
    private readonly db: NativeDatabase;
    private readonly dbPath: string;
    private readonly bus = createProcessEventBus();
    private readonly flushHandlers = new Map<string, () => Promise<void>>();
    private readonly liveTurnReaders = new Map<string, () => LiveStreamingTurn | undefined>();
    private turnWriter: ProcessTurnWriter | undefined;

    /** Process row queries, in Rust over {@link db}. */
    private readonly native: NativeProcessStore;

    onProcessChange?: ProcessChangeCallback;

    /**
     * Fold a WAL left over from an earlier run back into the database and
     * truncate it. If something else holds the WAL open (another process with
     * a long read transaction), say so: auto-checkpoints can't make progress
     * past that reader either, so the WAL keeps growing until it closes.
     */
    private walWatch: ReturnType<typeof setInterval> | undefined;
    private walStuckSince: number | undefined;

    /**
     * Every few minutes, run a passive checkpoint (it never waits) and warn
     * once when the WAL is not being copied back, with how many frames are
     * stuck and the error if the checkpoint itself fails. SQLite's own
     * auto-checkpoint fails silently, so this is what shows a pinned WAL in
     * the server log before it grows to gigabytes.
     */
    watchWal(): WalCheckpointResult | undefined {
        let result: WalCheckpointResult;
        try {
            result = checkpointWal(this.db, 'PASSIVE');
        } catch (err) {
            if (this.walStuckSince === undefined) {
                this.walStuckSince = Date.now();
                getLogger().warn('sqlite-process-store', `WAL checkpoint failed on ${this.dbPath}: ${err instanceof Error ? err.message : String(err)}`);
            }
            return undefined;
        }
        const stuck = result.busy || result.checkpointed < result.log;
        if (stuck && this.walStuckSince === undefined) {
            this.walStuckSince = Date.now();
            getLogger().warn('sqlite-process-store', `WAL checkpoint is not keeping up on ${this.dbPath}: ${result.checkpointed}/${result.log} frames copied back; a connection holds an old read transaction`);
        } else if (!stuck && this.walStuckSince !== undefined) {
            getLogger().info('sqlite-process-store', `WAL checkpoint caught up on ${this.dbPath} after ${Math.round((Date.now() - this.walStuckSince) / 1000)} s`);
            this.walStuckSince = undefined;
        }
        return result;
    }

    private checkpointWalOnOpen(): void {
        const walPath = `${this.dbPath}-wal`;
        let before = 0;
        try { before = fs.statSync(walPath).size; } catch { return; }
        if (before === 0) return;
        const started = Date.now();
        try {
            const result = checkpointWal(this.db);
            const ms = Date.now() - started;
            if (result.busy || result.checkpointed < result.log) {
                getLogger().warn('sqlite-process-store', `WAL checkpoint at startup incomplete (${result.checkpointed}/${result.log} frames, ${before} bytes, ${ms} ms): another connection, likely another process, holds an old read transaction on ${this.dbPath}`);
            } else {
                getLogger().info('sqlite-process-store', `WAL checkpointed at startup: ${before} bytes copied back and truncated in ${ms} ms`);
            }
        } catch (err) {
            getLogger().warn('sqlite-process-store', `WAL checkpoint at startup failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    constructor(options: SqliteProcessStoreOptions) {
        this.dbPath = options.dbPath;
        this.db = new NativeDatabase(options.dbPath);
        initializeDatabase(this.db);
        // coc-server does the checkpoints of a database it owns.
        if (!processDatabaseIsJoined()) {
            this.checkpointWalOnOpen();
            this.walWatch = setInterval(() => this.watchWal(), WAL_WATCH_MS);
            this.walWatch.unref?.();
        }

        this.native = new NativeProcessStore(this.db);
        this.repairInjectedPromptPreviews();
    }

    /**
     * One-time repair for chats saved before previews dropped injected blocks.
     * Their `prompt_preview` is the 80-character start of the hidden style,
     * mode or skills block, so an untitled chat showed the block (or
     * "Untitled chat") instead of what the user typed. Rebuilds those previews
     * from `full_prompt`. A repaired row no longer starts with a block tag, so
     * later starts find nothing to do. Never fails the store open.
     */
    private repairInjectedPromptPreviews(): void {
        try {
            const repaired = this.native.repairInjectedPromptPreviews();
            if (repaired > 0) getLogger().info('sqlite-process-store', `Repaired ${repaired} prompt preview(s) that started with an injected block`);
        } catch (err) {
            getLogger().warn('sqlite-process-store', `Prompt preview repair failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    /**
     * Returns the underlying coc-native database handle.
     * Used by trusted callers (e.g. SqliteQueuePersistence) that need direct
     * access to the shared database connection.
     */
    getDatabase(): NativeDatabase {
        return this.db;
    }

    // ========================================================================
    // Process CRUD
    // ========================================================================

    async addProcess(process: AIProcess): Promise<void> {
        this.native.insertDomainProcess(process);
        this.onProcessChange?.({ type: 'process-added', process });
    }

    async getProcess(id: string, _workspaceId?: string): Promise<AIProcess | undefined> {
        // On a native worker: a long chat's every turn no longer holds the server's thread.
        return await this.native.getDomainProcess(id) as AIProcess | undefined;
    }

    async getProcessInfo(id: string, _workspaceId?: string): Promise<AIProcess | undefined> {
        return this.readProcessInfo(id);
    }

    async getNextTurnIndex(id: string): Promise<number> {
        return this.native.nextTurnIndex(id);
    }

    private readProcessInfo(id: string): AIProcess | undefined {
        return this.native.getDomainProcessHead(id, true) as AIProcess | undefined;
    }

    /**
     * Emit `process-updated` with the process header only. Listeners (the
     * WebSocket summary broadcast, retry/resume hooks, canvas owners) never
     * read `conversationTurns`; loading every turn here re-read a long chat's
     * whole history on every status/metadata write.
     */
    private emitProcessUpdated(id: string, turn?: ConversationTurn): void {
        if (!this.onProcessChange) return;
        const process = this.readProcessInfo(id);
        if (process) this.onProcessChange({ type: 'process-updated', process, ...(turn ? { turn } : {}) });
    }

    processHeadsJson(filter: { workspaceId: string; status?: AIProcessStatus[] }): string {
        return this.native.processHeadsJson(filter.workspaceId, filter.status ?? []);
    }

    async listProcessHeads(filter: { workspaceId: string; status?: AIProcessStatus[] }): Promise<ProcessHead[]> {
        const heads = this.processHeadsJson(filter);
        type HeadRow = [string, string, AIProcessStatus, number | null, string | null, string, string | null, string | null, number, number];
        return (JSON.parse(heads) as HeadRow[]).map(([id, type, status, archived, pinnedAt, startTime, endTime, lastEventAt, dream, marks]) => ({
            id,
            type,
            status,
            archived: !!archived,
            ...(pinnedAt ? { pinnedAt } : {}),
            startTime: new Date(startTime),
            ...(endTime ? { endTime: isoToDate(endTime) } : {}),
            ...(lastEventAt ? { lastEventAt: isoToDate(lastEventAt) } : {}),
            hasDreamStep: dream === 1,
            hasOpenMarks: marks === 1,
        }));
    }

    async getProcessHistory(id: string, workspaceId?: string, options?: ProcessHistoryOptions): Promise<{ process: AIProcess; page: ConversationTurnsPage } | undefined> {
        const { limit, beforeTurnIndex } = validateProcessHistoryOptions(options);
        // On a native worker (read connection): the page read never holds the server's thread.
        const history = await this.native.getDomainHistory(id, workspaceId, limit, beforeTurnIndex, options?.light);
        if (!history) return undefined;
        const turns = history.turns as ConversationTurn[];
        const oldestTurnIndex = turns[0]?.turnIndex ?? null;
        const page = { turns, oldestTurnIndex, hasMore: history.hasMore, totalTurns: history.totalTurns, historyRevision: history.historyRevision };
        return { process: history.process as AIProcess, page };
    }

    /**
     * Light-weight lookup for `pendingAskUser` counts across a set of running
     * processes. Avoids loading the full process row + all conversation turns
     * (`getProcess` does both) when callers only need to know whether a task
     * is awaiting user input.
     */
    getPendingAskUserCounts(processIds: readonly string[]): Map<string, number> {
        const result = new Map<string, number>();
        for (const { processId, count } of this.native.getPendingAskUserCounts(processIds)) {
            result.set(processId, count);
        }
        return result;
    }

    getProcessBySdkSessionId(sdkSessionId: string): AIProcess | undefined {
        return this.native.getDomainProcessBySdkSessionId(sdkSessionId) as AIProcess | undefined;
    }

    getSdkSessionIds(workspaceId: string): Set<string> {
        return new Set(this.native.getSdkSessionIds(workspaceId));
    }

    async forkProcess(
        sourceId: string,
        newId: string,
        upToTurnIndex?: number,
        options: ForkProcessOptions = {},
    ): Promise<AIProcess> {
        // SQLite orders every number before any text or blob, so a
        // non-numeric bound (some callers pass a session id) copied every turn.
        const forked = this.native.forkProcess(sourceId, newId, typeof upToTurnIndex === 'number' ? upToTurnIndex : undefined, {
            workspaceId: options.workspaceId,
            workingDirectory: options.workingDirectory,
            keepTitle: options.keepTitle,
        }) as AIProcess;
        this.onProcessChange?.({ type: 'process-added', process: forked });
        return forked;
    }

    async getAllProcesses(filter?: ProcessFilter): Promise<AIProcess[]> {
        const processes = await this.native.getDomainProcesses({
            workspaceId: filter?.workspaceId,
            parentProcessId: filter?.parentProcessId,
            statuses: filter?.status === undefined ? undefined :
                Array.isArray(filter.status) ? filter.status : [filter.status],
            processType: filter?.type,
            ids: filter?.ids,
            since: filter?.since?.toISOString(),
            until: filter?.until?.toISOString(),
            limit: filter?.limit,
            offset: filter?.offset,
            excludeConversation: filter?.exclude?.includes('conversation'),
            archived: filter?.archived,
        }, filter?.exclude?.includes('toolCalls') === true);
        return processes as AIProcess[];
    }

    async getProcessCount(filter?: ProcessFilter): Promise<number> {
        return this.native.countProcesses(nativeProcessFilter(filter));
    }

    async getProcessSummaries(filter?: ProcessFilter): Promise<{ entries: ProcessIndexEntry[]; total: number }> {
        const page = await this.native.getProcessSummaries({ ...nativeProcessFilter(filter), ids: filter?.ids, limit: filter?.limit, offset: filter?.offset }, this.lastOutputTimes());
        return page as { entries: ProcessIndexEntry[]; total: number };
    }

    async getProcessIds(filter?: ProcessFilter): Promise<string[]> {
        return this.native.getProcessIds(nativeProcessFilter(filter));
    }

    async updateProcess(id: string, updates: Partial<AIProcess>): Promise<void> {
        if ('conversationTurns' in updates) {
            throw new Error('Use appendConversationTurn/upsertStreamingTurn/updateTurnContent to modify conversationTurns');
        }

        // Metadata fields merge into the stored envelope in the same native call.
        if (!this.native.updateDomainProcess(id, updates)) return;

        this.emitProcessUpdated(id);
    }

    async removeProcess(id: string): Promise<void> {
        const process = await this.getProcess(id);
        if (!process) return;
        this.native.deleteProcess(id);
        this.onProcessChange?.({ type: 'process-removed', process });
    }

    async clearProcesses(filter?: ProcessFilter): Promise<number> {
        const nativeFilter = nativeProcessFilter(filter);
        let changes = 0;
        for (;;) {
            const cleared = this.native.clearProcesses(nativeFilter);
            if (cleared === 0) break;
            changes += cleared;
            // Lets other work, and a write of another process, in between.
            await new Promise(resolve => setTimeout(resolve, CLEAR_PAUSE_MS));
        }
        this.onProcessChange?.({ type: 'processes-cleared' });
        return changes;
    }

    // ========================================================================
    // Pin & Archive Operations
    // ========================================================================

    pinProcess(id: string, pinnedAt: string): void {
        this.native.setProcessPinned(id, pinnedAt);
    }

    unpinProcess(id: string): void {
        this.native.setProcessPinned(id, null);
    }

    /**
     * Rewrite `pinned_at` for already-pinned processes in one workspace, in one
     * transaction. Unpinned ids and ids from other workspaces are skipped.
     * Returns the ids that were actually updated.
     */
    setPinOrder(workspaceId: string, entries: Array<{ id: string; pinnedAt: string }>): string[] {
        return this.native.setPinOrder(workspaceId, entries);
    }

    archiveProcess(id: string): void {
        this.archiveProcesses([id]);
    }

    unarchiveProcess(id: string): void {
        this.native.setProcessesArchived([id], false);
    }

    archiveProcesses(ids: string[]): void {
        if (ids.length === 0) return;
        this.native.setProcessesArchived(ids, true);
        // Notify runtime owners synchronously so archival revokes work before returning.
        if (this.onProcessChange) {
            for (const id of new Set(ids)) {
                const process = this.readProcessInfo(id);
                if (process) this.onProcessChange({ type: 'process-updated', process });
            }
        }
    }

    unarchiveProcesses(ids: string[]): void {
        if (ids.length === 0) return;
        this.native.setProcessesArchived(ids, false);
    }

    getPinnedProcesses(workspaceId: string): ProcessIndexEntry[] {
        return this.native.getPinnedProcesses(workspaceId) as ProcessIndexEntry[];
    }

    // ========================================================================
    // Conversation Turn Actions (per-message delete, pin, archive)
    //
    // The delete methods below (`softDeleteTurn` / `restoreTurn` / `hardDeleteTurn`)
    // and the `deleted_at` column are retained for backward compatibility with
    // older records and clients. The UI no longer offers a per-message delete
    // action, but read paths still filter out turns that already have
    // `deleted_at` set.
    // ========================================================================

    /**
     * Soft-delete a conversation turn by setting `deleted_at`.
     * The turn is not physically removed — it can be restored via `restoreTurn()`.
     */
    softDeleteTurn(processId: string, turnIndex: number): void {
        if (this.native.setTurnDeleted(processId, turnIndex, new Date().toISOString()) > 0) {
            this.onProcessChange?.({ type: 'process-updated' });
        }
    }

    /**
     * Restore a soft-deleted conversation turn by clearing `deleted_at`.
     */
    restoreTurn(processId: string, turnIndex: number): void {
        if (this.native.setTurnDeleted(processId, turnIndex, null) > 0) {
            this.onProcessChange?.({ type: 'process-updated' });
        }
    }

    /**
     * Permanently remove a soft-deleted turn from the database.
     */
    hardDeleteTurn(processId: string, turnIndex: number): void {
        this.native.hardDeleteTurn(processId, turnIndex);
    }

    /**
     * Pin a conversation turn within a process.
     */
    pinTurn(processId: string, turnIndex: number, pinnedAt: string): void {
        if (this.native.setTurnPinned(processId, turnIndex, pinnedAt) > 0) {
            this.onProcessChange?.({ type: 'process-updated' });
        }
    }

    /**
     * Unpin a conversation turn.
     */
    unpinTurn(processId: string, turnIndex: number): void {
        if (this.native.setTurnPinned(processId, turnIndex, null) > 0) {
            this.onProcessChange?.({ type: 'process-updated' });
        }
    }

    /**
     * Archive a conversation turn (collapse/hide).
     */
    archiveTurn(processId: string, turnIndex: number): void {
        if (this.native.setTurnArchived(processId, turnIndex, true) > 0) {
            this.onProcessChange?.({ type: 'process-updated' });
        }
    }

    /**
     * Unarchive a conversation turn.
     */
    unarchiveTurn(processId: string, turnIndex: number): void {
        if (this.native.setTurnArchived(processId, turnIndex, false) > 0) {
            this.onProcessChange?.({ type: 'process-updated' });
        }
    }

    /**
     * Get all pinned turns for a process.
     */
    getPinnedTurns(processId: string): ConversationTurn[] {
        return this.native.getDomainPinnedTurns(processId) as ConversationTurn[];
    }

    // ========================================================================
    // Conversation Turn Operations
    // ========================================================================

    /**
     * Rewrite stored turns and run results so each tool call's args and
     * result are kept once (coc-native `store::tool_output`). Meant for an offline
     * maintenance run before VACUUM: it walks every row in batches, each in
     * its own write transaction, and skips live (streaming) turns. Safe to
     * run again; packed rows are skipped.
     */
    compactStoredToolOutput(options: {
        batchSize?: number;
        onProgress?: (progress: ToolOutputCompactionResult) => void;
    } = {}): ToolOutputCompactionResult {
        const batchSize = Math.max(1, options.batchSize ?? 500);
        const totals: ToolOutputCompactionResult = {
            turnsScanned: 0, turnsRewritten: 0, resultsRewritten: 0, bytesBefore: 0, bytesAfter: 0,
        };

        let batches = 0;
        const run = (batch: (after: number) => NativeCompactionBatch, rewritten: 'turnsRewritten' | 'resultsRewritten') => {
            let after = 0;
            for (;;) {
                const step = batch(after);
                if (step.scanned === 0) break;
                after = step.lastId;
                if (rewritten === 'turnsRewritten') totals.turnsScanned += step.scanned;
                totals[rewritten] += step.rewritten;
                totals.bytesBefore += step.bytesBefore;
                totals.bytesAfter += step.bytesAfter;
                options.onProgress?.({ ...totals });
                // Keep the WAL from growing to the size of everything rewritten.
                if (++batches % CHECKPOINT_EVERY_BATCHES === 0) checkpointWal(this.db);
            }
        };
        run(after => this.native.compactTurnToolOutput(after, batchSize), 'turnsRewritten');
        run(after => this.native.compactProcessResults(after, batchSize), 'resultsRewritten');
        checkpointWal(this.db);
        return totals;
    }

    /**
     * Rebuild the database file without its free pages (`VACUUM`), then
     * checkpoint and truncate the WAL. Offline maintenance only: it needs the
     * server stopped and free disk about the size of the database.
     */
    vacuum(): void {
        this.db.exec('VACUUM');
        checkpointWal(this.db);
    }

    /**
     * Write a compacted copy of the database to `target` (`VACUUM INTO`).
     * Needs free disk about the size of the live data, not of the file, and
     * leaves this database untouched. Offline maintenance only.
     */
    vacuumInto(target: string): void {
        checkpointWal(this.db);
        this.db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
    }

    /** Let `writer` write the turns of the chats it owns (see {@link ProcessTurnWriter}). */
    writeTurnsWith(writer: ProcessTurnWriter): void {
        this.turnWriter = writer;
        writer.attach({
            event: (id, event) => this.bus.emitProcessEvent(id, event),
            complete: (id, status, duration) => this.bus.emitProcessComplete(id, status as AIProcessStatus, duration),
        }, message => getLogger().warn('SqliteProcessStore', message));
    }

    async upsertStreamingTurn(
        processId: string,
        content: string,
        streaming: boolean,
        timeline?: TimelineItem[],
    ): Promise<void> {
        // The writer stores its own reply; only a settle is asked of it.
        if (this.turnWriter?.owns(processId)) {
            if (!streaming) await this.turnWriter.flush(processId, false);
            return;
        }
        await this.native.upsertDomainStreamingTurn(processId, content, streaming, timeline ?? [], new Date().toISOString());
        this.onProcessChange?.({ type: 'process-updated' });
    }

    async appendConversationTurn(
        processId: string,
        makeTurn: (turnIndex: number) => ConversationTurn,
        options?: {
            filterStreaming?: boolean;
            additionalUpdates?:
                | Partial<Omit<AIProcess, 'conversationTurns'>>
                | ((current: AIProcess) => Partial<Omit<AIProcess, 'conversationTurns'>>);
        }
    ): Promise<{ turn: ConversationTurn; allTurns: ConversationTurn[] } | undefined> {
        if (options?.filterStreaming && this.turnWriter?.owns(processId)) {
            const written = await this.appendWrittenTurn(processId, makeTurn, options);
            if (written !== false) return written;
        }
        let appendResult: { turn: ConversationTurn; allTurns: ConversationTurn[] } | undefined;

        // Keep JS callbacks on the writer's thread: they can synchronously re-enter
        // the database, and releasing the lock across an async handoff would let
        // another append claim the same index or commit a turn before a callback throws.
        const appendTxn = this.db.transaction(() => {
            // Check process exists
            const current = this.native.getDomainProcessHead(processId, false) as AIProcess | undefined;
            if (!current) return;

            const turnIndex = this.native.claimTurnIndex(processId, options?.filterStreaming === true);
            const turn = makeTurn(turnIndex);

            this.native.insertDomainTurn(processId, turn);

            // Update last_event_at to current time. Refresh the denormalized
            // last_message_preview snapshot only when the new turn is a USER
            // message — the sidebar shows this as the "latest user prompt"
            // fallback when no custom title is set.
            const previewText = turn.role === 'user'
                ? computeMessagePreview(turn.content)
                : undefined;
            this.native.touchProcess(processId, new Date().toISOString(), previewText);

            if (options?.additionalUpdates) {
                const extraUpdates = typeof options.additionalUpdates === 'function'
                    ? options.additionalUpdates(current)
                    : options.additionalUpdates;

                if (extraUpdates && Object.keys(extraUpdates).length > 0) {
                    this.native.updateDomainProcess(processId, extraUpdates);
                }
            }

            // Read all turns for return value
            const allTurns = this.native.getDomainTurns(processId) as ConversationTurn[];

            appendResult = { turn, allTurns };
        });

        appendTxn();

        if (appendResult) {
            this.emitProcessUpdated(processId, appendResult.turn);
        }

        return appendResult;
    }

    /**
     * {@link appendConversationTurn} of an owned chat's final reply, stored by
     * the turn writer; `false` for a turn that is not a reply (Node's own).
     */
    private async appendWrittenTurn(
        processId: string,
        makeTurn: (turnIndex: number) => ConversationTurn,
        options: NonNullable<Parameters<SqliteProcessStore['appendConversationTurn']>[2]>,
    ): Promise<{ turn: ConversationTurn; allTurns: ConversationTurn[] } | undefined | false> {
        // The writer claims the index; the turn only carries it.
        const turn = makeTurn(-1);
        if (turn.role !== 'assistant') return false;
        // The writer reads the head the updates are made from, in one step with the write.
        const stored = await this.turnWriter!.finish(processId, turn, options.additionalUpdates as object | ((current: never) => object) | undefined);
        if (!stored) return undefined;
        turn.turnIndex = stored.turnIndex;
        this.emitProcessUpdated(processId, turn);
        return { turn, allTurns: stored.allTurns as ConversationTurn[] };
    }

    async appendPendingMessage(processId: string, message: PendingMessage): Promise<PendingMessage[] | undefined> {
        return this.pendingMessagesChanged(processId, this.native.appendPendingMessage(processId, message));
    }

    async removePendingMessage(processId: string, messageId: string): Promise<PendingMessage[] | undefined> {
        return this.pendingMessagesChanged(processId, this.native.removePendingMessage(processId, messageId));
    }

    private pendingMessagesChanged(processId: string, messages: object[] | undefined): PendingMessage[] | undefined {
        if (messages) this.emitProcessUpdated(processId);
        return messages as PendingMessage[] | undefined;
    }

    async updateTurnContent(
        processId: string,
        turnIndex: number,
        content: string,
    ): Promise<void> {
        // Explicit edits invalidate even a live placeholder; native streaming writes do not.
        if (this.native.updateTurnContent(processId, turnIndex, content) === 0) {
            getLogger().warn('SqliteProcessStore', `Turn not found: processId=${processId}, turnIndex=${turnIndex}`);
        }
        this.onProcessChange?.({ type: 'process-updated' });
    }

    async updateTurnSdkEventId(
        processId: string,
        turnIndex: number,
        sdkEventId: string,
    ): Promise<void> {
        if (this.native.updateUserTurnField(processId, turnIndex, 'sdk_event_id', sdkEventId) === 0) {
            getLogger().warn('SqliteProcessStore', `User turn not found for sdkEventId update: processId=${processId}, turnIndex=${turnIndex}`);
        }
        this.onProcessChange?.({ type: 'process-updated' });
    }

    async updateTurnRepoGroupContext(
        processId: string,
        turnIndex: number,
        repoGroupContext: string,
    ): Promise<void> {
        if (this.native.updateUserTurnField(processId, turnIndex, 'repo_group_context', repoGroupContext) === 0) {
            getLogger().warn('SqliteProcessStore', `User turn not found for repoGroupContext update: processId=${processId}, turnIndex=${turnIndex}`);
        }
        this.onProcessChange?.({ type: 'process-updated' });
    }

    async updateTurnChatModeContext(
        processId: string,
        turnIndex: number,
        chatModeContext: string,
    ): Promise<void> {
        if (this.native.updateUserTurnField(processId, turnIndex, 'chat_mode_context', chatModeContext) === 0) {
            getLogger().warn('SqliteProcessStore', `User turn not found for chatModeContext update: processId=${processId}, turnIndex=${turnIndex}`);
        }
        this.onProcessChange?.({ type: 'process-updated' });
    }

    async truncateConversationTurns(
        processId: string,
        fromTurnIndex: number,
    ): Promise<{ removed: ConversationTurn[]; allTurns: ConversationTurn[] } | undefined> {
        const result = this.native.truncateConversation(processId, fromTurnIndex);
        if (result) this.emitProcessUpdated(processId);
        return result as { removed: ConversationTurn[]; allTurns: ConversationTurn[] } | undefined;
    }

    /** Clear the canonical transcript and native-session binding in one transaction. */
    async resetConversation(processId: string, start?: ConversationResetStart): Promise<boolean> {
        const reset = this.native.resetConversation(processId, start);
        if (reset) this.emitProcessUpdated(processId);
        return reset;
    }

    // ========================================================================
    // Workspace CRUD
    // ========================================================================

    async registerWorkspace(workspace: WorkspaceInfo): Promise<void> {
        this.native.registerDomainWorkspace(workspace);
    }

    async getWorkspaces(): Promise<WorkspaceInfo[]> {
        return this.native.getDomainWorkspaces() as WorkspaceInfo[];
    }

    async removeWorkspace(id: string): Promise<boolean> {
        return this.native.removeWorkspace(id) > 0;
    }

    async updateWorkspace(id: string, updates: Partial<Omit<WorkspaceInfo, 'id'>>): Promise<WorkspaceInfo | undefined> {
        // No assignments just returns the existing workspace.
        return this.native.updateDomainWorkspace(id, updates) as WorkspaceInfo | undefined;
    }

    /**
     * Re-key every reference to a physical workspace from `oldId` to `newId`
     * inside this database, in a single transaction. Covers the workspace
     * record, process history (and the seen/unseen state carried on those
     * rows), process metadata, workspace-scoped bindings, task-group records,
     * cron/container routing references, and queued/scheduled work keyed by
     * repo id. Returns false without changing anything when `oldId` is unknown
     * or a workspace `newId` already exists, so the startup migration can treat
     * a false result as a conflict and never merge two workspaces.
     */
    async renameWorkspaceId(oldId: string, newId: string): Promise<boolean> {
        return this.native.renameWorkspaceId(oldId, newId);
    }

    // ========================================================================
    // Admin: bulk clear & stats
    // ========================================================================

    async clearAllWorkspaces(): Promise<number> {
        return this.native.clearWorkspaces();
    }

    async getStorageStats(): Promise<StorageStats> {
        const counts = this.native.storageCounts();

        let storageSize = 0;
        try {
            storageSize = fs.statSync(this.dbPath).size;
        } catch {
            // File may not exist yet
        }

        return {
            totalProcesses: counts.processes,
            totalWorkspaces: counts.workspaces,
            storageSize,
        };
    }

    // ========================================================================
    // EventEmitter Bus
    // ========================================================================

    onProcessOutput(id: string, callback: (event: ProcessOutputEvent) => void): () => void {
        return this.bus.onProcessOutput(id, callback);
    }

    emitProcessOutput(id: string, content: string): void {
        if (this.turnWriter?.emit(id, { type: 'chunk', content })) return;
        this.bus.emitProcessOutput(id, content);
    }

    emitProcessComplete(id: string, status: AIProcessStatus, duration: string): void {
        if (this.turnWriter?.complete(id, status, duration)) return;
        this.bus.emitProcessComplete(id, status, duration);
    }

    emitProcessEvent(id: string, event: ProcessOutputEvent): void {
        if (this.turnWriter?.emit(id, event)) return;
        this.bus.emitProcessEvent(id, event);
    }

    getLastOutputAt(id: string): number | undefined {
        return this.bus.getLastOutputAt(id);
    }

    // ========================================================================
    // Flush Handlers
    // ========================================================================

    registerFlushHandler(id: string, handler: () => Promise<void>, live?: () => LiveStreamingTurn | undefined): void {
        this.flushHandlers.set(id, handler);
        if (live) { this.liveTurnReaders.set(id, live); } else { this.liveTurnReaders.delete(id); }
    }

    unregisterFlushHandler(id: string): void {
        this.flushHandlers.delete(id);
        this.liveTurnReaders.delete(id);
        this.turnWriter?.turnEnded(id);
    }

    lastOutputTimes(): Record<string, string> {
        return this.bus.lastOutputTimes();
    }

    noteToolApproval(id: string, record: { toolName: string; toolCallId?: string; outcome: string }): void {
        this.turnWriter?.approval(id, record);
    }

    noteNestedToolEvent(id: string, event: object): void {
        this.turnWriter?.nested(id, event);
    }

    getLiveStreamingTurn(id: string): LiveStreamingTurn | undefined {
        if (this.turnWriter?.owns(id)) return this.turnWriter.live(id) as LiveStreamingTurn | undefined;
        return this.liveTurnReaders.get(id)?.();
    }

    async requestFlush(id: string): Promise<void> {
        if (this.turnWriter?.owns(id)) return this.turnWriter.flush(id, true);
        const handler = this.flushHandlers.get(id);
        if (handler) { await handler(); }
    }

    // ========================================================================
    // Seen state (read/unread tracking)
    // ========================================================================

    /**
     * Get the seen map for a workspace: processId → seenAt timestamp.
     */
    getSeenMap(workspaceId: string): Record<string, string> {
        return this.native.getSeenMap(workspaceId);
    }

    /**
     * Mark a single process as seen.
     */
    markSeen(processId: string, seenAt: string): void {
        this.native.markSeen([{ processId, seenAt }]);
    }

    /**
     * Batch-mark multiple processes as seen within a single transaction.
     */
    markManySeen(entries: Array<{ processId: string; seenAt: string }>): void {
        this.native.markSeen(entries);
    }

    /**
     * Mark a process as unseen (set seen_at to NULL).
     */
    markUnseen(processId: string): void {
        this.native.markSeen([{ processId, seenAt: null }]);
    }

    /**
     * Count unseen completed/failed processes for a workspace.
     * A process is "unseen" when seen_at IS NULL or seen_at != end_time.
     */
    getUnseenCount(workspaceId: string): number {
        return this.native.getUnseenCount(workspaceId);
    }

    // ========================================================================
    // Full-text search
    // ========================================================================

    async searchConversations(
        query: string,
        filter?: SearchFilter
    ): Promise<{ results: ConversationSearchResult[]; total: number }> {
        const empty = { results: [] as ConversationSearchResult[], total: 0 };
        try {
            const page = await this.db.searchConversations(query, {
                workspaceId: filter?.workspaceId,
                statuses: filter?.status ? (Array.isArray(filter.status) ? filter.status : [filter.status]) : undefined,
                processType: filter?.type,
                since: filter?.since?.toISOString(),
                until: filter?.until?.toISOString(),
                limit: filter?.limit,
                offset: filter?.offset,
                includeArchived: filter?.includeArchived,
                earlierIn: filter?.earlierIn,
            });
            if (page.total === 0) return empty;
            return {
                results: page.results.map(row => ({
                    processId: row.processId,
                    turnIndex: row.turnIndex,
                    role: row.role,
                    snippet: row.snippet,
                    rank: row.rank,
                    processTitle: row.processTitle ?? undefined,
                    promptPreview: row.promptPreview ?? '',
                    processStatus: row.processStatus,
                    processType: row.processType,
                    workspaceId: row.workspaceId,
                    startTime: row.startTime,
                    timestamp: row.timestamp,
                })),
                total: page.total,
            };
        } catch (err) {
            if (err instanceof Error && /^\[sqlite:1\] fts5: syntax error near "/.test(err.message)) {
                logger.warn('searchConversations', `FTS5 query failed: ${err.message}`);
                return empty;
            }
            throw err;
        }
    }

    // ========================================================================
    // Prompt Autocomplete
    // ========================================================================

    /**
     * Find the single best inline-completion suffix for the given user prefix.
     *
     * Searches both initial prompts (`processes.full_prompt`) and user
     * follow-up turns (`conversation_turns.content WHERE role='user'`),
     * scoped globally (no workspace filter). Returns only the *suffix* the
     * client should append after the typed text, or `null` when nothing useful
     * matches.
     *
     * Ranking: most-frequent matching historical text wins, then most recent,
     * then shortest completion.
     */
    getBestPromptCompletion(
        rawPrefix: string,
        opts?: { minPrefixLen?: number },
    ): { completion: string; source: 'initial' | 'follow-up' } | null {
        try {
            const found = this.native.promptCompletion(rawPrefix ?? '', opts?.minPrefixLen ?? 3);
            return found ? { completion: found.text, source: found.source as 'initial' | 'follow-up' } : null;
        } catch (err) {
            logger.warn(
                'getBestPromptCompletion',
                `Query failed for prefix "${(rawPrefix ?? '').replace(/^\s+/, '').slice(0, 32)}…": ${String(err)}`,
            );
            return null;
        }
    }

    getPromptAutocompleteContext(
        rawPrefix: string,
        opts?: {
            workspaceId?: string;
            processId?: string;
            limit?: number;
            includeGlobalHistory?: boolean;
        },
    ): PromptAutocompleteContext {
        const context = this.native.promptAutocompleteContext(rawPrefix ?? '', {
            workspaceId: opts?.workspaceId,
            processId: opts?.processId,
            limit: opts?.limit,
            includeGlobalHistory: opts?.includeGlobalHistory,
        });
        return context as PromptAutocompleteContext;
    }

    /**
     * Recent unique user prompts in a workspace, ordered most-recent first.
     * Powers up/down arrow history navigation in chat inputs.
     *
     * Sources combined:
     *   - Initial process prompts from `processes.full_prompt`
     *   - User-role follow-up turns from `conversation_turns.content`
     *
     * Filters:
     *   - Excludes archived processes and archived/deleted turns.
     *   - Excludes empty/whitespace-only content.
     * Deduplicated by exact text (case-sensitive). The first (most recent)
     * occurrence wins; later duplicates are dropped.
     *
     * Caps `limit` to `[1, 200]`; default 50.
     */
    getRecentUserPrompts(workspaceId: string, opts?: { limit?: number }): string[] {
        if (!workspaceId) return [];
        const requested = opts?.limit ?? 50;
        const limit = Math.max(1, Math.min(200, Math.floor(requested)));

        return this.native.recentUserPrompts(workspaceId, limit);
    }

    // ========================================================================
    // Conversation Turns (lightweight accessor)
    // ========================================================================

    async getConversationTurns(processId: string): Promise<ConversationTurn[]> {
        return await this.native.getDomainConversationTurns(processId) as ConversationTurn[];
    }

    // ========================================================================
    // Relay projections (bounded, transcript-free reads)
    // ========================================================================

    async getProcessOwnerProjection(id: string, _workspaceId?: string): Promise<ProcessOwnerProjection | undefined> {
        const row = this.native.getProcessOwnerRow(id) as
            { id: string; status: string; error: string | null; owner: unknown; mode: unknown } | undefined;
        if (!row) return undefined;
        return {
            id: row.id,
            status: row.status as AIProcessStatus,
            ...(typeof row.owner === 'string' ? { workspaceId: row.owner } : {}),
            ...(typeof row.mode === 'string' ? { mode: row.mode } : {}),
            ...(row.error !== null ? { error: row.error } : {}),
        };
    }

    async hasRelayRequestAdmission(processId: string, relayRequestId: string, _workspaceId?: string): Promise<boolean> {
        return this.native.hasRelayRequestAdmission(processId, relayRequestId);
    }

    async hasRelayReceiptTurn(processId: string, relayRequestId: string, _workspaceId?: string): Promise<boolean> {
        return this.native.hasRelayReceiptTurn(processId, relayRequestId);
    }

    async getRelayRequestProjection(processId: string, relayRequestId: string, _workspaceId?: string): Promise<RelayRequestProjection> {
        // One read transaction keeps the boundary and answer decisions on a coherent snapshot.
        const projection = this.native.getRelayRequestProjection(processId, relayRequestId);
        if (!projection.found) return { found: false, pending: projection.pending, closed: false };
        const failure = projection.failure;
        return {
            found: true,
            pending: projection.pending,
            closed: projection.closed,
            ...(projection.answer != null ? { answer: projection.answer } : {}),
            ...(failure ? {
                failure: {
                    interrupted: failure.interrupted,
                    ...(failure.interruptionReason != null ? { interruptionReason: failure.interruptionReason } : {}),
                    content: failure.content,
                },
            } : {}),
        };
    }

    // ========================================================================
    // Recent Processes
    // ========================================================================

    async listRecentProcesses(options: {
        workspaceId?: string;
        since?: Date;
        until?: Date;
        limit?: number;
        offset?: number;
        excludeProcessId?: string;
        includeArchived?: boolean;
    }): Promise<ProcessIndexEntry[]> {
        return await this.native.listRecentProcesses({
            workspaceId: options.workspaceId || undefined,
            excludeProcessId: options.excludeProcessId || undefined,
            since: options.since?.toISOString(),
            until: options.until?.toISOString(),
            limit: options.limit,
            offset: options.offset,
            includeArchived: options.includeArchived,
        }) as ProcessIndexEntry[];
    }

    // ========================================================================
    // Disposal
    // ========================================================================

    close(): void {
        if (this.walWatch) clearInterval(this.walWatch);
        this.walWatch = undefined;
        this.db.close();
    }
}
