/**
 * Tasks Real-time Updates E2E Tests (015)
 *
 * Tests that tasks created or deleted via the REST API appear/disappear
 * in the Miller columns UI without page refresh, driven by WebSocket
 * `tasks-changed` events.
 *
 * Flow: REST API call → file-system change → TaskWatcher (300ms debounce)
 *       → WebSocket `tasks-changed` broadcast → SPA fetchRepoTasks() → re-render
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test, expect, safeRmSync, getTaskRoot } from './fixtures/server-fixture';
import { seedWorkspace, request } from './fixtures/seed';
import { createRepoFixture, createTasksFixture } from './fixtures/repo-fixtures';
import { gotoWorkspace } from './fixtures/remote-shell';

/** Helper: create a repo with tasks, seed workspace, navigate to Tasks sub-tab. */
async function navigateToTasksTab(
    page: import('@playwright/test').Page,
    serverUrl: string,
    repoDir: string,
    wsId: string,
): Promise<void> {
    await seedWorkspace(serverUrl, wsId, `${wsId}-repo`, repoDir);

    await gotoWorkspace(page, serverUrl, wsId, 'tasks');
    await expect(page.locator('button[data-subtab="tasks"]')).toHaveAttribute('data-active', 'true');

    // Wait for initial tasks to finish loading
    await expect(page.locator('[data-testid="task-tree"]')).toContainText('task-a', { timeout: 15000 });
}

// ================================================================
// 15.1 — API-created task appears without refresh
// ================================================================

test.describe('Tasks real-time: API create (015)', () => {
    test('15.1 API-created task appears without page refresh', async ({ page, serverUrl, dataDir }) => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-rt-tasks-create-'));
        const repoDir = createRepoFixture(tmpDir);
        createTasksFixture(getTaskRoot(dataDir, 'ws-rt-create'));
        const taskRoot = getTaskRoot(dataDir, 'ws-rt-create');

        try {
            await navigateToTasksTab(page, serverUrl, repoDir, 'ws-rt-create');
            const createBody = JSON.stringify({ root: { kind: 'ROOT_KIND_TASKS', id: 'ws-rt-create' }, path: 'api-created-task.md' });
            const res = await request(`${serverUrl}/rpc/coc.v1.FileService/CreateFile`, {
                method: 'POST',
                body: createBody,
                headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(createBody)) },
            });
            expect(res.status).toBe(200);

            // Task tree should re-render with the new task visible (no page refresh)
            await expect(page.locator('[data-testid="task-tree"]')).toContainText('api-created-task', {
                timeout: 10000,
            });

            // Verify file was created on disk
            const taskFile = path.join(taskRoot, 'api-created-task.md');
            expect(fs.existsSync(taskFile)).toBe(true);
        } finally {
            safeRmSync(tmpDir);
        }
    });
});

// ================================================================
// 15.2 — API-deleted task disappears without refresh
// ================================================================

test.describe('Tasks real-time: API delete (015)', () => {
    test('15.2 API-deleted task disappears without page refresh', async ({ page, serverUrl, dataDir }) => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-rt-tasks-delete-'));
        const repoDir = createRepoFixture(tmpDir);
        createTasksFixture(getTaskRoot(dataDir, 'ws-rt-delete'));
        const taskRoot = getTaskRoot(dataDir, 'ws-rt-delete');

        try {
            await navigateToTasksTab(page, serverUrl, repoDir, 'ws-rt-delete');

            // Confirm task-a is visible in the UI before deletion
            await expect(page.locator('[data-testid="task-tree"]')).toContainText('task-a', {
                timeout: 10000,
            });

            // Verify task-a exists on disk
            const taskFile = path.join(taskRoot, 'task-a.md');
            expect(fs.existsSync(taskFile)).toBe(true);

            // Delete task-a over FileService (triggers file deletion → TaskWatcher → WS broadcast)
            const deleteBody = JSON.stringify({ root: { kind: 'ROOT_KIND_TASKS', id: 'ws-rt-delete' }, path: 'task-a.md' });
            const res = await request(`${serverUrl}/rpc/coc.v1.FileService/DeleteFile`, {
                method: 'POST',
                body: deleteBody,
                headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(deleteBody)) },
            });
            expect(res.status).toBe(200);

            // task-a should disappear from the miller column (no page refresh)
            await expect(page.locator('.miller-file-row', { hasText: 'task-a' })).toHaveCount(0, {
                timeout: 10000,
            });

            // Verify file was deleted on disk
            expect(fs.existsSync(taskFile)).toBe(false);
        } finally {
            safeRmSync(tmpDir);
        }
    });
});

// ================================================================
// 15.3 — Renamed task file reflects in UI
// ================================================================

test.describe('Tasks real-time: file rename (015)', () => {
    test('15.3 renamed task file reflects in UI without page refresh', async ({ page, serverUrl, dataDir }) => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-rt-tasks-rename-'));
        const repoDir = createRepoFixture(tmpDir);
        createTasksFixture(getTaskRoot(dataDir, 'ws-rt-rename'));
        const taskRoot = getTaskRoot(dataDir, 'ws-rt-rename');

        try {
            await navigateToTasksTab(page, serverUrl, repoDir, 'ws-rt-rename');

            // Confirm task-a is visible in the UI
            await expect(page.locator('[data-testid="task-tree"]')).toContainText('task-a', {
                timeout: 10000,
            });

            // Verify task-a exists on disk in the data dir task root
            const oldPath = path.join(taskRoot, 'task-a.md');
            expect(fs.existsSync(oldPath)).toBe(true);

            // Rename task-a.md → renamed-task.md (triggers TaskWatcher change event)
            const newPath = path.join(taskRoot, 'renamed-task.md');
            fs.renameSync(oldPath, newPath);

            // renamed-task should appear in UI without page refresh
            await expect(page.locator('[data-testid="task-tree"]')).toContainText('renamed-task', {
                timeout: 15000,
            });

            // task-a should no longer appear
            await expect(page.locator('.miller-file-row', { hasText: 'task-a' })).toHaveCount(0, {
                timeout: 10000,
            });
        } finally {
            safeRmSync(tmpDir);
        }
    });
});
