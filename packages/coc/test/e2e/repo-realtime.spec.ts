/**
 * Repo Real-time Updates E2E Tests (008)
 *
 * Tests that WebSocket events update the repo UI without page refresh.
 * Changes are driven via the REST API; the server broadcasts WS events
 * internally and the SPA client reacts by re-fetching and re-rendering.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test, expect, safeRmSync, getTaskRoot } from './fixtures/server-fixture';
import { seedWorkspace, seedProcess, request } from './fixtures/seed';
import { createRepoFixture, createTasksFixture } from './fixtures/repo-fixtures';
import { gotoWorkspace, openWorkspacePanel } from './fixtures/remote-shell';

// ================================================================
// 8.1 — New process updates stats badge
// ================================================================

test.describe('Repo real-time: stats badge', () => {
    test('new process updates stats badge without page refresh', async ({ page, serverUrl }) => {
        // Seed a workspace with 1 completed process
        await seedWorkspace(serverUrl, 'ws-rt-stats', 'rt-stats-repo', '/tmp/rt-stats');
        await seedProcess(serverUrl, 'rt-stats-p1', {
            status: 'completed',
            workspaceId: 'ws-rt-stats',
        });

        // Open the repo Settings panel (stats live there).
        await gotoWorkspace(page, serverUrl, 'ws-rt-stats');
        await openWorkspacePanel(page, 'settings');
        await expect(page.locator('[data-testid="settings-content-panel"]')).toBeVisible();

        // Verify initial stats: 1 completed
        const completedItem = page.locator('[data-testid="info-stat-completed"]');
        await expect(completedItem).toContainText('1');

        // ReposView throttles process-event refreshes; give WS connect/subscription time to settle.
        await page.waitForTimeout(1000);

        // POST a new completed process via REST API (triggers WS broadcast)
        await seedProcess(serverUrl, 'rt-stats-p2', {
            status: 'completed',
            workspaceId: 'ws-rt-stats',
        });

        // Stats badge should update to 2 without page refresh (WS → debounced fetchReposData)
        await expect(completedItem).toContainText('2', { timeout: 20000 });
    });
});

// ================================================================
// 8.2 — tasks-changed refreshes task list
// ================================================================

test.describe('Repo real-time: task list', () => {
    test('tasks-changed refreshes task list', async ({ page, serverUrl, dataDir }) => {
        // Create a real repo fixture with tasks
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-rt-tasks-'));
        const repoDir = createRepoFixture(tmpDir);
        createTasksFixture(getTaskRoot(dataDir, 'ws-rt-tasks'));

        try {
            // Register workspace pointing to the real repo (triggers TaskWatcher auto-watch)
            await seedWorkspace(serverUrl, 'ws-rt-tasks', 'rt-tasks-repo', repoDir);

            // Navigate straight to the Tasks sub-tab for the seeded workspace.
            await gotoWorkspace(page, serverUrl, 'ws-rt-tasks', 'tasks');
            await expect(page.locator('button[data-subtab="tasks"]')).toHaveAttribute('data-active', 'true');

            // Wait for initial tasks to finish loading — fixture includes "task-a"
            await expect(page.locator('[data-testid="task-tree"]')).toContainText('task-a', {
                timeout: 15000,
            });

            // Create a new task file over FileService (triggers file write → TaskWatcher → WS broadcast)
            const createBody = JSON.stringify({ root: { kind: 'ROOT_KIND_TASKS', id: 'ws-rt-tasks' }, path: 'realtime-new-task.md' });
            await request(`${serverUrl}/rpc/coc.v1.FileService/CreateFile`, {
                method: 'POST',
                body: createBody,
                headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(createBody)) },
            });

            // Task tree should re-render with the new task visible (no page refresh)
            await expect(page.locator('[data-testid="task-tree"]')).toContainText('realtime-new-task', {
                timeout: 10000,
            });
        } finally {
            safeRmSync(tmpDir);
        }
    });
});

// ================================================================
// 8.3 — Process status change updates stats badge
// ================================================================

test.describe('Repo real-time: process status change', () => {
    test('running→completed process status change updates stats badge', async ({ page, serverUrl }) => {
        // Seed workspace and a running process
        await seedWorkspace(serverUrl, 'ws-rt-status', 'rt-status-repo', '/tmp/rt-status');
        await seedProcess(serverUrl, 'rt-status-running', {
            status: 'running',
            workspaceId: 'ws-rt-status',
        });

        // Navigate straight to Settings (the stats grid lives there).
        await gotoWorkspace(page, serverUrl, 'ws-rt-status');
        await openWorkspacePanel(page, 'settings');
        await expect(page.locator('[data-testid="settings-content-panel"]')).toBeVisible();

        // Verify running=1 in stats
        const runningItem = page.locator('[data-testid="info-stat-running"]');
        await expect(runningItem).toContainText('1');

        // Allow WS connection to settle
        await page.waitForTimeout(1000);

        // PATCH the process status to 'completed' via REST API
        await request(`${serverUrl}/api/processes/rt-status-running`, {
            method: 'PATCH',
            body: JSON.stringify({ status: 'completed' }),
        });

        // Stats badge should update: running goes to 0 / completed goes up
        // After status change, Running count should no longer show 1
        await expect(runningItem).not.toContainText('1', { timeout: 20000 });
    });
});
