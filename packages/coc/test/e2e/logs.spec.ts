/**
 * Tests the Logs tab: rendering, level filtering, search, and the history
 * endpoint (`logs-navigation.spec.ts` opens it). Log entries are injected
 * directly via captureEntry(), which hands them to the test's own coc-server.
 * That one's lines are in the log too, so the tests count the others.
 */

import type { Page } from '@playwright/test';
import { test, expect } from './fixtures/server-fixture';
import { WITHOUT_NODE } from './fixtures/without-node';

// Import captureEntry from the compiled server module.
// This is the same singleton used by the running test server.
const { captureEntry } = require('../../dist/server/index');

/** The rows of the injected entries, of every level or of one. */
function logRows(page: Page, level?: LogLevel) {
    return page.locator(`[data-testid="log-row"]${level ? `[data-level="${level}"]` : ''}`)
        .filter({ hasNot: page.locator('[title="coc-server"]') });
}

type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

/** A coc-server without Node logs only what it says itself, so nothing can be injected there. */
const needsInjected = () => test.skip(WITHOUT_NODE, 'no lines can be injected without Node');

function fakeEntry(overrides: {
    level?: LogLevel;
    msg?: string;
    component?: string;
    ts?: string;
} = {}) {
    return {
        ts: overrides.ts ?? new Date().toISOString(),
        level: overrides.level ?? 'info',
        msg: overrides.msg ?? 'test log entry',
        component: overrides.component,
    };
}

// ── Empty state ────────────────────────────────────────────────────────────

test.describe('Logs view — empty state', () => {
    test('shows empty state when no entry matches', async ({ page, serverUrl }) => {
        await page.goto(serverUrl + '/#logs');

        // coc-server's own lines, of its start.
        await expect(page.locator('[data-testid="log-row"]').first()).toBeVisible({ timeout: 8000 });
        await page.locator('[data-testid="log-search"]').fill('in no line');
        await expect(page.locator('[data-testid="log-empty-state"]')).toBeVisible({ timeout: 5000 });
    });
});

// ── Log rendering ──────────────────────────────────────────────────────────

test.describe('Logs view — rendering fake log data', () => {
    needsInjected();

    test('history entries are rendered in the log list', async ({ page, serverUrl }) => {
        // Inject log entries before navigating
        captureEntry(fakeEntry({ level: 'info', msg: 'Server started successfully', component: 'http' }));
        captureEntry(fakeEntry({ level: 'warn', msg: 'Queue depth is high', component: 'queue' }));
        captureEntry(fakeEntry({ level: 'error', msg: 'Token limit exceeded', component: 'ai-service' }));

        await page.goto(serverUrl + '/#logs');
        await expect(page.locator('[data-testid="logs-view"]')).toBeVisible({ timeout: 8000 });

        // Wait for SSE history event to populate
        await expect(logRows(page).first()).toBeVisible({ timeout: 8000 });

        const rows = logRows(page);
        await expect(rows).toHaveCount(3, { timeout: 5000 });
    });

    test('log entries show level badge', async ({ page, serverUrl }) => {
        captureEntry(fakeEntry({ level: 'error', msg: 'Critical failure' }));

        await page.goto(serverUrl + '/#logs');

        // Wait for log rows
        await expect(logRows(page, 'error')).toBeVisible({ timeout: 8000 });
        await expect(logRows(page, 'error')).toContainText('error');
        await expect(logRows(page, 'error')).toContainText('Critical failure');
    });

    test('each level badge has correct data-level attribute', async ({ page, serverUrl }) => {
        captureEntry(fakeEntry({ level: 'debug', msg: 'Debug entry' }));
        captureEntry(fakeEntry({ level: 'info', msg: 'Info entry' }));
        captureEntry(fakeEntry({ level: 'warn', msg: 'Warn entry' }));

        await page.goto(serverUrl + '/#logs');

        await expect(logRows(page, 'debug')).toBeVisible({ timeout: 8000 });
        await expect(logRows(page, 'info')).toBeVisible({ timeout: 5000 });
        await expect(logRows(page, 'warn')).toBeVisible({ timeout: 5000 });
    });
});

// ── Level filter ───────────────────────────────────────────────────────────

test.describe('Logs view — level filter', () => {
    needsInjected();

    test('filter button "Warn+" hides debug and info entries', async ({ page, serverUrl }) => {
        captureEntry(fakeEntry({ level: 'debug', msg: 'Debug message' }));
        captureEntry(fakeEntry({ level: 'info', msg: 'Info message' }));
        captureEntry(fakeEntry({ level: 'warn', msg: 'Warn message' }));
        captureEntry(fakeEntry({ level: 'error', msg: 'Error message' }));

        await page.goto(serverUrl + '/#logs');

        // Wait for rows
        await expect(logRows(page).first()).toBeVisible({ timeout: 8000 });
        await expect(logRows(page)).toHaveCount(4, { timeout: 5000 });

        // Click Warn+ filter
        await page.locator('[data-testid="level-filter-warn"]').click();

        // Only warn and error should be visible
        await expect(logRows(page)).toHaveCount(2, { timeout: 5000 });
        await expect(logRows(page, 'warn')).toBeVisible();
        await expect(logRows(page, 'error')).toBeVisible();
        await expect(logRows(page, 'debug')).not.toBeVisible();
        await expect(logRows(page, 'info')).not.toBeVisible();
    });

    test('filter button "Error+" shows only error entries', async ({ page, serverUrl }) => {
        captureEntry(fakeEntry({ level: 'info', msg: 'Normal info' }));
        captureEntry(fakeEntry({ level: 'error', msg: 'Something broke' }));

        await page.goto(serverUrl + '/#logs');
        await expect(logRows(page).first()).toBeVisible({ timeout: 8000 });

        await page.locator('[data-testid="level-filter-error"]').click();

        await expect(logRows(page)).toHaveCount(1, { timeout: 5000 });
        await expect(logRows(page).first()).toContainText('Something broke');
    });

    test('"All" filter resets to show all entries', async ({ page, serverUrl }) => {
        captureEntry(fakeEntry({ level: 'debug', msg: 'Debug log' }));
        captureEntry(fakeEntry({ level: 'error', msg: 'Error log' }));

        await page.goto(serverUrl + '/#logs');
        await expect(logRows(page).first()).toBeVisible({ timeout: 8000 });

        // Apply error filter first
        await page.locator('[data-testid="level-filter-error"]').click();
        await expect(logRows(page)).toHaveCount(1, { timeout: 5000 });

        // Reset with All
        await page.locator('[data-testid="level-filter-all"]').click();
        await expect(logRows(page)).toHaveCount(2, { timeout: 5000 });
    });
});

// ── Search ─────────────────────────────────────────────────────────────────

test.describe('Logs view — free-text search', () => {
    needsInjected();

    test('typing in search box filters log entries', async ({ page, serverUrl }) => {
        captureEntry(fakeEntry({ msg: 'Token limit exceeded for model GPT-4' }));
        captureEntry(fakeEntry({ msg: 'Handling incoming HTTP request' }));
        captureEntry(fakeEntry({ msg: 'Token refresh completed' }));

        await page.goto(serverUrl + '/#logs');
        await expect(logRows(page).first()).toBeVisible({ timeout: 8000 });
        await expect(logRows(page)).toHaveCount(3, { timeout: 5000 });

        // Search for "token"
        await page.locator('[data-testid="log-search"]').fill('token');

        // Only the two "token" entries should remain
        await expect(logRows(page)).toHaveCount(2, { timeout: 5000 });
    });

    test('clearing search shows all entries again', async ({ page, serverUrl }) => {
        captureEntry(fakeEntry({ msg: 'Alpha entry' }));
        captureEntry(fakeEntry({ msg: 'Beta entry' }));

        await page.goto(serverUrl + '/#logs');
        await expect(logRows(page).first()).toBeVisible({ timeout: 8000 });

        await page.locator('[data-testid="log-search"]').fill('alpha');
        await expect(logRows(page)).toHaveCount(1, { timeout: 5000 });

        await page.locator('[data-testid="log-search"]').clear();
        await expect(logRows(page)).toHaveCount(2, { timeout: 5000 });
    });
});

// ── Pause / Resume ─────────────────────────────────────────────────────────

test.describe('Logs view — pause / resume', () => {
    test('clicking Resume restores live label', async ({ page, serverUrl }) => {
        await page.goto(serverUrl + '/#logs');

        const pauseBtn = page.locator('[data-testid="pause-btn"]');
        await pauseBtn.click();
        await expect(pauseBtn).toContainText('Resume');
        await pauseBtn.click();
        await expect(pauseBtn).toContainText('Pause');
    });
});

// ── Clear ──────────────────────────────────────────────────────────────────

test.describe('Logs view — clear button', () => {
    needsInjected();

    test('clicking Clear removes all displayed log entries', async ({ page, serverUrl }) => {
        captureEntry(fakeEntry({ msg: 'Entry to clear A' }));
        captureEntry(fakeEntry({ msg: 'Entry to clear B' }));

        await page.goto(serverUrl + '/#logs');
        await expect(logRows(page).first()).toBeVisible({ timeout: 8000 });
        await expect(logRows(page)).toHaveCount(2, { timeout: 5000 });

        await page.locator('[data-testid="clear-btn"]').click();

        await expect(page.locator('[data-testid="log-empty-state"]')).toBeVisible({ timeout: 5000 });
        await expect(logRows(page)).toHaveCount(0);
    });
});
