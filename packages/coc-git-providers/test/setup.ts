import fs from 'fs';
import os from 'os';
import path from 'path';

// Token resolvers scope their state by data dir; never let a test reach ~/.coc.
const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-git-providers-test-'));
process.env.COC_DATA_DIR = tmpBase;

export async function teardown() {
    fs.rmSync(tmpBase, { recursive: true, force: true });
    delete process.env.COC_DATA_DIR;
}
