/**
 * Admin Config, Display Settings, Chat Settings & Restart E2E Tests
 *
 * Covers the per-card save model: Task limits card (load, save, validation,
 * error state), Suggestions & questions card (intent toggle, tool compactness, follow-up
 * save, count validation), Code & tools card (terminal toggle), and the
 * Server Restart flow.
 */

import type { Page, Route } from '@playwright/test';
import { test, expect } from './fixtures/server-fixture';

// ================================================================
// Helpers
// ================================================================

/** A reply in the Admin panel's config view shape ({ resolved, sources, configFilePath } or { error }). */
type ConfigReply = { status: number; contentType?: string; body: string };
type ConfigRoute = { fulfill(reply: ConfigReply): Promise<void>; continue(): Promise<void> };
type ConfigRequest = { method(): 'GET' | 'PUT' };

const SOURCE_ENUM: Record<string, string> = {
    default: 'SETTING_SOURCE_DEFAULT',
    file: 'SETTING_SOURCE_FILE',
    runtime: 'SETTING_SOURCE_RUNTIME',
};

/** Is this the panel's server-config write (SettingService.UpdateSettings at SERVER scope)? */
function isServerConfigUpdate(req: import('@playwright/test').Request): boolean {
    return req.url().includes('/rpc/coc.v1.SettingService/UpdateSettings')
        && JSON.parse(req.postData() ?? '{}').scope?.kind === 'SETTING_SCOPE_KIND_SERVER';
}

/**
 * Fakes the server config the Admin panel reads and writes. `handler` sees a
 * GET (SettingService.GetSettings) or PUT (UpdateSettings) at SERVER scope and
 * answers in the panel's view shape; this turns the answer into Connect JSON.
 * The reply's `configFilePath` is laid over ServerService.GetServer.
 */
async function routeServerConfig(
    page: Page,
    handler: (route: ConfigRoute, req: ConfigRequest) => unknown,
): Promise<void> {
    const adapt = (route: Route): ConfigRoute => ({
        fulfill: async ({ status, body }) => {
            const reply = JSON.parse(body);
            if (status !== 200) {
                return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ code: 'internal', message: reply.error ?? 'error' }) });
            }
            const sources = Object.fromEntries(Object.entries(reply.sources ?? {}).map(([k, v]) => [k, SOURCE_ENUM[String(v)]]));
            return route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({ values: reply.resolved ?? {}, sources, defaults: {}, revision: '1' }),
            });
        },
        continue: () => route.continue(),
    });
    await page.route('**/rpc/coc.v1.SettingService/*', async (route, req) => {
        const method = req.url().split('/').pop();
        const call = JSON.parse(req.postData() ?? '{}');
        if (call.scope?.kind !== 'SETTING_SCOPE_KIND_SERVER' || (method !== 'GetSettings' && method !== 'UpdateSettings')) {
            return route.continue();
        }
        return handler(adapt(route), { method: () => (method === 'GetSettings' ? 'GET' : 'PUT') });
    });
    await page.route('**/rpc/coc.v1.ServerService/GetServer', async route => {
        let reply: ConfigReply | undefined;
        await handler({ fulfill: async r => { reply = r; }, continue: async () => {} }, { method: () => 'GET' });
        const configFilePath = reply?.status === 200 ? JSON.parse(reply.body).configFilePath : undefined;
        if (!configFilePath) {return route.continue();}
        const real = await (await route.fetch()).json();
        return route.fulfill({ json: { ...real, server: { ...real.server, configFilePath } } });
    });
}

// The GetServer route forwards to the real server with route.fetch(); one still
// in flight when a test ends would fail the shard outside any test. Drop the
// routes and ignore their late errors in teardown.
test.afterEach(async ({ page }) => {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
});

const MOCK_CONFIG_RESPONSE = {
    resolved: {
        model: 'gpt-4',
        parallel: 2,
        timeout: 3600,
        idleTimeout: 900,
        output: 'json',
        showReportIntent: false,
        toolCompactness: 1,
        approvePermissions: false,
        mcpConfig: false,
        persist: true,
        serve: { port: 4000, host: '127.0.0.1', dataDir: '/tmp/coc' },
        chat: { followUpSuggestions: { enabled: true, count: 3 } },
    },
    sources: {
        model: 'file',
        parallel: 'default',
        timeout: 'default',
        idleTimeout: 'file',
        output: 'file',
        showReportIntent: 'default',
        toolCompactness: 'default',
    },
    configFilePath: '/tmp/.coc/config.yaml',
};

/** Navigate to the admin page and wait for content to load. */
async function navigateToAdmin(page: import('@playwright/test').Page, serverUrl: string): Promise<void> {
    await page.goto(serverUrl);
    await page.click('#admin-toggle');
    await expect(page.locator('#view-admin')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('#admin-page-content')).not.toBeEmpty({ timeout: 5000 });
}

/** Open one of the settings pages. Admin opens on `appearance`. */
async function gotoSettingsSubTab(
    page: import('@playwright/test').Page,
    sub: 'ai' | 'chat' | 'appearance' | 'features' | 'integrations',
): Promise<void> {
    const tab = page.locator(`[data-testid="settings-subtab-${sub}"]`);
    await expect(tab).toBeVisible({ timeout: 5000 });
    await tab.click();
}

// ================================================================
// Configuration Section
// ================================================================

test.describe('Admin: Configuration section', () => {

    test('config section loads and displays resolved values', async ({ page, serverUrl }) => {
        // Intercept config request to return controlled data
        await routeServerConfig(page, (route, req) => {
            if (req.method() === 'GET') {
                return route.fulfill({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify(MOCK_CONFIG_RESPONSE),
                });
            }
            return route.continue();
        });

        await navigateToAdmin(page, serverUrl);

        await gotoSettingsSubTab(page, 'ai');

        // Config form should be populated from resolved values
        await expect(page.locator('#admin-config-parallel')).toHaveValue('2', { timeout: 5000 });
        await expect(page.locator('#admin-config-timeout')).toHaveValue('3600');
        await expect(page.locator('#admin-config-idle-timeout')).toHaveValue('900');

        // configFilePath is on the Server tab
        await page.click('[data-testid="admin-tab-server"]');
        await expect(page.locator('#admin-page-content')).toContainText('/tmp/.coc/config.yaml');
    });

    test('config save sends PUT and shows success toast', async ({ page, serverUrl }) => {
        await routeServerConfig(page, (route, req) => {
            if (req.method() === 'GET') {
                return route.fulfill({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify(MOCK_CONFIG_RESPONSE),
                });
            }
            if (req.method() === 'PUT') {
                return route.fulfill({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify(MOCK_CONFIG_RESPONSE),
                });
            }
            return route.continue();
        });

        await navigateToAdmin(page, serverUrl);
        await gotoSettingsSubTab(page, 'ai');
        await expect(page.locator('#admin-config-parallel')).toHaveValue('2', { timeout: 5000 });

        // Change a value to make the Task limits card dirty
        await page.fill('#admin-config-parallel', '4');

        // Intercept the PUT request to verify payload
        const putPromise = page.waitForRequest(req =>
            isServerConfigUpdate(req),
        );

        await page.click('[data-testid="settings-ai-execution-save"]');

        const putReq = await putPromise;
        const body = JSON.parse(putReq.postData() ?? '{}').values;
        expect(body.parallel).toBe(4);
        // Values with no control on the page are left alone.
        expect(body).not.toHaveProperty('output');
        expect(body).not.toHaveProperty('model');

        // Toast should appear
        await expect(page.locator('.toast-success')).toBeVisible({ timeout: 5000 });
        await expect(page.locator('.toast-success')).toContainText('Settings saved');
    });

    test('config save validation rejects parallelism less than 1', async ({ page, serverUrl }) => {
        await routeServerConfig(page, (route, req) => {
            if (req.method() === 'GET') {
                return route.fulfill({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify(MOCK_CONFIG_RESPONSE),
                });
            }
            return route.continue();
        });

        await navigateToAdmin(page, serverUrl);
        await gotoSettingsSubTab(page, 'ai');
        await expect(page.locator('#admin-config-parallel')).toHaveValue('2', { timeout: 5000 });

        // Set invalid parallel value
        await page.fill('#admin-config-parallel', '0');
        await page.click('[data-testid="settings-ai-execution-save"]');

        // Error toast should appear with validation message
        await expect(page.locator('.toast-error')).toBeVisible({ timeout: 5000 });
        await expect(page.locator('.toast-error')).toContainText('Parallelism must be at least 1');
    });

    test('config save validation rejects negative timeout', async ({ page, serverUrl }) => {
        await routeServerConfig(page, (route, req) => {
            if (req.method() === 'GET') {
                return route.fulfill({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify(MOCK_CONFIG_RESPONSE),
                });
            }
            return route.continue();
        });

        await navigateToAdmin(page, serverUrl);
        await gotoSettingsSubTab(page, 'ai');
        await expect(page.locator('#admin-config-parallel')).toHaveValue('2', { timeout: 5000 });

        // Set invalid timeout value (-5)
        await page.locator('[data-testid="settings-ai-execution"] summary').click();
        await page.fill('#admin-config-timeout', '-5');
        await page.click('[data-testid="settings-ai-execution-save"]');

        // Error toast should appear
        await expect(page.locator('.toast-error')).toBeVisible({ timeout: 5000 });
        await expect(page.locator('.toast-error')).toContainText('Timeout must be a positive integer');
    });

    test('config load failure shows error in Configuration card', async ({ page, serverUrl }) => {
        // Return 500 from config endpoint
        await routeServerConfig(page, route =>
            route.fulfill({
                status: 500,
                contentType: 'application/json',
                body: JSON.stringify({ error: 'Internal Server Error' }),
            }),
        );

        await navigateToAdmin(page, serverUrl);

        await gotoSettingsSubTab(page, 'ai');
        // Config error element should be visible
        await expect(page.locator('[data-testid="admin-config-error"]')).toBeVisible({ timeout: 5000 });
        await expect(page.locator('[data-testid="admin-config-error"]')).toContainText('Failed to load configuration');
    });
});

// ================================================================
// Display Settings
// ================================================================

test.describe('Admin: Display settings', () => {

    test('toggle show intent announcements sends PUT via card save', async ({ page, serverUrl }) => {
        await routeServerConfig(page, (route, req) => {
            if (req.method() === 'GET') {
                return route.fulfill({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify(MOCK_CONFIG_RESPONSE),
                });
            }
            if (req.method() === 'PUT') {
                return route.fulfill({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify(MOCK_CONFIG_RESPONSE),
                });
            }
            return route.continue();
        });

        await navigateToAdmin(page, serverUrl);
        await gotoSettingsSubTab(page, 'appearance');
        // The AdminToggle input is sr-only (opacity:0, width:0, height:0), so
        // toBeVisible() reports it as hidden and Playwright also refuses to
        // click it because it has zero size. Use a direct DOM .click() on the
        // checkbox instead.
        await expect(page.locator('[data-testid="toggle-show-report-intent"]')).toBeAttached({ timeout: 5000 });
        await page.locator('[data-testid="toggle-show-report-intent"]').evaluate((el) => (el as HTMLInputElement).click());

        // Intercept PUT and click per-card save
        const putPromise = page.waitForRequest(req =>
            isServerConfigUpdate(req),
        );
        await page.click('[data-testid="settings-appearance-save"]');

        const putReq = await putPromise;
        const body = JSON.parse(putReq.postData() ?? '{}').values;
        expect(typeof body.showReportIntent).toBe('boolean');

        // Toast 'Settings saved'
        await expect(page.locator('.toast-success')).toBeVisible({ timeout: 5000 });
        await expect(page.locator('.toast-success')).toContainText('Settings saved');
    });

    test('tool compactness Minimal button sends PUT via card save', async ({ page, serverUrl }) => {
        await routeServerConfig(page, (route, req) => {
            if (req.method() === 'GET') {
                return route.fulfill({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify(MOCK_CONFIG_RESPONSE),
                });
            }
            if (req.method() === 'PUT') {
                return route.fulfill({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify(MOCK_CONFIG_RESPONSE),
                });
            }
            return route.continue();
        });

        await navigateToAdmin(page, serverUrl);
        await gotoSettingsSubTab(page, 'appearance');
        await expect(page.locator('[data-testid="tool-compactness-minimal"]')).toBeVisible({ timeout: 5000 });

        await page.locator('[data-testid="tool-compactness-minimal"]').click();

        // Click per-card save to persist the change
        const putPromise = page.waitForRequest(req =>
            isServerConfigUpdate(req),
        );
        await page.click('[data-testid="settings-appearance-save"]');

        const putReq = await putPromise;
        const body = JSON.parse(putReq.postData() ?? '{}').values;
        expect(body.toolCompactness).toBe(2);

        await expect(page.locator('.toast-success')).toBeVisible({ timeout: 5000 });
        await expect(page.locator('.toast-success')).toContainText('Settings saved');
    });

    test('feature toggles send PUT via their tab card save', async ({ page, serverUrl }) => {
        await routeServerConfig(page, (route, req) => {
            if (req.method() === 'GET') {
                return route.fulfill({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify({
                        ...MOCK_CONFIG_RESPONSE,
                        resolved: { ...MOCK_CONFIG_RESPONSE.resolved, terminal: { enabled: false } },
                    }),
                });
            }
            if (req.method() === 'PUT') {
                return route.fulfill({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify(MOCK_CONFIG_RESPONSE),
                });
            }
            return route.continue();
        });

        await navigateToAdmin(page, serverUrl);
        await gotoSettingsSubTab(page, 'features');
        // sr-only checkbox — toggle via direct DOM click() to bypass viewport
        // and visibility checks.
        await expect(page.locator('[data-testid="toggle-terminal-enabled"]')).toBeAttached({ timeout: 5000 });
        await page.locator('[data-testid="toggle-terminal-enabled"]').evaluate((el) => (el as HTMLInputElement).click());

        const featuresPutPromise = page.waitForRequest(req =>
            isServerConfigUpdate(req),
        );
        await page.click('[data-testid="settings-features-save"]');

        const featuresBody = JSON.parse((await featuresPutPromise).postData() ?? '{}').values;
        expect(typeof featuresBody['terminal.enabled']).toBe('boolean');

        // Toast 'Settings saved'
        await expect(page.locator('.toast-success').last()).toBeVisible({ timeout: 5000 });
        await expect(page.locator('.toast-success').last()).toContainText('Settings saved');
    });
});

// ================================================================
// Chat Settings
// ================================================================

test.describe('Admin: Chat settings', () => {

    test('orchestrator compaction threshold has a default and saves a custom value', async ({ page, serverUrl }) => {
        await routeServerConfig(page, route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(MOCK_CONFIG_RESPONSE) }));
        await navigateToAdmin(page, serverUrl);
        await gotoSettingsSubTab(page, 'chat');
        const input = page.getByTestId('input-orchestrator-thread-auto-compact-tokens');
        await page.locator('[data-testid="chat-advanced"] > summary').click();
        await expect(input).toHaveValue('500000');
        await expect(page.getByText('Orchestrator thread auto-compaction threshold (tokens)', { exact: true })).toBeVisible();
        await input.fill('350000');
        const saving = page.waitForRequest(isServerConfigUpdate);
        await page.getByTestId('settings-tab-features-chat-save').click();
        const request = await saving;
        expect(JSON.parse(request.postData() ?? '{}').values['chat.orchestratorThreadAutoCompactTokens']).toBe(350000);
    });

    test('chat settings save sends PUT and shows toast', async ({ page, serverUrl }) => {
        await routeServerConfig(page, (route, req) => {
            if (req.method() === 'GET') {
                return route.fulfill({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify(MOCK_CONFIG_RESPONSE),
                });
            }
            if (req.method() === 'PUT') {
                return route.fulfill({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify(MOCK_CONFIG_RESPONSE),
                });
            }
            return route.continue();
        });

        await navigateToAdmin(page, serverUrl);
        await gotoSettingsSubTab(page, 'chat');
        await expect(page.locator('[data-testid="input-chat-followup-count"]')).toHaveValue('3', { timeout: 5000 });

        await page.fill('[data-testid="input-chat-followup-count"]', '5');

        const putPromise = page.waitForRequest(req =>
            isServerConfigUpdate(req),
        );

        await page.click('[data-testid="settings-chat-save"]');

        const putReq = await putPromise;
        const body = JSON.parse(putReq.postData() ?? '{}').values;
        expect(body['chat.followUpSuggestions.count']).toBe(5);

        await expect(page.locator('.toast-success')).toBeVisible({ timeout: 5000 });
        await expect(page.locator('.toast-success')).toContainText('Settings saved');
    });

    test('chat count validation rejects out-of-range value', async ({ page, serverUrl }) => {
        await routeServerConfig(page, (route, req) => {
            if (req.method() === 'GET') {
                return route.fulfill({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify(MOCK_CONFIG_RESPONSE),
                });
            }
            return route.continue();
        });

        await navigateToAdmin(page, serverUrl);
        await gotoSettingsSubTab(page, 'chat');
        await expect(page.locator('[data-testid="input-chat-followup-count"]')).toHaveValue('3', { timeout: 5000 });

        // Set invalid count (0)
        await page.fill('[data-testid="input-chat-followup-count"]', '0');
        await page.click('[data-testid="settings-chat-save"]');

        await expect(page.locator('.toast-error')).toBeVisible({ timeout: 5000 });
        await expect(page.locator('.toast-error')).toContainText('Follow-up count must be an integer between 1 and 5');
    });
});

// ================================================================
// Server Restart
// ================================================================

test.describe('Admin: Server restart', () => {

    test('restart button sends POST and shows restarting status', async ({ page, serverUrl }) => {
        await routeServerConfig(page, (route, req) => {
            if (req.method() === 'GET') {
                return route.fulfill({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify(MOCK_CONFIG_RESPONSE),
                });
            }
            return route.continue();
        });

        // Mock the restart endpoint
        await page.route('**/rpc/coc.v1.ServerService/RestartServer', route =>
            route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({ ok: true }),
            }),
        );

        // Mock stats to keep polling from reloading
        await page.route('**/rpc/coc.v1.ServerService/GetServer', route => !route.request().postData()?.includes('dataStats')
            ? route.continue()
            : route.fulfill({
                status: 503,
                contentType: 'application/json',
                body: JSON.stringify({ error: 'restarting' }),
            }),
        );

        await navigateToAdmin(page, serverUrl);
        await page.click('[data-testid="admin-tab-server"]');

        const restartPromise = page.waitForRequest(req =>
            req.url().includes('/rpc/coc.v1.ServerService/RestartServer') && req.method() === 'POST',
        );

        await page.click('#admin-restart-btn');

        await restartPromise;

        // Status should show 'Server is restarting'
        await expect(page.locator('#admin-restart-status')).toContainText('restarting', { timeout: 5000 });
    });

    test('restart failure shows error status', async ({ page, serverUrl }) => {
        await routeServerConfig(page, (route, req) => {
            if (req.method() === 'GET') {
                return route.fulfill({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify(MOCK_CONFIG_RESPONSE),
                });
            }
            return route.continue();
        });

        // Mock restart endpoint to fail
        await page.route('**/rpc/coc.v1.ServerService/RestartServer', route =>
            route.fulfill({
                status: 503,
                contentType: 'application/json',
                body: JSON.stringify({ error: 'Service Unavailable' }),
            }),
        );

        await navigateToAdmin(page, serverUrl);
        await page.click('[data-testid="admin-tab-server"]');

        await page.click('#admin-restart-btn');

        // Status should show failure message
        await expect(page.locator('#admin-restart-status')).toContainText('Restart failed', { timeout: 5000 });

        // Button should be re-enabled
        await expect(page.locator('#admin-restart-btn')).not.toBeDisabled({ timeout: 5000 });
    });
});
