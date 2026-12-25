/**
 * Synchronous SQLite API backed by coc-native's rusqlite core.
 *
 * The public classes provide the synchronous SQL call shape used across CoC while
 * the generated native handles use arrays for a small, explicit N-API surface.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

export type NativeSqliteValue = number | string | Buffer | null;
export type NativeSqliteRow = Record<string, NativeSqliteValue>;

/** Storage-only fields needed to attribute a turn's usage. */
export interface StoredTokenUsageTurn {
    processId: string;
    timestamp: string;
    tokenUsage: unknown;
    model?: string;
    provider?: string;
}
/**
 * Parameters intentionally accept unknown application row shapes, matching
 * existing store row objects' structural call surface. The native boundary remains the
 * authority that rejects values SQLite cannot bind.
 */
export type NativeSqliteParameters = unknown;
export type NativeDatabaseOptions = Bindings.NativeDatabaseOptions;

export interface NativeRunResult {
    changes: number;
    lastInsertRowid: number;
}

export interface NativePragmaOptions {
    simple?: boolean;
}

interface NormalizedParameters {
    values?: NativeSqliteValue[];
    names?: string[];
}

export function normalizeValue(value: unknown): NativeSqliteValue {
    if (value === undefined) return null;
    if (typeof value === 'boolean') return value ? 1 : 0;
    return value as NativeSqliteValue;
}

export interface NativeSqliteAddon {
    NativeDatabaseHandle: new (
        path: string,
        options?: NativeDatabaseOptions,
    ) => Bindings.NativeDatabaseHandle;
}

function isSqliteAddon(addon: unknown): addon is NativeSqliteAddon {
    return typeof (addon as NativeSqliteAddon | null)?.NativeDatabaseHandle === 'function';
}

export function loadNativeSqlite(): NativeSqliteAddon {
    const addon = loadNativeAddon();
    if (isSqliteAddon(addon)) return addon;
    const { binaryPath } = nativeAddonStatus();
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${binaryPath} loaded but does not export SQLite.\n` +
            'The binary predates the SQLite capability — rebuild it with ' +
            '`npm run build:native -w packages/coc-native`.',
    );
}

export function nativeSqliteStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded) return status;
    if (isSqliteAddon(loadNativeAddon())) return status;
    return {
        loaded: false,
        binaryPath: status.binaryPath,
        reason: `${status.binaryPath} does not export SQLite`,
    };
}

function isNamedParameters(value: NativeSqliteParameters): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value) && !Buffer.isBuffer(value);
}

function normalizeParameters(parameters: NativeSqliteParameters[]): NormalizedParameters {
    if (parameters.length === 0) return {};
    const first = parameters[0];
    if (parameters.length === 1 && Array.isArray(first)) {
        return { values: first.map(normalizeValue) };
    }
    if (parameters.length === 1 && isNamedParameters(first)) {
        const names = Object.keys(first);
        return { names, values: names.map(name => normalizeValue(first[name])) };
    }
    return { values: parameters.map(normalizeValue) };
}

export function withSqliteError<T>(operation: () => T): T {
    try {
        return operation();
    } catch (error) {
        if (error instanceof Error) {
            const match = error.message.match(/\[sqlite:(\d+)\]/);
            if (match) Object.defineProperty(error, 'code', { value: Number(match[1]), enumerable: true });
        }
        throw error;
    }
}

function restoreJsonSqliteValues(row: NativeSqliteRow): void {
    for (const [name, value] of Object.entries(row)) {
        if (value === null || typeof value !== 'object') continue;
        const tagged = value as { $sqliteBlob?: number[]; $sqliteNumber?: string };
        if (tagged.$sqliteBlob !== undefined) row[name] = Buffer.from(tagged.$sqliteBlob);
        else if (tagged.$sqliteNumber !== undefined) row[name] = Number(tagged.$sqliteNumber);
    }
}

import { observed } from './observe';

export class NativeStatement {
    public constructor(private readonly handle: Bindings.NativeStatementHandle) {}

    /** Diagnostic read; counters reset for each execution, including cached statements. */
    public allWithStats(...parameters: NativeSqliteParameters[]): Bindings.NativeSqliteReadStats {
        const { values, names } = normalizeParameters(parameters);
        return withSqliteError(() => this.handle.allWithStats(values, names));
    }

    public run(...parameters: NativeSqliteParameters[]): NativeRunResult {
        const { values, names } = normalizeParameters(parameters);
        return withSqliteError(() => {
            const result = this.handle.run(values, names);
            return { changes: result.changes, lastInsertRowid: result.lastInsertRowid };
        });
    }

    public get<T = any>(
        ...parameters: NativeSqliteParameters[]
    ): T | undefined {
        const { values, names } = normalizeParameters(parameters);
        return withSqliteError(() => (this.handle.get(values, names) as T | null) ?? undefined);
    }

    public all<T = any>(...parameters: NativeSqliteParameters[]): T[] {
        const { values, names } = normalizeParameters(parameters);
        return withSqliteError(() => this.handle.all(values, names) as T[]);
    }

    public iterate<T = any>(
        ...parameters: NativeSqliteParameters[]
    ): IterableIterator<T> {
        const { values, names } = normalizeParameters(parameters);
        const rows = withSqliteError(() => this.handle.iterate(values, names) as T[]);
        return rows[Symbol.iterator]();
    }
}

const databaseHandles = new WeakMap<NativeDatabase, Bindings.NativeDatabaseHandle>();

/** The native handle behind a {@link NativeDatabase}, for typed stores in this package. */
export function nativeDatabaseHandle(database: NativeDatabase): Bindings.NativeDatabaseHandle {
    const handle = databaseHandles.get(database);
    if (!handle) throw new TypeError('Expected a NativeDatabase');
    return handle;
}

export class NativeDatabase {
    private readonly handle: Bindings.NativeDatabaseHandle;

    public constructor(path: string, options?: NativeDatabaseOptions) {
        const handle = withSqliteError(() => new (loadNativeSqlite().NativeDatabaseHandle)(path, options));
        // Typed stores get the raw handle (native constructors need it); calls here are timed.
        databaseHandles.set(this, handle);
        this.handle = observed(handle, 'sql');
    }

    public exec(sql: string): this {
        withSqliteError(() => this.handle.exec(sql));
        return this;
    }

    public pragma<T = any>(sql: string, options?: NativePragmaOptions): T {
        return withSqliteError(() => {
            const rows = this.handle.pragma(sql) as NativeSqliteRow[];
            if (!options?.simple) return rows as T;
            const row = rows[0];
            return (row === undefined ? undefined : row[Object.keys(row)[0]]) as T;
        });
    }

    public prepare(sql: string): NativeStatement {
        return withSqliteError(() => new NativeStatement(observed(this.handle.prepare(sql), 'sql', sql.replace(/\s+/g, ' ').trim().slice(0, 80))));
    }

    public async searchConversations(
        query: string,
        filter?: Bindings.NativeConversationSearchFilter,
    ): Promise<Bindings.NativeConversationSearchPage> {
        try {
            return await this.handle.searchConversations(query, filter);
        } catch (error) {
            return withSqliteError(() => { throw error; });
        }
    }

    public async getConversationTurns(processId: string): Promise<NativeSqliteRow[]> {
        try {
            const json = await this.handle.getConversationTurnsJson(processId);
            const rows = JSON.parse(json) as NativeSqliteRow[];
            if (json.includes('"$sqliteBlob"') || json.includes('"$sqliteNumber"')) {
                for (const row of rows) restoreJsonSqliteValues(row);
            }
            return rows;
        } catch (error) {
            return withSqliteError(() => { throw error; });
        }
    }

    /** Reads usage metadata only; the native reader batches process ids for SQLite. */
    public async getTokenUsageTurns(processIds?: string[]): Promise<StoredTokenUsageTurn[]> {
        const turns: StoredTokenUsageTurn[] = [];
        for (const row of await this.handle.getTokenUsageTurns(processIds)) {
            const rawUsage = row.token_usage;
            if (typeof row.process_id !== 'string' || typeof row.timestamp !== 'string' || typeof rawUsage !== 'string') {
                throw new TypeError('Stored token usage turn has invalid required fields');
            }
            turns.push({
                processId: row.process_id,
                timestamp: row.timestamp,
                tokenUsage: JSON.parse(rawUsage) as unknown,
                ...(typeof row.model === 'string' ? { model: row.model } : {}),
                ...(typeof row.provider === 'string' ? { provider: row.provider } : {}),
            });
        }
        return turns;
    }

    public async getAllProcesses(
        filter?: Bindings.NativeProcessReadFilter,
    ): Promise<Bindings.NativeProcessWithTurns[]> {
        try {
            const json = await this.handle.getAllProcessesJson(filter);
            const rows = JSON.parse(json) as Bindings.NativeProcessWithTurns[];
            if (json.includes('"$sqliteBlob"') || json.includes('"$sqliteNumber"')) {
                for (const entry of rows) {
                    restoreJsonSqliteValues(entry.process);
                    for (const turn of entry.turns ?? []) restoreJsonSqliteValues(turn);
                }
            }
            return rows;
        } catch (error) {
            return withSqliteError(() => { throw error; });
        }
    }

    public async upsertStreamingTurn(
        processId: string,
        content: string,
        streaming: boolean,
        timeline: string,
        timestamp: string,
    ): Promise<void> {
        try {
            await this.handle.upsertStreamingTurn(processId, content, streaming, timeline, timestamp);
        } catch (error) {
            withSqliteError(() => { throw error; });
        }
    }

    public transaction<Arguments extends unknown[], Return>(
        callback: (...args: Arguments) => Return,
    ): (...args: Arguments) => Return {
        return (...args) =>
            withSqliteError(
                () =>
                    this.handle.transaction(() => {
                        const result = callback(...args);
                        if (
                            typeof result === 'object' &&
                            result !== null &&
                            'then' in result &&
                            typeof result.then === 'function'
                        ) {
                            throw new TypeError('NativeDatabase transaction callbacks must be synchronous');
                        }
                        return result;
                    }) as Return,
            );
    }

    public close(): void {
        withSqliteError(() => this.handle.close());
    }
}
