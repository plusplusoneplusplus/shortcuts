/**
 * A chat on a remote server that runs its own browser: a local address opened beside it shows that
 * server's page, streamed into the panel, and the mouse, keyboard and new windows work.
 */

import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import type { Page } from '@playwright/test';
import { test, expect, safeRmSync } from './fixtures/server-fixture';
import { registerRemoteServer, startSecondaryServer } from './fixtures/secondary-server';
import { seedProcess, seedWorkspace, updateServerSettings } from './fixtures/seed';

const PAGE = `<!doctype html><title>Dev app</title>
<style>html{background:#fff} body{margin:0} #go,input,a{position:absolute;left:0;height:60px;width:200px;box-sizing:border-box} #go{top:0;background:#f00;border:0} input{top:80px} a{top:160px;background:#00f}</style>
<button id="go" onclick="this.style.background='#0f0';document.title='Clicked'"></button>
<input oninput="document.title='Typed '+this.value">
<a href="/popup" target="_blank"></a>`;

// Compiled dist, like the server fixture.
const { findChromium } = require('../../dist/server/server-browser/chromium-executable') as { findChromium(): string };

/** The color the stream shows at a point of the page. */
function streamedColor(page: Page, x: number, y: number): Promise<string> {
    return page.getByTestId('server-browser-canvas').locator('visible=true').evaluate((node, point) => {
        const canvas = node as HTMLCanvasElement;
        const scale = canvas.width / canvas.clientWidth;
        const [r, g, b] = canvas.getContext('2d')!.getImageData(point.x * scale, point.y * scale, 1, 1).data;
        return [r, g, b].map(value => value > 200 ? 'f' : value < 55 ? '0' : '-').join('');
    }, { x, y });
}

test.describe('Server browser', () => {
    // The wrapper that turns off Chromium's sandbox, which CI containers cannot run, is a shell script.
    test.skip(process.platform === 'win32', 'needs a shell wrapper');

    test("streams the remote server's page into the panel and drives it", async ({ page, serverUrl }) => {
        test.setTimeout(90_000);
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-server-browser-'));
        const wrapper = path.join(tmpDir, 'chromium');
        fs.writeFileSync(wrapper, `#!/bin/sh\nexec "${findChromium()}" --no-sandbox "$@"\n`, { mode: 0o755 });
        const previous = process.env.COC_BROWSER_PATH;
        process.env.COC_BROWSER_PATH = wrapper;
        const agents: string[] = [];
        const app = http.createServer((request, response) => {
            agents.push(request.headers['user-agent'] ?? '');
            response.setHeader('Content-Type', 'text/html');
            response.end(request.url === '/popup' ? '<title>Popup page</title>' : PAGE);
        });
        await new Promise<void>(resolve => app.listen(0, '127.0.0.1', resolve));
        const { port } = app.address() as AddressInfo;
        const remote = await startSecondaryServer();
        try {
            await seedWorkspace(remote.url, 'ws-remote', 'Remote repo', path.join(tmpDir, 'repo'));
            await seedProcess(remote.url, 'queue_remote-chat', { type: 'chat', status: 'completed', workspaceId: 'ws-remote', metadata: { type: 'chat', workspaceId: 'ws-remote', mode: 'autopilot' },
                conversationTurns: [
                    { role: 'user', content: 'Start the dev server', timestamp: new Date(), turnIndex: 0, timeline: [] },
                    { role: 'assistant', content: `It runs. [Open the app](http://localhost:${port}/)`, timestamp: new Date(), turnIndex: 1, timeline: [] },
                ] });
            const set = await updateServerSettings(remote.url, { 'browserControl.enabled': true, 'browserControl.serverBrowserEnabled': true });
            expect(set.status, set.body).toBe(200);
            const { id } = await registerRemoteServer(serverUrl, 'Remote host', remote.url);

            await page.setViewportSize({ width: 1600, height: 900 });
            await page.goto(`${serverUrl}/#repos/${encodeURIComponent(`remote:${id}:ws-remote`)}/chats/queue_remote-chat`);
            await expect(page.getByText('It runs.')).toBeVisible({ timeout: 20_000 });
            const panel = page.getByTestId('unified-right-panel');
            if (await panel.getAttribute('data-open') !== 'true') await page.getByTestId('workspace-dock-toggle').first().click();
            await panel.getByTestId('unified-panel-open-menu').click();
            await page.getByTestId('unified-panel-open-browser').click();
            const address = panel.getByRole('combobox', { name: 'Address' }).or(panel.getByLabel('Address')).first();
            await address.fill(`localhost:${port}`);
            await address.press('Enter');

            const activeTab = panel.locator('[role="tab"][aria-selected="true"]');
            await expect(activeTab).toContainText('Dev app', { timeout: 20_000 });
            await expect.poll(() => streamedColor(page, 20, 20)).toBe('f00');
            expect(agents.length).toBeGreaterThan(0);

            const canvas = page.getByTestId('server-browser-canvas').locator('visible=true');
            await canvas.click({ position: { x: 20, y: 20 } });
            await expect.poll(() => streamedColor(page, 20, 20)).toBe('0f0');
            await expect(activeTab).toContainText('Clicked');

            await canvas.click({ position: { x: 20, y: 100 } });
            await page.keyboard.type('hi there');
            await page.keyboard.press('Backspace');
            await expect(activeTab).toContainText('Typed hi ther');
            if (process.env.COC_E2E_SHOT) await page.screenshot({ path: process.env.COC_E2E_SHOT });

            await canvas.click({ position: { x: 20, y: 180 } });
            await expect(activeTab).toContainText('Popup page');

            // A link in the chat means the remote server's port too.
            await page.getByRole('link', { name: 'Open the app' }).click();
            await expect(activeTab).toContainText('Dev app');
            await expect.poll(() => streamedColor(page, 20, 20)).toBe('f00');

            // Outside pages open on this computer instead.
            const popupAddress = panel.getByLabel('Address').locator('visible=true');
            await popupAddress.fill('https://example.com/');
            await popupAddress.press('Enter');
            await expect(panel.getByTestId('browser-web-fallback')).toBeVisible();
        } finally {
            await remote.cleanup();
            app.close();
            if (previous === undefined) delete process.env.COC_BROWSER_PATH;
            else process.env.COC_BROWSER_PATH = previous;
            safeRmSync(tmpDir);
        }
    });
});
