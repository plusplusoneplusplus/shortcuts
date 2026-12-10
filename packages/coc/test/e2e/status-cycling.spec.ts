/**
 * Status Cycling E2E Tests (011)
 *
 * Tests that task status icons render correctly and cycle through
 * pending → in-progress → done → future.
 *
 * Depends on createRepoFixture + createTasksFixture for on-disk task files.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test, expect, safeRmSync, getTaskRoot } from './fixtures/server-fixture';
import { seedWorkspace } from './fixtures/seed';
import { gotoWorkspace } from './fixtures/remote-shell';
import { createRepoFixture, createTasksFixture } from './fixtures/repo-fixtures';

/** Helper: create a repo with tasks, seed it as a workspace, navigate to Tasks sub-tab. */
async function setupRepoWithTasks(
    page: import('@playwright/test').Page,
    serverUrl: string,
    tmpDir: string,
    dataDir: string,
    wsId = 'ws-status',
): Promise<string> {
    const repoDir = createRepoFixture(tmpDir);
    createTasksFixture(getTaskRoot(dataDir, wsId));

    await seedWorkspace(serverUrl, wsId, 'status-repo', repoDir);

    await gotoWorkspace(page, serverUrl, wsId, 'tasks');
    await expect(page.locator('button[data-subtab="tasks"]')).toHaveAttribute('data-active', 'true');

    await expect(page.locator('.miller-columns')).toBeVisible({ timeout: 10000 });

    return repoDir;
}

test.describe('Status Cycling (011)', () => {

    test('11.1 status icon reflects file status', async ({ page, serverUrl, dataDir }) => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-status-'));
        try {
            await setupRepoWithTasks(page, serverUrl, tmpDir, dataDir);

            // task-a is pending → should show ⏳
            const taskARow = page.locator('.miller-file-row', { hasText: 'task-a' });
            await expect(taskARow).toBeVisible();
            await expect(taskARow).toContainText('⏳');

            // task-b is done → should show ✅
            const taskBRow = page.locator('.miller-file-row', { hasText: 'task-b' });
            await expect(taskBRow).toBeVisible();
            await expect(taskBRow).toContainText('✅');
        } finally {
            safeRmSync(tmpDir);
        }
    });

    test('11.2 click status cycles to next', async ({ page, serverUrl, dataDir }) => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-status-'));
        try {
            await setupRepoWithTasks(page, serverUrl, tmpDir, dataDir);

            // Right-click on task-a (pending) to open context menu
            const taskRow = page.locator('.miller-file-row', { hasText: 'task-a' });
            await expect(taskRow).toBeVisible();
            await taskRow.click({ button: 'right' });

            // Context menu should appear (React uses data-testid)
            await expect(page.locator('[data-testid="context-menu"]')).toBeVisible({ timeout: 5000 });

            // Hover over "Change Status" submenu parent to reveal status options
            await page.getByRole('menuitem', { name: /change status/i }).hover();
            await expect(page.locator('[data-testid^="context-submenu-"]').first()).toBeVisible({ timeout: 5000 });

            // Click "In Progress" status option to cycle from pending → in-progress
            await page.getByRole('menuitem', { name: /in progress/i }).click();

            // Status icon should update to 🔄 (in-progress)
            const updatedRow = page.locator('.miller-file-row', { hasText: 'task-a' });
            await expect(updatedRow).toContainText('🔄', { timeout: 10000 });
        } finally {
            safeRmSync(tmpDir);
        }
    });

    test('11.3 status persists after refresh', async ({ page, serverUrl, dataDir }) => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-status-'));
        try {
            const wsId = 'ws-status';
            await setupRepoWithTasks(page, serverUrl, tmpDir, dataDir, wsId);

            // Change task-a from pending → in-progress via context menu
            const taskRow = page.locator('.miller-file-row', { hasText: 'task-a' });
            await expect(taskRow).toBeVisible();
            await taskRow.click({ button: 'right' });

            await expect(page.locator('[data-testid="context-menu"]')).toBeVisible({ timeout: 5000 });

            // Hover over "Change Status" submenu parent to reveal status options
            await page.getByRole('menuitem', { name: /change status/i }).hover();
            await expect(page.locator('[data-testid^="context-submenu-"]').first()).toBeVisible({ timeout: 5000 });

            await page.getByRole('menuitem', { name: /in progress/i }).click();

            // Wait for status to update to 🔄
            await expect(page.locator('.miller-file-row', { hasText: 'task-a' })).toContainText('🔄', {
                timeout: 10000,
            });

            // Reload the page
            await gotoWorkspace(page, serverUrl, wsId, 'tasks');
            await expect(page.locator('button[data-subtab="tasks"]')).toHaveAttribute('data-active', 'true');
            await expect(page.locator('.miller-columns')).toBeVisible({ timeout: 10000 });

            // task-a should still show 🔄 (in-progress) after refresh
            const refreshedRow = page.locator('.miller-file-row', { hasText: 'task-a' });
            await expect(refreshedRow).toContainText('🔄', { timeout: 10000 });
        } finally {
            safeRmSync(tmpDir);
        }
    });

    test('11.4 future status icon and persistence', async ({ page, serverUrl, dataDir }) => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-status-'));
        try {
            await setupRepoWithTasks(page, serverUrl, tmpDir, dataDir);

            // backlog/item.md has status: future in the fixture — verify 📋 icon
            // First navigate into backlog folder
            const backlogRow = page.locator('[data-testid="task-tree-item-backlog"]');
            await expect(backlogRow).toBeVisible();
            await backlogRow.click();

            await expect(page.locator('[data-testid="miller-column-1"]')).toBeVisible({ timeout: 5000 });

            const itemRow = page.locator('.miller-file-row', { hasText: 'item' });
            await expect(itemRow).toBeVisible({ timeout: 5000 });
            await expect(itemRow).toContainText('📋');

            // Also set task-b (done) to future via context menu
            const taskBRow = page.locator('.miller-file-row', { hasText: 'task-b' });
            // Navigate back to root by clicking root column item
            await page.locator('[data-testid="miller-column-0"]').locator('.miller-file-row', { hasText: 'task-b' }).click({ button: 'right' });

            await expect(page.locator('[data-testid="context-menu"]')).toBeVisible({ timeout: 5000 });
            await page.getByRole('menuitem', { name: /change status/i }).hover();
            await expect(page.locator('[data-testid^="context-submenu-"]').first()).toBeVisible({ timeout: 5000 });
            await page.getByRole('menuitem', { name: /future/i }).click();

            // task-b should now show 📋
            await expect(page.locator('.miller-file-row', { hasText: 'task-b' })).toContainText('📋', { timeout: 10000 });
        } finally {
            safeRmSync(tmpDir);
        }
    });
});
