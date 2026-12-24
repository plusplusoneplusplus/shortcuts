/**
 * N-API boundary tests for the storage snapshot capability.
 *
 * `rust/core/tests/storage_snapshot.rs` pins the Rust core against coc's
 * pre-port `server/storage/snapshot` TypeScript. This replays the same golden
 * through the wrapper, so what callers see is checked in full: snapshot
 * items parsed back from JSON (lone surrogates included), the `JSON.parse`
 * messages the wrapper fills in, thrown `TypeError`s, and every tree a step
 * leaves behind.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
    collectImageBlobSnapshots,
    collectQueueSnapshots,
    deleteStorageDirectories,
    deleteStorageFile,
    deleteStorageFiles,
    deleteStorageFilesIfPresent,
    EXPORT_SCHEMA_VERSION,
    isStorageDirectory,
    listStorageBlobFiles,
    listStoragePreservedFiles,
    listStorageRepoDirs,
    listStorageRepoFiles,
    readStorageRepoRootPath,
    restoreImageBlobSnapshots,
    restoreQueueSnapshots,
    validateExportPayload,
} from '../src/storage-snapshot';

/* eslint-disable @typescript-eslint/no-explicit-any */
const fixtures = path.join(__dirname, '../rust/core/tests/fixtures/storage_snapshot');
const golden: any[] = JSON.parse(fs.readFileSync(path.join(fixtures, 'golden.json'), 'utf-8'));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { normalize, readTree, writeTree } = require(path.join(fixtures, 'scenarios.cjs'));

function runsHere(only: string | undefined): boolean {
    if (only === 'posix') return process.platform !== 'win32';
    if (only === 'linux') return process.platform === 'linux';
    return true;
}

function run(step: any, abs: (p: string) => string): unknown {
    const dataDir = abs(step.dataDir ?? '<root>');
    switch (step.op) {
        case 'validate': return validateExportPayload(step.payload);
        case 'isDirectory': return isStorageDirectory(abs(step.path));
        case 'listRepoDirs': return listStorageRepoDirs(dataDir).map(({ repoId, dir }) => ({ repoId, dir }));
        case 'listRepoFiles': return listStorageRepoFiles(dataDir, step.filename);
        case 'listBlobFiles': return listStorageBlobFiles(dataDir);
        case 'readRepoRootPath': return readStorageRepoRootPath(abs(step.path));
        case 'preservedFiles': return listStoragePreservedFiles(dataDir);
        case 'collectQueues':
        case 'collectBlobs': {
            const r = step.op === 'collectQueues' ? collectQueueSnapshots(dataDir) : collectImageBlobSnapshots(dataDir);
            return { items: r.items, count: r.items.length, warnings: r.warnings };
        }
        case 'writeQueues': return restoreQueueSnapshots(dataDir, step.items, step.mode);
        case 'writeBlobs': return restoreImageBlobSnapshots(dataDir, step.items, step.mode);
        case 'delete': {
            const paths: string[] = step.paths.map(abs);
            switch (step.kind) {
                case 'queue': return deleteStorageFiles(paths, 'Failed to delete queue file ');
                case 'blob': return deleteStorageFiles(paths, 'Failed to delete blob file ');
                case 'gitOps': return deleteStorageFiles(paths, 'Failed to delete ');
                case 'repoPreferences': return deleteStorageFiles(paths, 'Failed to delete repo preferences ');
                case 'globalPreferences': {
                    const failure = deleteStorageFile(paths[0]);
                    return failure === undefined ? [] : [`Failed to delete preferences: ${failure}`];
                }
                case 'teams': return deleteStorageFilesIfPresent(paths, 'Failed to delete Teams channel bindings: ');
                case 'directories': return deleteStorageDirectories(paths, 'Failed to delete ');
            }
            throw new Error(`unknown delete kind ${step.kind}`);
        }
    }
    throw new Error(`unknown op ${step.op}`);
}

describe('storage snapshot boundary', () => {
    it('exports the schema version', () => {
        expect(EXPORT_SCHEMA_VERSION).toBe(2);
    });

    for (const scenario of golden) {
        it.skipIf(!runsHere(scenario.only))(`replays: ${scenario.name}`, () => {
            const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-storage-boundary-')));
            try {
                writeTree(root, scenario.tree ?? {});
                const abs = (p: string) => p.replace(/^<root>/, root);
                scenario.steps.forEach((step: any, index: number) => {
                    let outcome: unknown;
                    try {
                        outcome = { result: run(step, abs) };
                    } catch (error: any) {
                        outcome = { thrown: { name: error.name, message: error.message } };
                    }
                    // Through JSON, as the golden was stored (`undefined` fields drop out).
                    expect(JSON.parse(JSON.stringify(normalize(outcome, root))), `${scenario.name} step ${index}`)
                        .toEqual(scenario.results[index]);
                });
                expect(normalize(readTree(root), root)).toEqual(scenario.after);
            } finally {
                fs.rmSync(root, { recursive: true, force: true });
            }
        });
    }

    it('keeps a lone surrogate through a merge', () => {
        const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-storage-boundary-')));
        try {
            const restored = restoreQueueSnapshots(root, [{ repoRootPath: '/r', repoId: 'r', pending: [{ id: 'a\ud83d' }], history: [] }], 'merge');
            expect(restored).toEqual({ written: 1, errors: [] });
            const again = restoreQueueSnapshots(root, [{ repoRootPath: '/r', repoId: 'r', pending: [{ id: 'a\ud83d' }, { id: 'a\ud83e' }], history: [] }], 'merge');
            expect(again.written).toBe(1);
            const { items } = collectQueueSnapshots<any>(root);
            expect(items[0].pending.map((task: any) => task.id)).toEqual(['a\ud83d', 'a\ud83e']);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});
