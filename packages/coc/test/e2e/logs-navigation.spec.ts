/**
 * Opens the Logs tab of a server whose log coc-server keeps, as users run it.
 */

import type { Page } from '@playwright/test';
import { test, expect } from './fixtures/server-fixture';

/** Navigate to the Admin page so the Tools sidebar rows become clickable. */
async function openAdminTools(page: Page): Promise<void> {
    // Admin is an overlay dialog. When an admin-shell hash (#logs, #skills, …)
    // is already routed the sidebar is on screen and the topbar gear sits
    // behind the backdrop, so opening again is both unnecessary and impossible.
    if (await page.locator('#view-admin').isVisible()) return;
    await page.click('#admin-toggle');
    await expect(page.locator('#view-admin')).toBeVisible({ timeout: 10000 });
}

// ── Navigation ─────────────────────────────────────────────────────────────

test.describe('Logs tab — navigation', () => {
    test('clicking the Logs entry inside the Admin Tools sidebar shows the Logs view', async ({ page, serverUrl }) => {
        await page.goto(serverUrl + '/#repos');

        await openAdminTools(page);
        await page.locator('#logs-toggle').click();

        await expect(page.locator('[data-testid="logs-view"]')).toBeVisible({ timeout: 8000 });
    });

    test('navigating to #logs directly shows the Logs view', async ({ page, serverUrl }) => {
        await page.goto(serverUrl + '/#logs');

        await expect(page.locator('[data-testid="logs-view"]')).toBeVisible({ timeout: 8000 });
    });
});
