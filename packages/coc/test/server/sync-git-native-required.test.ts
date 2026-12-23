/**
 * The sync engine keeps a broken addon loud.
 *
 * A missing or stale native binary must never read as an ordinary sync
 * outcome: it is reported as the sync's error, and the user's mirror, which an
 * unusable answer would have deleted and cloned again, is left alone.
 *
 * The stub spreads the real module rather than replacing it, and rejects with a
 * real `NativeAddonLoadError`, as `runNotesSync` does when the addon is missing.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { NativeAddonLoadError } from '@plusplusoneplusplus/coc-native';

vi.mock('@plusplusoneplusplus/coc-native', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>();
    return { ...actual, runNotesSync: vi.fn() };
});

import { runNotesSync } from '@plusplusoneplusplus/coc-native';
import { SyncEngine } from '../../src/server/sync/sync-engine';

const REBUILD = 'npm run build:native -w packages/coc-native';
const mockRun = vi.mocked(runNotesSync);

describe('the sync engine without a usable addon', () => {
    let dataDir: string;
    let engine: SyncEngine;
    const errors: string[] = [];

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-sync-addon-'));
        errors.length = 0;
        mockRun.mockReset();
        engine = new SyncEngine({
            dataDir,
            workspaceId: 'my_work',
            logger: { info: () => {}, warn: () => {}, error: m => errors.push(m) },
        });
    });

    afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    it('reports how to rebuild it and leaves the mirror alone', async () => {
        const note = path.join(dataDir, 'sync', 'my-work', 'a.md');
        fs.mkdirSync(path.dirname(note), { recursive: true });
        fs.writeFileSync(note, '# A\n');
        mockRun.mockRejectedValue(new NativeAddonLoadError(`stale addon — rebuild it with \`${REBUILD}\`.`));

        const status = await engine.triggerSync('git@example.test:notes.git');

        expect(status.lastError).toContain(REBUILD);
        expect(status.lastSyncTime).toBeNull();
        expect(errors).toEqual([expect.stringContaining(REBUILD)]);
        expect(fs.existsSync(note)).toBe(true);
    });

    it('is ready for the next sync after one that stopped halfway', async () => {
        mockRun.mockImplementationOnce(async (_options, handlers) => {
            handlers.status({ inProgress: true, reconcileInProgress: true });
            throw new Error('the sync stopped unexpectedly');
        });
        expect(await engine.triggerSync('r')).toMatchObject({
            inProgress: false, reconcileInProgress: false, lastError: 'the sync stopped unexpectedly',
        });

        mockRun.mockImplementationOnce(async (_options, handlers) => handlers.status({ lastError: null }));
        expect((await engine.triggerSync('r')).lastError).toBeNull();
        expect(mockRun).toHaveBeenCalledTimes(2);
    });
});
