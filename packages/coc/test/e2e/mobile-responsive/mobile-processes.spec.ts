/**
 * Mobile Processes Tests — verify queue task list and detail at 375×812.
 *
 * All tests navigate to the per-repo activity surface at
 * `#repos/<wsId>/activity` (the global `#processes` route was removed).
 * Each test seeds its own workspace and associates tasks via `repoId`.
 */
import { test, expect } from '../fixtures/server-fixture';
import { seedQueueTask, seedQueueTasks, seedWorkspace } from '../fixtures/seed';
import { MOBILE } from './viewports';

test.use({ viewport: MOBILE, hasTouch: true });

test.describe('Mobile Processes', () => {
    test('mobile: process list is full-width, no sidebar', async ({ page, serverUrl }) => {
        const wsId = 'ws-mob-proc-1';
        await seedWorkspace(serverUrl, wsId, 'mob-proc-repo-1');
        await seedQueueTasks(serverUrl, [
            { type: 'chat', displayName: 'Task A', repoId: wsId },
            { type: 'chat', displayName: 'Task B', repoId: wsId },
            { type: 'chat', displayName: 'Task C', repoId: wsId },
        ]);
        await page.goto(`${serverUrl}/#repos/${wsId}/activity`);

        await expect(page.locator('[data-task-id]').first()).toBeVisible({ timeout: 10000 });

        // Process items should span close to full viewport width
        const item = page.locator('[data-task-id]').first();
        const itemBox = await item.boundingBox();
        expect(itemBox!.width).toBeGreaterThan(300);
    });

    test('mobile: tap process opens full-screen detail with back button', async ({ page, serverUrl }) => {
        const wsId = 'ws-mob-proc-3';
        await seedWorkspace(serverUrl, wsId, 'mob-proc-repo-3');
        await seedQueueTask(serverUrl, { type: 'chat', displayName: 'Mobile Detail Test', repoId: wsId });
        await page.goto(`${serverUrl}/#repos/${wsId}/activity`);

        await expect(page.locator('[data-task-id]').first()).toBeVisible({ timeout: 10000 });
        await page.locator('[data-task-id]').first().tap();

        // Detail should render on mobile
        const detail = page.locator('[data-testid="activity-chat-detail"]');
        await expect(detail).toBeVisible({ timeout: 8000 });
        await expect(page.getByTestId('split-workspace-chat')).toBeHidden();
        expect((await detail.boundingBox())!.width).toBeGreaterThan(300);

        // Back button must be present
        await expect(page.getByTestId('split-workspace-mobile-back')).toBeVisible();
    });

    test('mobile: back button returns to process list', async ({ page, serverUrl }) => {
        const wsId = 'ws-mob-proc-4';
        await seedWorkspace(serverUrl, wsId, 'mob-proc-repo-4');
        await seedQueueTask(serverUrl, { type: 'chat', displayName: 'Mobile Back Test', repoId: wsId });
        await page.goto(`${serverUrl}/#repos/${wsId}/activity`);

        await expect(page.locator('[data-task-id]').first()).toBeVisible({ timeout: 10000 });
        await page.locator('[data-task-id]').first().tap();

        await expect(page.locator('[data-testid="activity-chat-detail"]')).toBeVisible({ timeout: 8000 });

        // Tap back button
        await page.getByTestId('split-workspace-mobile-back').tap();

        // Task list should be visible again
        await expect(page.getByTestId('split-workspace-chat')).toBeVisible();
        await expect(page.getByTestId('activity-chat-detail')).toBeHidden();
        await expect(page.locator('[data-task-id]').first()).toBeVisible({ timeout: 5000 });
    });
});
