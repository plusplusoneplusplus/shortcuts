import { afterEach, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { exportAllData } from '../../src/server/storage/data-exporter';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-export-'));
afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

it('does not export private sandbox local files', async () => {
    const file = path.join(dataDir, 'sandbox-local-files', 'sb123', 'files', '.env');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'private-sandbox-secret');
    const store = {
        getAllProcesses: async () => [],
        getWorkspaces: async () => [],
    } as unknown as ProcessStore;
    const payload = await exportAllData({ store, dataDir });
    expect(JSON.stringify(payload)).not.toContain('private-sandbox-secret');
    expect(JSON.stringify(payload)).not.toContain('sandbox-local-files');
});
