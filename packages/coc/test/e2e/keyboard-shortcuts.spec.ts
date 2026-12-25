/**
 * Tests keyboard shortcuts that operate when on the Repos tab with a repo selected:
 *   Alt+A → navigate to Activity sub-tab
 *   Alt+I → navigate to Work-items sub-tab
 *   Bare 'W' → should NOT navigate (no longer a shortcut)
 */

import type { Page } from '@playwright/test';
import { test, expect } from './fixtures/server-fixture';
import { seedWorkspace } from './fixtures/seed';
import { gotoWorkspace } from './fixtures/remote-shell';

// The Router ignores shortcuts until `state.selectedRepoId` is set, and the page shows no marker for that.
// Re-press Alt+A until it takes effect, which also proves the repo is selected.
// The Router also ignores shortcuts typed into a text box (on macOS Alt+A types "å"), and the new chat
// box on /chats takes the focus once it mounts, which can be after the first press: every try first
// moves the focus out of it, as a click on the page would.
async function pressAltAUntilActivity(page: Page): Promise<void> {
    await expect(async () => {
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        await page.keyboard.press('Alt+a');
        await expect(page).toHaveURL(/activity/, { timeout: 500 });
    }).toPass({ timeout: 15_000 });
}

test.describe('Keyboard shortcuts', () => {
    test("pressing 'A' on Repos tab with selected repo navigates to Activity sub-tab", async ({ page, serverUrl }) => {
        await seedWorkspace(serverUrl, 'ws-ks-1', 'kb-test-repo-a', '/tmp/kb-test-repo-a');
        await gotoWorkspace(page, serverUrl, 'ws-ks-1');

        // Alt+A jumps to the Activity sub-tab; the hash must include 'activity'
        await pressAltAUntilActivity(page);
    });

    test("pressing bare 'W' does NOT navigate away from current tab", async ({ page, serverUrl }) => {
        await seedWorkspace(serverUrl, 'ws-ks-3', 'kb-test-repo-bare-w', '/tmp/kb-test-repo-bare-w');
        await gotoWorkspace(page, serverUrl, 'ws-ks-3');

        // Make sure shortcuts are live, so the missing navigation below is not just an unselected repo
        await pressAltAUntilActivity(page);
        const urlBefore = page.url();

        // Press bare 'W' — should NOT navigate
        await page.keyboard.press('w');
        await page.waitForTimeout(300);

        expect(page.url()).toBe(urlBefore);
    });

    test("keyboard shortcuts are ignored when not on Repos tab", async ({ page, serverUrl }) => {
        await page.goto(serverUrl);

        // Switch to Skills tab via the Admin Tools sidebar — repo sub-tab
        // shortcuts only fire when `state.activeTab === 'repos'` AND a repo
        // is selected.
        await page.click('#admin-toggle');
        await expect(page.locator('#view-admin')).toBeVisible({ timeout: 10000 });
        await page.click('#skills-toggle');
        await expect(page.locator('#view-skills')).toBeVisible({ timeout: 10000 });

        const urlBefore = page.url();

        // Press 'A' — should be ignored (no repo selected, wrong tab)
        await page.keyboard.press('a');
        expect(page.url()).toBe(urlBefore);
    });
});
