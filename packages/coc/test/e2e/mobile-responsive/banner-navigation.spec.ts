import { expect, test } from '../fixtures/server-fixture';
import { seedWorkspace, updateServerSettings } from '../fixtures/seed';
import { MOBILE } from './viewports';

test.use({ viewport: MOBILE, hasTouch: true });

test.afterEach(async ({ page }) => {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
});

for (const language of ['en', 'zh-Hans']) {
    for (const banners of ['none', 'disk', 'disk-and-security', 'all'] as const) {
        test(`${language}: mobile navigation with ${banners}`, async ({ page, serverUrl }, testInfo) => {
            expect((await updateServerSettings(serverUrl, { 'features.projectsShell': false })).status).toBe(200);
            await page.addInitScript(lang => {
                Object.defineProperty(navigator, 'languages', { value: [lang] });
                Object.defineProperty(navigator, 'language', { value: lang });
            }, language);
            await page.route('**/rpc/coc.v1.SandboxService/GetSandboxCapacity', route => route.fulfill({
                json: banners === 'none' ? {} : {
                    diskWarningsEnabled: true,
                    diskWarningLowFree: true,
                    diskWarningHostName: banners === 'disk' ? 'test' : 'Test host with a long name',
                    freeBytesKnown: true,
                    freeBytes: '1073741824',
                },
            }));
            if (banners === 'disk-and-security' || banners === 'all') {
                await page.route('**/rpc/coc.v1.ServerService/GetServer', async route => {
                    const response = await route.fetch();
                    const body = await response.json();
                    await route.fulfill({ json: { ...body, server: {
                        ...body.server,
                        bindAddress: '0.0.0.0',
                        ...(banners === 'all' ? { dashboardBuild: 'new-dashboard-build' } : {}),
                    } } });
                });
            }
            for (let i = 0; i < 20; i++) {
                await seedWorkspace(serverUrl, `banner-repo-${i}`, `Banner repo ${String(i).padStart(2, '0')}`);
            }
            await page.goto(`${serverUrl}/#repos`);
            await expect(page.getByTestId('projects-shell')).toHaveCount(0);
            await expect(page.locator('[data-testid="mobile-scope-bar"]')).toBeVisible();
            await expect(page.locator('.repo-item')).toHaveCount(20);
            if (banners !== 'none') await expect(page.getByTestId('sandbox-disk-warning-free')).toBeVisible();
            if (banners === 'disk-and-security' || banners === 'all') await expect(page.getByTestId('security-banner')).toBeVisible();
            if (banners === 'all') await expect(page.getByTestId('server-update-banner')).toBeVisible();
            expect(await page.locator('html').getAttribute('lang')).toBe(language);
            await page.screenshot({ path: testInfo.outputPath('mobile-banner.png') });

            const admin = page.locator('#admin-toggle');
            await expect(admin).toBeVisible();
            expect(await admin.evaluate(element => {
                const rect = element.getBoundingClientRect();
                return element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
            })).toBe(true);
            const headerBox = await page.locator('header').first().boundingBox();
            const scopeBox = await page.getByTestId('mobile-scope-bar').boundingBox();
            expect(scopeBox!.y).toBeGreaterThanOrEqual(headerBox!.y + headerBox!.height);
            await admin.tap();
            await expect(page.locator('#admin-dialog')).toBeVisible();
            await page.keyboard.press('Escape');
            await expect(page.locator('#admin-dialog')).toHaveCount(0);

            await page.getByTestId('mobile-scope-more-btn').tap();
            await expect(page.getByTestId('mobile-scope-more-sheet')).toBeVisible();
            await page.keyboard.press('Escape');
            await expect(page.getByTestId('mobile-scope-more-sheet')).toHaveCount(0);

            const last = page.locator('.repo-item').last();
            await last.scrollIntoViewIfNeeded();
            const lastBox = await last.boundingBox();
            const pageBox = await page.locator('#view-repos').locator('..').boundingBox();
            expect(lastBox).not.toBeNull();
            expect(lastBox!.y + lastBox!.height).toBeLessThanOrEqual(MOBILE.height);
            expect(lastBox!.y + lastBox!.height).toBeLessThanOrEqual(pageBox!.y + pageBox!.height);

            if (banners === 'all') {
                await page.getByTestId('security-banner-ack').tap();
                await expect(page.getByTestId('security-banner')).toHaveCount(0);
                const newHeader = await page.locator('header').first().boundingBox();
                const newScope = await page.getByTestId('mobile-scope-bar').boundingBox();
                expect(newScope!.y).toBeGreaterThanOrEqual(newHeader!.y + newHeader!.height);
            }

            await page.goto(`${serverUrl}/#reports`);
            const nav = page.getByTestId('bottom-nav');
            await expect(nav).toBeVisible();
            const logs = nav.locator('[data-tab="logs"]');
            expect(await logs.evaluate(element => {
                const rect = element.getBoundingClientRect();
                return element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
            })).toBe(true);
            await logs.tap();
            await expect(page.locator('#view-logs')).toBeVisible();
        });
    }
}
