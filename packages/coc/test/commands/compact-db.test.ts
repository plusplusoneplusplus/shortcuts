import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { executeCompactDb } from '../../src/commands/compact-db';
import { createProcessStore } from '../../src/config';
import { EXIT_CODES } from '../../src/cli';

describe('compact-db --vacuum', () => {
    let dataDir: string;
    beforeEach(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-compact-')); });
    afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    it('leaves the file alone while it is open, and swaps in a copy once it is not', async () => {
        const backup = path.join(dataDir, 'processes.db.pre-vacuum.bak');
        const store = createProcessStore(dataDir);
        expect(await executeCompactDb({ dataDir, vacuum: true })).toBe(EXIT_CODES.EXECUTION_ERROR);
        expect(fs.existsSync(backup)).toBe(false);
        store.close();
        expect(await executeCompactDb({ dataDir, vacuum: true })).toBe(EXIT_CODES.SUCCESS);
        expect(fs.existsSync(backup)).toBe(true);
    });
});
