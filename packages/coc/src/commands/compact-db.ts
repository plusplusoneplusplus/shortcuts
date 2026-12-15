/**
 * Implements the `coc admin compact-db` CLI command.
 * Rewrites stored chat turns and run results so tool args and output are kept
 * once, then optionally rebuilds the database file without free pages
 * (VACUUM). Run it with the CoC server stopped.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EXIT_CODES } from '../cli';
import { printError, printInfo, printSuccess, printWarning } from '../logger';
import { loadConfigFile, createProcessStore } from '../config';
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

    const store = createProcessStore(dataDir, loadConfigFile()?.store?.backend);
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
            printInfo('Running VACUUM (needs free disk about the size of the database)...');
            const vacuumStarted = Date.now();
            store.vacuum();
            printSuccess(`VACUUM done in ${((Date.now() - vacuumStarted) / 1000).toFixed(1)} s`);
        }
        return EXIT_CODES.SUCCESS;
    } catch (err) {
        printError(`compact-db failed: ${err instanceof Error ? err.message : String(err)}`);
        return EXIT_CODES.EXECUTION_ERROR;
    } finally {
        store.close();
        printInfo(`Database size: ${mb(sizeBefore)} -> ${mb(fileSize(dbPath))}`);
    }
}
