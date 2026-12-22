/** Verifies the markdown review editor shows no comment sidebar when a file has no comments. */

import { test, expect } from './fixtures/server-fixture';
import { seedWorkspace } from './fixtures/seed';
import { routeTaskContent } from './fixtures/tasks-rpc';

test.describe('Comment Sidebar Layout', () => {
    test('sidebar is not shown when there are no comments', async ({ page, serverUrl }) => {
        await seedWorkspace(serverUrl, 'ws-no-comments', 'no-comments-repo');
        await routeTaskContent(page, () => ({ content: '# Task B\n\nNothing to discuss.' }));

        await page.goto(`${serverUrl}/?workspace=ws-no-comments&filePath=task-b.md&fetchMode=tasks#popout/markdown`);

        await expect(page.getByText('Nothing to discuss.')).toBeVisible({ timeout: 10_000 });
        await expect(page.locator('[data-testid="comment-sidebar"]')).toHaveCount(0);
        await expect(page.locator('[data-testid="markdown-review-status-bar"]')).toHaveCount(0);
    });
});
