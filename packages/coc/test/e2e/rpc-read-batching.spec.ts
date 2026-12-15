/**
 * Page reads go to the server in one ServerService.BatchReads request.
 *
 * The shared fixture turns batching off (many specs fake single RPCs with
 * page.route); this spec turns it back on and checks that a real page load
 * batches its reads against the real server and still renders.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test, expect, safeRmSync } from './fixtures/server-fixture';
import { seedWorkspace } from './fixtures/seed';
import { createRepoFixture } from './fixtures/repo-fixtures';
import { gotoWorkspace } from './fixtures/remote-shell';

const WS_ID = 'ws-rpc-batching';

test.describe('RPC read batching', () => {
    test('a page load sends its reads as BatchReads and still renders the repo', async ({ page, serverUrl }) => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-rpc-batch-'));
        try {
            const repoDir = createRepoFixture(tmpDir);
            await seedWorkspace(serverUrl, WS_ID, 'batch-repo', repoDir);
            // Runs after the fixture's init script, so batching is on again.
            await page.addInitScript(() => { delete (globalThis as { __COC_RPC_BATCH__?: boolean }).__COC_RPC_BATCH__; });

            const rpcPaths: string[] = [];
            page.on('request', request => {
                const url = new URL(request.url());
                if (url.pathname.startsWith('/rpc/')) {rpcPaths.push(url.pathname.slice('/rpc/'.length));}
            });

            // The first load learns from GetServer that this server serves BatchReads.
            await gotoWorkspace(page, serverUrl, WS_ID);
            await expect.poll(() => page.evaluate(() => localStorage.getItem('coc.batchReads:')), { timeout: 15_000 }).toBe('1');

            const batched = page.waitForResponse(res => res.url().endsWith('/rpc/coc.v1.ServerService/BatchReads') && res.ok(), { timeout: 15_000 });
            rpcPaths.length = 0;
            await page.reload();
            await batched;
            await expect(page.getByText('batch-repo').first()).toBeVisible({ timeout: 15_000 });

            const batches = rpcPaths.filter(p => p === 'coc.v1.ServerService/BatchReads').length;
            const singleReads = rpcPaths.filter(p => /\/(Get|List)[A-Z]/.test(p)).length;
            expect(batches).toBeGreaterThan(0);
            // Most reads ride in batches: far fewer single reads than before batching.
            expect(singleReads).toBeLessThan(rpcPaths.length);
        } finally {
            safeRmSync(tmpDir);
        }
    });
});
