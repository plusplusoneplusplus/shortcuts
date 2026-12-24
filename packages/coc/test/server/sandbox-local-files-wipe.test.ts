import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { DataWiper } from '../../src/server/storage/data-wiper';

vi.mock('../../src/server/storage/storage-snapshot-domains', () => ({
    buildStorageWipePlan: async () => ({}),
    applyStorageWipePlanSummary: () => undefined,
    executeStorageWipePlan: async () => undefined,
}));

describe('private sandbox files wipe', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-wipe-'));
    afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    it('reports the private directory on dry run and deletes it on wipe', async () => {
        const file = path.join(dataDir, 'sandbox-local-files', 'sb123-conflicts', 'saved', 'secret');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, 'secret');
        const wiper = new DataWiper(dataDir, {} as ProcessStore);
        expect((await wiper.getDryRunSummary()).deletedSandboxLocalFiles).toBe(true);
        expect(fs.existsSync(file)).toBe(true);
        expect((await wiper.wipeData()).errors).toEqual([]);
        expect(fs.existsSync(file)).toBe(false);
    });

    it.each(['before-rust', 'before-postgres'])('deletes the chat database backup %s on wipe only', async kind => {
        const backup = path.join(dataDir, `processes.db.${kind}`);
        fs.mkdirSync(dataDir, { recursive: true });
        fs.writeFileSync(backup, 'chats');
        const wiper = new DataWiper(dataDir, {} as ProcessStore);
        await wiper.getDryRunSummary();
        expect(fs.existsSync(backup)).toBe(true);
        expect((await wiper.wipeData()).errors).toEqual([]);
        expect(fs.existsSync(backup)).toBe(false);
    });
});
