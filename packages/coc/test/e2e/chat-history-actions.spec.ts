import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test, expect, safeRmSync } from './fixtures/server-fixture';
import { seedProcess, seedWorkspace, request } from './fixtures/seed';
import { startSecondaryServer, registerRemoteServer } from './fixtures/secondary-server';
import { repoGroupRequest } from '../helpers/repo-group-rpc-request';

test('loads and pins old messages across local and remote chat scopes', async ({ page, serverUrl }, testInfo) => {
    test.setTimeout(180_000);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-history-actions-'));
    const secondary = await startSecondaryServer();
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    const measurements: Array<{ owner: string; scope: string; turns: number; loadMs: number }> = [];
    const scenarios: Array<{
        owner: { name: string; url: string; prefix: string };
        scope: string; workspaceId: string; chatId: string; label: string; count: number;
    }> = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()); });
    try {
        const remote = await registerRemoteServer(serverUrl, 'History fixture peer', secondary.url);
        for (const owner of [
            { name: 'local', url: serverUrl, prefix: '' },
            { name: 'remote', url: secondary.url, prefix: `remote:${remote.id}:` },
        ]) {
            for (const scope of ['repo', 'project', 'sandbox']) {
                let workspaceId = scope === 'sandbox' ? 'sandbox-history-fixture' : `history-${scope}`;
                if (scope === 'project') {
                    const created = await repoGroupRequest(`${owner.url}/api/repo-groups`, {
                        method: 'POST', body: { name: 'History fixture project', members: [] },
                    });
                    expect(created.status).toBe(201);
                    workspaceId = JSON.parse(created.body).workspace.id;
                } else {
                    await seedWorkspace(owner.url, workspaceId, `${owner.name} ${scope}`, path.join(root, owner.name, scope));
                }
                for (const count of [2, 100]) {
                    const chatId = `queue_history-${scope}-${count}`;
                    const label = `${owner.name} ${scope} ${count}`;
                    await seedProcess(owner.url, chatId, {
                        type: 'chat', status: 'completed', workspaceId, title: label,
                        conversationTurns: Array.from({ length: count }, (_, turnIndex) => ({
                            turnIndex, role: turnIndex % 2 ? 'assistant' : 'user',
                            content: `${label} message ${turnIndex}`, timestamp: new Date().toISOString(), timeline: [],
                        })),
                    });
                    scenarios.push({ owner, scope, workspaceId, chatId, label, count });
                }
            }
        }
        // Seed topology before opening the SPA; this test covers history actions,
        // not discovery-driven remounts while a message's context menu is open.
        for (const { owner, scope, workspaceId, chatId, label, count } of scenarios) {
            const selectionId = encodeURIComponent(owner.prefix + workspaceId);
            const url = `${serverUrl}/#repos/${selectionId}/activity/${chatId}`;
            const started = Date.now();
            await page.goto(`${url}?turnIndex=0`);
            const oldest = page.locator('[data-turn-index="0"]:not([data-pinned-section] *)');
            await expect(oldest).toContainText(`${label} message 0`, { timeout: 20_000 });
            await expect(oldest).toBeVisible();
            measurements.push({ owner: owner.name, scope, turns: count, loadMs: Date.now() - started });
            await oldest.click({ button: 'right' });
            const [pinned] = await Promise.all([
                page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/coc.v1.ChatService/UpdateMessage'), { timeout: 10_000 }),
                page.getByRole('menuitem', { name: /Pin$/ }).click({ timeout: 5_000 }),
            ]);
            expect(pinned.status()).toBe(200);
            const pins = await request(`${owner.url}/rpc/coc.v1.ChatService/ListMessages`, {
                method: 'POST', body: JSON.stringify({ chatId, workspaceId, pinnedOnly: true }),
            });
            expect(pins.status).toBe(200);
            expect(JSON.parse(pins.body).messages.map((message: { id: string }) => message.id)).toEqual(['t0']);
            await page.goto(url);
            await expect(page.locator(`[data-turn-index="${count - 1}"]:not([data-pinned-section] *)`))
                .toContainText(`${label} message ${count - 1}`, { timeout: 20_000 });
        }
        expect(pageErrors).toEqual([]);
    } finally {
        await testInfo.attach('loading-evidence', {
            body: JSON.stringify({ measurements, pageErrors, consoleErrors }, null, 2), contentType: 'application/json',
        });
        try {
            await secondary.cleanup();
        } finally {
            safeRmSync(root);
        }
    }
});
