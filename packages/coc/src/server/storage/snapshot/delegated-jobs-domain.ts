import * as fs from 'node:fs';
import * as path from 'node:path';
import { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { DELEGATED_JOBS_FILE } from '../../delegation/delegated-job-store';
import { REMOTE_DELEGATION_REQUESTS_FILE } from '../../delegation/remote-delegation-request-store';
import { REMOTE_DELEGATION_ADMISSIONS_FILE } from '../../delegation/remote-delegation-admission-store';
import { SENTINEL_MIRROR_OUTBOX_FILE } from '../../messaging/sentinel-mirror-outbox';
import { TEAMS_CHANNEL_BINDINGS_FILE } from '../../messaging/teams-channel-binding';
import { EMPTY_COLLECT_RESULT, type StorageSnapshotDomain } from './types';
import { getErrorMessage, listRepoFiles } from './snapshot-fs';

/** Operational delivery receipts stay machine-local and are cleared with server data. */
export function createDelegatedJobsDomain(): StorageSnapshotDomain<string[]> {
    return createMachineLocalRepoFileDomain('delegated-jobs', DELEGATED_JOBS_FILE,
        REMOTE_DELEGATION_REQUESTS_FILE, REMOTE_DELEGATION_ADMISSIONS_FILE);
}

export function createTeamsChannelBindingsDomain(): StorageSnapshotDomain<string[]> {
    return {
        id: 'teams-channel-bindings',
        collect: () => EMPTY_COLLECT_RESULT,
        restoreReplace() {},
        restoreMerge() {},
        planWipe(ctx) {
            const file = path.join(ctx.dataDir, TEAMS_CHANNEL_BINDINGS_FILE);
            return { plan: fs.existsSync(file) ? [file] : [], counts: {}, errors: [] };
        },
        executeWipe(_ctx, files, result) {
            for (const file of files ?? []) {
                try {
                    fs.unlinkSync(file);
                } catch (error) {
                    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
                        result.errors.push(`Failed to delete Teams channel bindings: ${getErrorMessage(error)}`);
                    }
                }
            }
        },
    };
}

/** Sentinel to-do ledgers are keyed by local chat IDs, so they follow the same policy. */
export function createSentinelTodosDomain(): StorageSnapshotDomain<string[]> {
    return {
        id: 'sentinel-todos',
        collect: () => EMPTY_COLLECT_RESULT,
        restoreReplace() { /* Machine-local bookkeeping is not portable conversation data. */ },
        restoreMerge() { /* Import cannot attach items to another server's chats. */ },
        planWipe(ctx) {
            return { plan: listRepoFiles(ctx.dataDir, 'sentinel-jobs'), counts: {}, errors: [] };
        },
        executeWipe(ctx, snapshots, result) {
            try {
                withLedgerDb(ctx, SENTINEL_TODO_TABLES, db => db.transaction(() => {
                    // Additive feature tables may be absent in an existing database.
                    for (const table of OPTIONAL_SENTINEL_TODO_TABLES) {
                        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) {
                            db.prepare(`DELETE FROM ${table}`).run();
                        }
                    }
                    for (const table of SENTINEL_TODO_TABLES) db.prepare(`DELETE FROM ${table}`).run();
                })());
                for (const directory of snapshots ?? []) fs.rmSync(directory, { recursive: true, force: true });
            } catch (error) {
                result.errors.push(`Failed to clear Sentinel to-do ledger: ${getErrorMessage(error)}`);
            }
        },
    };
}

const OPTIONAL_SENTINEL_TODO_TABLES = [
    'sentinel_scheduled_job_runs', 'sentinel_scheduled_jobs',
    'sentinel_todo_category_sets',
    'sentinel_pr_outcome_controls',
    'sentinel_dependency_ralph_starts', 'sentinel_dependency_admissions', 'sentinel_dependency_polls', 'sentinel_dependency_wakes',
    'sentinel_todo_dependency_generations', 'sentinel_todo_evaluations', 'sentinel_todo_evidence', 'sentinel_todo_dependencies', 'sentinel_todo_references',
    'scrubber_findings', 'scrubber_runs', 'scrubber_dismissals', 'scrubber_config',
] as const;

const SENTINEL_TODO_TABLES = [
    'sentinel_todo_jobs', 'sentinel_todo_items', 'sentinel_todo_ledgers',
] as const;

const SENTINEL_MIRROR_TABLES = [
    'sentinel_mirror_receipts', 'sentinel_mirror_deliveries', 'sentinel_mirror_requests', 'sentinel_mirror_imports',
] as const;
const SENTINEL_MIRROR_ARCHIVES = ['requests', 'deliveries', 'receipts']
    .map(suffix => `sentinel_mirror_${suffix}_baileys_archive`);

/**
 * Mirror requests, deliveries and receipts stay machine-local: never exported or
 * imported (a restore cannot replay or re-own deliveries). Wipe clears the SQLite
 * ledger tables, Baileys archives, JSON ledgers and import markers. Keep the
 * native migration marker so later native rows cannot be archived on restart.
 */
export function createSentinelMirrorOutboxDomain(): StorageSnapshotDomain<string[]> {
    const files = createMachineLocalRepoFileDomain('sentinel-mirror-outbox', SENTINEL_MIRROR_OUTBOX_FILE);
    return {
        ...files,
        executeWipe(ctx, plan, result) {
            files.executeWipe(ctx, plan, result);
            try {
                withLedgerDb(ctx, SENTINEL_MIRROR_TABLES, db => db.transaction(() => {
                    for (const table of SENTINEL_MIRROR_TABLES) db.prepare(`DELETE FROM ${table}`).run();
                    // Archives are absent in installations predating native setup.
                    for (const table of SENTINEL_MIRROR_ARCHIVES) {
                        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) {
                            db.prepare(`DELETE FROM ${table}`).run();
                        }
                    }
                })());
            } catch (error) {
                result.errors.push(`Failed to clear Sentinel mirror ledger: ${getErrorMessage(error)}`);
            }
        },
    };
}

function withLedgerDb(ctx: { dataDir: string; store: unknown }, requiredTables: readonly string[],
    use: (db: NativeDatabase) => void): void {
    const useIfInitialized = (db: NativeDatabase) => {
        const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>()
            .map(row => row.name));
        const missing = requiredTables.filter(table => !tables.has(table));
        if (missing.length === requiredTables.length) return;
        if (missing.length) throw new Error(`Incomplete SQLite ledger schema: missing ${missing.join(', ')}`);
        use(db);
    };
    if (ctx.store instanceof SqliteProcessStore) return useIfInitialized(ctx.store.getDatabase());
    const file = path.join(ctx.dataDir, 'processes.db');
    if (!fs.existsSync(file)) return;
    const db = new NativeDatabase(file);
    try {
        useIfInitialized(db);
    } finally { db.close(); }
}

function createMachineLocalRepoFileDomain(id: string, ...filenames: string[]): StorageSnapshotDomain<string[]> {
    return {
        id,
        collect: () => EMPTY_COLLECT_RESULT,
        restoreReplace() { /* Importing could attach records to unrelated chats. */ },
        restoreMerge() { /* Not portable conversation data. */ },
        planWipe(ctx) {
            return { plan: filenames.flatMap(filename => listRepoFiles(ctx.dataDir, filename)), counts: {}, errors: [] };
        },
        executeWipe(_ctx, files, result) {
            for (const file of files ?? []) {
                try {
                    fs.unlinkSync(file);
                } catch (error) {
                    result.errors.push(`Failed to delete ${file}: ${getErrorMessage(error)}`);
                }
            }
        },
    };
}
