/**
 * Tests the right-panel diff views rendered by RepoGitTab:
 *   FileDiffPanel    — per-file diff (commit-file and branch-file modes)
 *   Working changes  — clicking a working-tree file opens the review on it
 *   CommitDetail     — commit info header (full-commit view)
 *   GitPanelHeader   — refresh button triggers reload
 *   Deep link        — per-file diff opened from a coc://git address, restored on reload
 *   Copy hash        — feedback when copying commit hash
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { test, expect, safeRmSync } from './fixtures/server-fixture';
import {
    createMultiCommitRepo,
    createDirtyWorkingTreeRepo,
    createFeatureBranchRepo,
    navigateToGitTab,
    openCocAddress,
    gitCommitAddress,
} from './fixtures/git-fixtures';
import { seedWorkspace } from './fixtures/seed';

// ================================================================
// CommitDetail — per-file diff
// ================================================================

test.describe('Git right-panel — CommitDetail per-file', () => {
    test('clicking a file in CommitList opens per-file CommitDetail diff', async ({ page, serverUrl }) => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-git-rpf-'));
        try {
            const repoDir = createMultiCommitRepo(tmpDir);
            await navigateToGitTab(page, serverUrl, 'ws-rpf-1', 'rpf-repo', repoDir);

            await expect(page.getByTestId('commit-list-loading')).toBeHidden({ timeout: 10_000 });

            // Expand the first commit row
            const firstRow = page.locator('[data-testid^="commit-row-"]').first();
            await firstRow.click();

            const testIdAttr = await firstRow.getAttribute('data-testid');
            const shortHash = testIdAttr!.replace('commit-row-', '');
            await expect(page.getByTestId(`commit-files-${shortHash}`)).toBeVisible({ timeout: 5_000 });
            await expect(page.getByTestId('commit-files-loading')).toBeHidden({ timeout: 5_000 });

            // Click the first file entry
            await page.locator('[data-testid^="commit-file-"]').first().click();

            // Right panel should show per-file diff (via FileDiffPanel)
            await expect(page.getByTestId('file-diff-header')).toBeVisible({ timeout: 10_000 });
            await expect(page.getByTestId('file-diff-section')).toBeVisible();
            // Diff content or empty diff should appear (diff-loading should resolve)
            await expect(page.getByTestId('file-diff-loading')).toBeHidden({ timeout: 10_000 });
        } finally {
            safeRmSync(tmpDir);
        }
    });
});

// ================================================================
// Working-changes review
// ================================================================

test.describe('Git right-panel — working-changes review', () => {
    const fileRow = (section: any, fileName: string) =>
        section.locator('[data-testid^="working-tree-file-row-"]').filter({ hasText: fileName });

    test('clicking a working-tree file opens the working-changes review on that file', async ({ page, serverUrl }) => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-git-wfd-'));
        try {
            const repoDir = createDirtyWorkingTreeRepo(tmpDir);
            await navigateToGitTab(page, serverUrl, 'ws-wfd-1', 'wfd-repo', repoDir);

            await expect(page.getByTestId('working-tree')).toBeVisible({ timeout: 10_000 });
            await expect(page.getByTestId('working-changes-content')).toBeVisible({ timeout: 10_000 });

            // Click unstaged file (index.ts)
            const unstaged = page.getByTestId('working-tree-unstaged');
            const indexRow = fileRow(unstaged, 'index.ts');
            await expect(indexRow).toBeVisible();
            await indexRow.click();

            // Right panel shows the whole working-changes review, focused on the clicked file
            await expect(page.getByRole('group', { name: 'Review toolbar' })).toContainText('Uncommitted changes', { timeout: 10_000 });
            await expect(page.getByTestId('working-tree-file-diff')).toBeVisible({ timeout: 10_000 });
            await expect(page.getByTestId('working-tree-file-diff-header')).toContainText('index.ts');
            // Wait for diff to load
            await expect(page.getByTestId('working-tree-file-diff-loading')).toBeHidden({ timeout: 10_000 });
            // Should show diff content (the file was modified): the Monaco
            // editor by default, or the classic viewer on fallback.
            await expect(
                page.getByTestId('working-tree-file-diff-editor').or(page.getByTestId('working-tree-file-diff-content')),
            ).toBeVisible({ timeout: 5_000 });
        } finally {
            safeRmSync(tmpDir);
        }
    });
});

// ================================================================
// FileDiffPanel (branch-range source)
// ================================================================

test.describe('Git right-panel — FileDiffPanel (branch file)', () => {
    test('clicking a branch-change file opens FileDiffPanel', async ({ page, serverUrl }) => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-git-bfd-'));
        try {
            const repoDir = createFeatureBranchRepo(tmpDir);
            await navigateToGitTab(page, serverUrl, 'ws-bfd-1', 'bfd-repo', repoDir);

            await expect(page.getByTestId('branch-changes')).toBeVisible({ timeout: 10_000 });

            // Expand branch changes
            await page.getByTestId('branch-changes-header').click();
            await expect(page.getByTestId('branch-changes-files')).toBeVisible({ timeout: 5_000 });
            await expect(page.getByTestId('branch-changes-files-loading')).toBeHidden({ timeout: 5_000 });

            // Click a file row
            await page.getByTestId('branch-file-row-src/feature.ts').click();

            // Right panel should show FileDiffPanel
            await expect(page.getByTestId('file-diff-panel')).toBeVisible({ timeout: 10_000 });
            await expect(page.getByTestId('file-diff-header')).toBeVisible();
            await expect(page.getByTestId('file-diff-loading')).toBeHidden({ timeout: 10_000 });
        } finally {
            safeRmSync(tmpDir);
        }
    });
});

// ================================================================
// GitPanelHeader — refresh
// ================================================================

test.describe('Git right-panel — GitPanelHeader refresh', () => {
    test('refresh button triggers commit list reload', async ({ page, serverUrl }) => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-git-ref-'));
        try {
            const repoDir = createMultiCommitRepo(tmpDir);
            await navigateToGitTab(page, serverUrl, 'ws-ref-1', 'ref-repo', repoDir);

            await expect(page.getByTestId('commit-list-loading')).toBeHidden({ timeout: 10_000 });

            // Verify initial commit count
            const rows = page.locator('[data-testid^="commit-row-"]');
            await expect(rows).toHaveCount(3, { timeout: 10_000 });

            // Verify refresh button is visible
            await expect(page.getByTestId('git-refresh-btn')).toBeVisible();

            // Click refresh and wait for the commits endpoint to be called
            const [refreshResp] = await Promise.all([
                page.waitForResponse(resp =>
                    resp.url().includes('/rpc/coc.v1.GitService/ListCommits') && resp.status() === 200,
                ),
                page.getByTestId('git-refresh-btn').click(),
            ]);

            // After refresh, commits should still be present (data unchanged)
            await expect(rows).toHaveCount(3, { timeout: 10_000 });
        } finally {
            safeRmSync(tmpDir);
        }
    });
});

// ================================================================
// CommitDetail — commit info header (full-commit view)
// ================================================================

test.describe('Git right-panel — CommitDetail commit info header', () => {
    test('selecting a commit row shows commit info header with metadata', async ({ page, serverUrl }) => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-git-cih-'));
        try {
            const repoDir = createMultiCommitRepo(tmpDir);
            await navigateToGitTab(page, serverUrl, 'ws-cih-1', 'cih-repo', repoDir);

            await expect(page.getByTestId('commit-list-loading')).toBeHidden({ timeout: 10_000 });

            // Click a commit row (selects it, triggers full-commit detail view)
            const firstRow = page.locator('[data-testid^="commit-row-"]').first();
            await firstRow.click();

            await expect(page.getByTestId('commit-detail')).toBeVisible({ timeout: 10_000 });
            const summary = page.getByTestId('commit-info-summary');
            await expect(summary).toBeVisible();
            await expect(summary).toContainText('fix: update index');
            await expect(summary).toHaveAttribute('aria-expanded', 'false');
            await expect(page.getByTestId('commit-info-header')).toBeHidden();
            await summary.click();

            // Verify commit info header metadata
            await expect(page.getByTestId('commit-info-header')).toBeVisible({ timeout: 5_000 });
            await expect(page.getByTestId('commit-info-subject')).toContainText('fix: update index');
            await expect(page.getByTestId('commit-info-author')).toContainText('test');
            await expect(page.getByTestId('commit-info-date')).toBeVisible();
            await expect(page.getByTestId('commit-info-hash')).toBeVisible();
            await page.getByTestId('commit-info-collapse-btn').click();
            await expect(summary).toBeVisible();
            await expect(page.getByTestId('commit-info-header')).toBeHidden();
        } finally {
            safeRmSync(tmpDir);
        }
    });
});

// ================================================================
// CommitDetail — Copy hash button feedback
// ================================================================

test.describe('Git right-panel — Copy hash feedback', () => {
    test('copy hash button shows Copied! feedback', async ({ page, serverUrl }) => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-git-cph-'));
        try {
            const repoDir = createMultiCommitRepo(tmpDir);
            await navigateToGitTab(page, serverUrl, 'ws-cph-1', 'cph-repo', repoDir);

            await expect(page.getByTestId('commit-list-loading')).toBeHidden({ timeout: 10_000 });

            // Click first commit to show detail
            await page.locator('[data-testid^="commit-row-"]').first().click();
            await page.getByTestId('commit-info-summary').click();
            await expect(page.getByTestId('commit-info-header')).toBeVisible({ timeout: 5_000 });

            const hash = execFileSync('git', ['rev-parse', 'HEAD'], {
                cwd: repoDir,
                encoding: 'utf8',
            }).trim();
            await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
            const copyBtn = page.getByTestId('commit-info-copy-hash');
            await expect(copyBtn).toHaveAccessibleName('Copy commit hash');
            await expect(copyBtn).toHaveText(hash.slice(0, 8));
            await copyBtn.click();

            await expect(copyBtn).toHaveAccessibleName('Copied!', { timeout: 3_000 });
            await expect(copyBtn.getByRole('status')).toHaveText('Copied!');
            await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(hash);

            await expect(copyBtn).toHaveAccessibleName('Copy commit hash', { timeout: 5_000 });
            await expect(copyBtn).toHaveText(hash.slice(0, 8));
            await expect(copyBtn.getByRole('status')).toHaveCount(0);
        } finally {
            safeRmSync(tmpDir);
        }
    });
});

// ================================================================
// Deep link — per-file CommitDetail on page load
// ================================================================

test.describe('Git right-panel — Deep link', () => {
    test('coc://git address resolves to per-file CommitDetail and survives a reload', async ({ page, serverUrl }) => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-git-dl-'));
        try {
            const repoDir = createMultiCommitRepo(tmpDir);
            const wsId = 'ws-dl-1';
            await navigateToGitTab(page, serverUrl, wsId, 'dl-repo', repoDir);

            // Get the latest commit hash
            const { execSync } = require('child_process');
            const hash = execSync('git rev-parse HEAD', { cwd: repoDir, encoding: 'utf-8' }).trim();
            const filePath = 'src/index.ts';

            await openCocAddress(page, gitCommitAddress(hash, filePath));

            // Per-file diff view should load directly (via FileDiffPanel)
            await expect(page.getByTestId('file-diff-header')).toBeVisible({ timeout: 15_000 });
            await expect(page.getByTestId('file-diff-section')).toBeVisible();
            await expect(page.getByTestId('file-diff-loading')).toBeHidden({ timeout: 10_000 });

            // The Git page keeps its address, so a reload restores the same file.
            await page.reload();
            await expect(page.getByTestId('file-diff-header')).toBeVisible({ timeout: 15_000 });
            await expect(page.getByTestId('file-diff-loading')).toBeHidden({ timeout: 10_000 });
        } finally {
            safeRmSync(tmpDir);
        }
    });
});
