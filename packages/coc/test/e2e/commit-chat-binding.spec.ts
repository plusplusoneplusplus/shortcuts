/**
 * Tests the commit-chat binding feature end-to-end:
 *   - CommitChatPanel rendering when toggling chat on a commit
 *   - Creating a binding (via UI flow through the CommitChatPanel)
 *   - Viewing an existing binding (pre-seeded through GitService)
 * Binding CRUD, rebind and isolation are covered by the server suites.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { test, expect, safeRmSync } from './fixtures/server-fixture';
import { createMultiCommitRepo, navigateToGitTab, toggleCommitChat } from './fixtures/git-fixtures';
import { patchUserSettings } from './fixtures/seed';
import { bindCommitChat, commitChatId } from './fixtures/git-rpc';

/** Dismiss onboarding overlays (welcome modal + concept tour) so they don't block UI. */
async function dismissOnboarding(serverUrl: string): Promise<void> {
    await patchUserSettings(serverUrl, {
        hasSeenWelcome: true,
        onboardingProgress: { dismissed: true, hasCompletedTour: true },
    });
}

// ================================================================
// CommitChatPanel — rendering
// ================================================================

test.describe('Commit-Chat Binding — CommitChatPanel rendering', () => {
    test('clicking toggle-chat-btn opens CommitChatPanel with empty state', async ({ page, serverUrl }) => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-ccb-render-'));
        try {
            const repoDir = createMultiCommitRepo(tmpDir);
            await dismissOnboarding(serverUrl);
            await navigateToGitTab(page, serverUrl, 'ws-ccb-r1', 'ccb-render', repoDir);

            await expect(page.getByTestId('commit-list-loading')).toBeHidden({ timeout: 10_000 });

            // Click first commit to show CommitDetail
            await page.locator('[data-testid^="commit-row-"]').first().click();
            await expect(page.getByTestId('commit-detail')).toBeVisible({ timeout: 10_000 });

            // Open the chat panel
            await toggleCommitChat(page);
            await expect(page.getByTestId('commit-chat-panel')).toBeVisible({ timeout: 5_000 });

            // Should show empty state with send button
            await expect(page.getByTestId('commit-chat-send-btn')).toBeVisible();
        } finally {
            safeRmSync(tmpDir);
        }
    });

    test('closing CommitChatPanel hides it', async ({ page, serverUrl }) => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-ccb-close-'));
        try {
            const repoDir = createMultiCommitRepo(tmpDir);
            await dismissOnboarding(serverUrl);
            await navigateToGitTab(page, serverUrl, 'ws-ccb-c1', 'ccb-close', repoDir);

            await expect(page.getByTestId('commit-list-loading')).toBeHidden({ timeout: 10_000 });

            await page.locator('[data-testid^="commit-row-"]').first().click();
            await expect(page.getByTestId('commit-detail')).toBeVisible({ timeout: 10_000 });

            // Open then close
            await toggleCommitChat(page);
            await expect(page.getByTestId('commit-chat-panel')).toBeVisible({ timeout: 5_000 });

            await toggleCommitChat(page);
            await expect(page.getByTestId('commit-chat-panel')).toBeHidden({ timeout: 5_000 });
        } finally {
            safeRmSync(tmpDir);
        }
    });
});

// ================================================================
// UI flow — create binding via CommitChatPanel
// ================================================================

test.describe('Commit-Chat Binding — UI create flow', () => {
    test('sending a message in CommitChatPanel creates a binding', async ({ page, serverUrl, mockAI }) => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-ccb-uicreate-'));
        try {
            const repoDir = createMultiCommitRepo(tmpDir);
            const wsId = 'ws-ccb-ui1';
            await dismissOnboarding(serverUrl);
            await navigateToGitTab(page, serverUrl, wsId, 'ccb-uicreate', repoDir);

            const hash = execFileSync('git', ['rev-parse', 'HEAD'], {
                cwd: repoDir, encoding: 'utf-8',
            }).trim();

            await expect(page.getByTestId('commit-list-loading')).toBeHidden({ timeout: 10_000 });

            // Click first commit to show CommitDetail
            await page.locator('[data-testid^="commit-row-"]').first().click();
            await expect(page.getByTestId('commit-detail')).toBeVisible({ timeout: 10_000 });

            // Open the chat panel
            await toggleCommitChat(page);
            await expect(page.getByTestId('commit-chat-panel')).toBeVisible({ timeout: 5_000 });

            // Type a message in the contentEditable input
            const chatInput = page.getByTestId('commit-chat-input');
            await chatInput.click();
            await page.keyboard.type('Review this commit');

            // Send the message — triggers queue task creation + binding
            const sendBtn = page.getByTestId('commit-chat-send-btn');
            await expect(sendBtn).toBeEnabled();

            // Wait for both the queue task and binding API calls to complete
            await Promise.all([
                page.waitForResponse(
                    resp => resp.url().includes('/rpc/coc.v1.GitService/Run')
                        && (resp.request().postData() ?? '').includes('bindChat')
                        && resp.status() === 200,
                ),
                sendBtn.click(),
            ]);

            // Verify the binding was persisted
            expect(await commitChatId(serverUrl, wsId, hash)).toBeTruthy();
        } finally {
            safeRmSync(tmpDir);
        }
    });

    test('revisiting a commit with existing binding shows chat panel with task', async ({ page, serverUrl }) => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-ccb-revisit-'));
        try {
            const repoDir = createMultiCommitRepo(tmpDir);
            const wsId = 'ws-ccb-rev1';
            await dismissOnboarding(serverUrl);
            await navigateToGitTab(page, serverUrl, wsId, 'ccb-revisit', repoDir);

            const hash = execFileSync('git', ['rev-parse', 'HEAD'], {
                cwd: repoDir, encoding: 'utf-8',
            }).trim();

            // Pre-seed a binding
            await bindCommitChat(serverUrl, wsId, hash, 'task-preseeded');

            await expect(page.getByTestId('commit-list-loading')).toBeHidden({ timeout: 10_000 });

            // Click first commit and open chat
            await page.locator('[data-testid^="commit-row-"]').first().click();
            await expect(page.getByTestId('commit-detail')).toBeVisible({ timeout: 10_000 });

            await toggleCommitChat(page);
            await expect(page.getByTestId('commit-chat-panel')).toBeVisible({ timeout: 5_000 });

            // The panel should NOT show the empty-state send button — it should
            // render ChatDetail instead (because taskId is set).
            // The empty-state send button only appears when taskId is null.
            await expect(page.getByTestId('commit-chat-send-btn')).toBeHidden({ timeout: 5_000 });
        } finally {
            safeRmSync(tmpDir);
        }
    });
});
