/**
 * Implements the `coc admin compact-db` CLI command.
 * Rewrites stored chat turns and run results so tool args and output are kept
 * once, then optionally writes a compacted copy (VACUUM INTO) and swaps it
 * in, keeping the previous file as `processes.db.pre-vacuum.bak`. Run it with
 * the CoC server stopped.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EXIT_CODES } from '../cli';
import { printError, printInfo, printSuccess, printWarning } from '../logger';
import { loadConfigFile, createProcessStore } from '../config';
import { processDatabaseInUse } from '@plusplusoneplusplus/coc-native';
import type { ToolOutputCompactionResult } from '@plusplusoneplusplus/forge';

export interface CompactDbCommandOptions {
    /** Data directory (default: ~/.coc). */
    dataDir?: string;
    /** Also VACUUM the database after compacting. */
    vacuum?: boolean;
    /** Rows per write transaction. */
    batchSize?: number;
}

function resolveDataDir(input: string): string {
    if (input.startsWith('~')) return path.join(os.homedir(), input.slice(1));
    return path.resolve(input);
}

function mb(bytes: number): string {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fileSize(file: string): number {
    try { return fs.statSync(file).size; } catch { return 0; }
}

function describe(result: ToolOutputCompactionResult): string {
    return `${result.turnsRewritten}/${result.turnsScanned} turns, ${result.resultsRewritten} run results, `
        + `${mb(result.bytesBefore)} -> ${mb(result.bytesAfter)} of JSON`;
}

export async function executeCompactDb(options: CompactDbCommandOptions): Promise<number> {
    const dataDir = resolveDataDir(options.dataDir ?? '~/.coc');
    const dbPath = path.join(dataDir, 'processes.db');
    if (!fs.existsSync(dbPath)) {
        printError(`No process database at ${dbPath}`);
        return EXIT_CODES.CONFIG_ERROR;
    }
    printWarning('Stop the CoC server before running this command.');
    const sizeBefore = fileSize(dbPath);
    printInfo(`Database: ${dbPath} (${mb(sizeBefore)})`);

    // The copy replaces the file, so a server would go on writing the old one.
    if (options.vacuum && processDatabaseInUse(dbPath)) {
        printError('The database is open in another process. Stop the CoC server, then run this again.');
        return EXIT_CODES.EXECUTION_ERROR;
    }

    const vacuumPath = `${dbPath}.vacuum-tmp`;
    const backupPath = `${dbPath}.pre-vacuum.bak`;
    const store = createProcessStore(dataDir, loadConfigFile()?.store?.backend);
    let closed = false;
    try {
        const started = Date.now();
        let lastReport = 0;
        const result = store.compactStoredToolOutput({
            batchSize: options.batchSize,
            onProgress: (progress) => {
                if (Date.now() - lastReport < 5000) return;
                lastReport = Date.now();
                printInfo(`  ... ${describe(progress)}`);
            },
        });
        printSuccess(`Compacted tool output in ${((Date.now() - started) / 1000).toFixed(1)} s: ${describe(result)}`);

        if (options.vacuum) {
            for (const stale of [vacuumPath, backupPath]) {
                if (fs.existsSync(stale)) throw new Error(`${stale} already exists; move it away first`);
            }
            printInfo(`Writing a compacted copy to ${vacuumPath} (needs free disk about the size of the live data)...`);
            const vacuumStarted = Date.now();
            store.vacuumInto(vacuumPath);
            store.close();
            closed = true;
            // The store checkpointed and truncated the WAL before the copy and
            // closed cleanly, so the main file holds everything.
            for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) {
                if (fs.existsSync(sidecar)) fs.rmSync(sidecar);
            }
            fs.renameSync(dbPath, backupPath);
            fs.renameSync(vacuumPath, dbPath);
            printSuccess(`VACUUM done in ${((Date.now() - vacuumStarted) / 1000).toFixed(1)} s. Previous file kept as ${backupPath}; delete it once CoC runs fine.`);
        }
        return EXIT_CODES.SUCCESS;
    } catch (err) {
        printError(`compact-db failed: ${err instanceof Error ? err.message : String(err)}`);
        if (fs.existsSync(vacuumPath) && fs.existsSync(dbPath)) fs.rmSync(vacuumPath, { force: true });
        return EXIT_CODES.EXECUTION_ERROR;
    } finally {
        if (!closed) store.close();
        printInfo(`Database size: ${mb(sizeBefore)} -> ${mb(fileSize(dbPath))}`);
    }
}
