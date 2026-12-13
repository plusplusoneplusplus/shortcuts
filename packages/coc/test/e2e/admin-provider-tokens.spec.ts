/**
 * Tests the ProviderTokensSection component rendered inside the AdminPanel.
 * All provider API calls are intercepted so no real provider config is needed.
 *
 * Scenarios covered:
 *  - No GitHub token field (GitHub accounts live in Settings > Accounts)
 *  - ADO section has no PAT input (removed); org URL can be saved
 */

import { test, expect } from './fixtures/server-fixture';

// ================================================================
// Helpers
// ================================================================

/** Navigate to admin page, open Configure, then switch to the Providers subtab. */
async function navigateToAdmin(page: import('@playwright/test').Page, serverUrl: string): Promise<void> {
    await page.goto(serverUrl);
    await page.click('#admin-toggle');
    await expect(page.locator('#view-admin')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('#admin-page-content')).not.toBeEmpty({ timeout: 5000 });
    await page.click('[data-testid="settings-subtab-providers"]');
    await expect(page.locator('[data-testid="settings-providers"]')).toBeVisible({ timeout: 5000 });
}

/** Intercept GET /api/providers/config to return the given providers shape,
 *  and PUT /api/providers/config to return 204, in a single route handler. */
async function mockProviders(
    page: import('@playwright/test').Page,
    providers: Record<string, unknown>,
): Promise<void> {
    await page.route('**/api/providers/config', (route, req) => {
        if (req.method() === 'GET') {
            return route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({ providers }),
            });
        }
        if (req.method() === 'PUT') {
            return route.fulfill({ status: 204, body: '' });
        }
        return route.continue();
    });
}

/** Intercept GET /api/providers/config to return the given providers shape. */
async function mockGetProviders(
    page: import('@playwright/test').Page,
    providers: Record<string, unknown>,
): Promise<void> {
    await page.route('**/api/providers/config', (route, req) => {
        if (req.method() === 'GET') {
            return route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({ providers }),
            });
        }
        return route.continue();
    });
}

// ================================================================
// Tests
// ================================================================

test.describe('Admin: Provider Tokens section', () => {

    // ----------------------------------------------------------------
    // TC1: GitHub tokens moved to Settings > Accounts; only ADO + Tavily remain
    // ----------------------------------------------------------------

    test('provider tokens section renders without a GitHub token field', async ({ page, serverUrl }) => {
        await mockGetProviders(page, {});
        await navigateToAdmin(page, serverUrl);

        await expect(page.locator('[data-testid="provider-tokens-section-inner"]')).toBeVisible({ timeout: 5000 });
        await expect(page.locator('[data-testid="ado-subsection"]')).toBeVisible();
        await expect(page.locator('[data-testid="github-subsection"]')).toHaveCount(0);
        await expect(page.locator('[data-testid="github-token-input"]')).toHaveCount(0);
    });

    // ----------------------------------------------------------------
    // TC6: ADO section has no PAT input (removed)
    // ----------------------------------------------------------------

    test('ADO section does not contain a PAT input', async ({ page, serverUrl }) => {
        await mockGetProviders(page, {});
        await navigateToAdmin(page, serverUrl);

        await expect(page.locator('[data-testid="ado-subsection"]')).toBeVisible({ timeout: 5000 });

        // PAT input must not exist
        await expect(page.locator('[data-testid="ado-token-input"]')).toHaveCount(0);
        await expect(page.locator('[data-testid="ado-toggle-visibility"]')).toHaveCount(0);

        // Org URL input must still exist
        await expect(page.locator('[data-testid="ado-org-url-input"]')).toBeVisible();
    });

    // ----------------------------------------------------------------
    // TC7: ADO org URL can be saved (only orgUrl in PUT body)
    // ----------------------------------------------------------------

    test('saving ADO org URL sends PUT with orgUrl only', async ({ page, serverUrl }) => {
        await mockProviders(page, {});
        await navigateToAdmin(page, serverUrl);

        await expect(page.locator('[data-testid="ado-subsection"]')).toBeVisible({ timeout: 5000 });

        const putPromise = page.waitForRequest(req =>
            req.url().includes('/api/providers/config') && req.method() === 'PUT',
        );

        await page.fill('[data-testid="ado-org-url-input"]', 'https://dev.azure.com/myorg');
        await page.click('[data-testid="ado-save-button"]');

        const putReq = await putPromise;
        const body = JSON.parse(putReq.postData() ?? '{}');
        expect(body).toEqual({ ado: { orgUrl: 'https://dev.azure.com/myorg' } });
        expect((body.ado as any).token).toBeUndefined();

        await expect(page.locator('[data-testid="ado-save-success"]')).toBeVisible({ timeout: 5000 });
    });

    // ----------------------------------------------------------------
    // TC8: ADO org URL pre-populated from saved config
    // ----------------------------------------------------------------

    test('ADO org URL is pre-filled from saved config', async ({ page, serverUrl }) => {
        await mockGetProviders(page, { ado: { orgUrl: 'https://dev.azure.com/saved-org' } });
        await navigateToAdmin(page, serverUrl);

        const input = page.locator('[data-testid="ado-org-url-input"]');
        await expect(input).toBeVisible({ timeout: 5000 });
        expect(await input.inputValue()).toBe('https://dev.azure.com/saved-org');
    });

    // ----------------------------------------------------------------
    // TC9: ADO save button disabled when org URL is empty
    // ----------------------------------------------------------------

    test('ADO save button is disabled when org URL is empty', async ({ page, serverUrl }) => {
        await mockGetProviders(page, {});
        await navigateToAdmin(page, serverUrl);

        await expect(page.locator('[data-testid="ado-subsection"]')).toBeVisible({ timeout: 5000 });
        await expect(page.locator('[data-testid="ado-save-button"]')).toBeDisabled();
    });

});
