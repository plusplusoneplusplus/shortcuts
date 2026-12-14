import { initializeProcessDatabase, NativeDatabase, NativeSchemaTooOldError } from '@plusplusoneplusplus/coc-native';
export type DatabaseType = NativeDatabase;

/** Mirrors `processSchemaInfo().version` from coc-native; a test keeps them equal. */
export const SCHEMA_VERSION = 44;

/**
 * Oldest schema this build can upgrade: databases written by CoC releases from
 * 1 October 2026 (v3.5.x) onward. Mirrors
 * `processSchemaInfo().minSupportedVersion`; the floor itself is enforced in
 * Rust.
 */
export const MIN_SUPPORTED_SCHEMA_VERSION = 39;

/** Thrown when a database is older than {@link MIN_SUPPORTED_SCHEMA_VERSION}. */
export class UnsupportedSchemaVersionError extends Error {
    constructor(readonly version: number) {
        super(
            `This CoC database uses schema v${version}, written by a CoC release older than October 2026. ` +
            `Start CoC v3.5.59 once to upgrade it, then start this version again.`,
        );
        this.name = 'UnsupportedSchemaVersionError';
    }
}

/**
 * Read the current schema version from the database.
 */
export function getSchemaVersion(db: NativeDatabase): number {
    return db.pragma<number>('user_version', { simple: true });
}

/** Result of `PRAGMA wal_checkpoint`: frames in the WAL and how many were copied back. */
export interface WalCheckpointResult {
    /** True when another connection blocked the checkpoint (a reader or writer). */
    busy: boolean;
    /** Frames in the WAL (0 after a completed TRUNCATE), or -1 when not in WAL mode. */
    log: number;
    /** Frames copied into the database file, or -1 when not in WAL mode. */
    checkpointed: number;
}

/**
 * Copy the WAL back into the database file and, in TRUNCATE mode (the
 * default), truncate it to zero bytes. PASSIVE only copies what it can.
 * Auto-checkpoints never shrink the file, and a WAL left large by a past run
 * makes every read slower, so the process store runs this once when it opens.
 * Without a busy timeout it never waits: when another connection (usually
 * another process) holds an old read transaction, it returns `busy` and copies
 * what it can. Copying a large WAL takes as long as writing those pages.
 */
export function checkpointWal(db: NativeDatabase, mode: 'PASSIVE' | 'TRUNCATE' = 'TRUNCATE'): WalCheckpointResult {
    const rows = db.pragma<Array<Record<string, unknown>>>(`wal_checkpoint(${mode})`);
    const row = rows[0] ?? {};
    return {
        busy: Number(row.busy ?? 0) !== 0,
        log: Number(row.log ?? -1),
        checkpointed: Number(row.checkpointed ?? -1),
    };
}

/**
 * Run all PRAGMAs, CREATE TABLE, CREATE INDEX and CREATE TRIGGER statements
 * and the migrations above {@link MIN_SUPPORTED_SCHEMA_VERSION}, then stamp
 * {@link SCHEMA_VERSION}. Idempotent — safe to call on an already-initialised
 * database. The schema lives in Rust (`coc-native` `store::schema`); older
 * databases are refused with {@link UnsupportedSchemaVersionError} before
 * anything is written.
 */
export function initializeDatabase(db: NativeDatabase): void {
    try {
        initializeProcessDatabase(db);
    } catch (error) {
        if (error instanceof NativeSchemaTooOldError) throw new UnsupportedSchemaVersionError(error.version);
        throw error;
    }
}
