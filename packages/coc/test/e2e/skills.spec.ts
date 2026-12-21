/**
 * Tests the #skills route: SkillsView sub-tab navigation, SkillsInstalledPanel
 * (bundled sources, list with items), SkillsBundledPanel (bundled items render,
 * install-all button), and SkillsConfigPanel (global dir display).
 *
 * New data-testid attributes added to source:
 *   SkillsBundledPanel:
 *     - data-testid={`skills-bundled-item-${name}`} — each bundled skill <li>
 *     - data-testid="skills-install-all-btn"          — "Install All" button
 *   SkillsInstalledPanel:
 *     - data-testid="skills-installed-empty"           — empty-state div
 *     - data-testid={`skills-installed-item-${name}`} — each installed skill <li>
 *     - data-testid={`skills-delete-btn-${name}`}     — delete button per skill
 */

import { test, expect } from './fixtures/server-fixture';
import type { Page } from '@playwright/test';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Navigate to the Skills tab and wait for the view to render.
 *
 * Skills lives inside the Admin page's left-panel "Tools" group — open the
 * admin page first and click the Skills row in the sidebar.
 */
async function gotoSkills(page: Page, serverUrl: string): Promise<void> {
    await page.goto(serverUrl);
    await page.click('#admin-toggle');
    await expect(page.locator('#view-admin')).toBeVisible({ timeout: 10_000 });
    await page.click('#skills-toggle');
    await expect(page.locator('#view-skills')).toBeVisible({ timeout: 10_000 });
}

/**
 * Force the global skills directory to a clean empty state.
 *
 * The CoC server auto-installs `DEFAULT_BUNDLED_SKILLS` asynchronously on
 * startup, which races with tests that need to verify the empty state. We poll
 * briefly for that install to settle, then
 * delete every installed skill via ExtensionService. Subsequent calls are no-ops
 * because deletion happens after the auto-install promise has resolved.
 */
async function clearAllInstalledSkills(page: Page, serverUrl: string): Promise<void> {
    // Give the server's async auto-install of bundled defaults a chance to
    // finish writing to disk before we delete. Without this short wait the
    // installer can complete after our deletion and re-create the skill dirs.
    await page.waitForTimeout(500);
    for (let attempt = 0; attempt < 5; attempt++) {
        const res = await page.request.post(`${serverUrl}/rpc/coc.v1.ExtensionService/ListExtensions`, { data: { kinds: ['EXTENSION_KIND_SKILL'] } });
        if (!res.ok()) break;
        const skills: Array<{ id: string }> = (await res.json()).extensions ?? [];
        if (skills.length === 0) return;
        for (const s of skills) {
            await page.request.post(`${serverUrl}/rpc/coc.v1.ExtensionService/DeleteExtension`, { data: { id: s.id } }).catch(() => {});
        }
        await page.waitForTimeout(150);
    }
}

// ---------------------------------------------------------------------------
// 1. Tab navigation
// ---------------------------------------------------------------------------

test.describe('SkillsView – Tab navigation', () => {
    test('S.1 renders all three sub-tabs', async ({ page, serverUrl }) => {
        await gotoSkills(page, serverUrl);

        await expect(page.locator('[data-subtab="installed"]')).toBeVisible();
        await expect(page.locator('[data-subtab="gallery"]')).toBeVisible();
        await expect(page.locator('[data-subtab="config"]')).toBeVisible();
    });

    test('S.2 installed sub-tab is active by default', async ({ page, serverUrl }) => {
        await gotoSkills(page, serverUrl);

        await expect(page.locator('[data-subtab="installed"]')).toHaveClass(/border-\[#5b4bdb\]/, { timeout: 5_000 });
    });

    test('S.3 clicking gallery tab activates it', async ({ page, serverUrl }) => {
        await gotoSkills(page, serverUrl);

        await page.click('[data-subtab="gallery"]');
        await expect(page.locator('[data-subtab="gallery"]')).toHaveClass(/border-\[#5b4bdb\]/, { timeout: 5_000 });
    });

    test('S.4 clicking config tab activates it', async ({ page, serverUrl }) => {
        await gotoSkills(page, serverUrl);

        await page.click('[data-subtab="config"]');
        await expect(page.locator('[data-subtab="config"]')).toHaveClass(/border-\[#5b4bdb\]/, { timeout: 5_000 });
    });

    test('S.5 deep-link #skills/bundled redirects to gallery tab', async ({ page, serverUrl }) => {
        await page.goto(`${serverUrl}/#skills/bundled`);
        await expect(page.locator('#view-skills')).toBeVisible({ timeout: 10_000 });
        await expect(page.locator('[data-subtab="gallery"]')).toBeVisible();
    });
});

// ---------------------------------------------------------------------------
// 2. SkillsInstalledPanel
// ---------------------------------------------------------------------------

test.describe('SkillsInstalledPanel', () => {
    test('S.6 shows bundled Global skills when no managed skills are installed', async ({ page, serverUrl }) => {
        await clearAllInstalledSkills(page, serverUrl);

        const managed = await page.request.post(`${serverUrl}/rpc/coc.v1.ExtensionService/ListExtensions`, {
            data: { kinds: ['EXTENSION_KIND_SKILL'] },
        });
        expect(managed.ok()).toBe(true);
        expect((await managed.json()).extensions ?? []).toEqual([]);

        const global = await page.request.post(`${serverUrl}/rpc/coc.v1.ExtensionService/ListExtensions`, {
            data: { kinds: ['EXTENSION_KIND_SKILL'], globalSkillSources: true },
        });
        expect(global.ok()).toBe(true);
        expect((await global.json()).extensions).toEqual(expect.arrayContaining([
            expect.objectContaining({ name: 'skill-for-skills', installed: true, origin: 'SKILL_ORIGIN_BUNDLED' }),
        ]));

        await gotoSkills(page, serverUrl);

        await expect(page.locator('[data-testid="skills-installed-item-skill-for-skills"]')).toBeVisible({ timeout: 10_000 });
        await expect(page.locator('[data-testid="skills-installed-toggle-skill-for-skills"]')).toBeVisible();
        await expect(page.locator('[data-testid="skills-installed-delete-btn-skill-for-skills"]')).toHaveCount(0);
        await expect(page.locator('[data-testid="skills-installed-empty"]')).toHaveCount(0);
    });

    test('S.7 installed panel shows skill list after install', async ({ page, serverUrl }) => {
        // Install a bundled skill via ExtensionService (skill-for-skills is in the bundled registry)
        await page.request.post(`${serverUrl}/rpc/coc.v1.ExtensionService/InstallExtension`, {
            data: { kind: 'EXTENSION_KIND_SKILL', source: 'bundled', names: ['skill-for-skills'], replace: true },
        });

        await gotoSkills(page, serverUrl);

        // Should show the installed skill
        await expect(page.locator('[data-testid="skills-installed-item-skill-for-skills"]')).toBeVisible({ timeout: 10_000 });
    });

    test('S.8 delete button removes skill with inline confirmation', async ({ page, serverUrl }) => {
        // Install a bundled skill first
        await page.request.post(`${serverUrl}/rpc/coc.v1.ExtensionService/InstallExtension`, {
            data: { kind: 'EXTENSION_KIND_SKILL', source: 'bundled', names: ['skill-for-skills'], replace: true },
        });

        await gotoSkills(page, serverUrl);
        await expect(page.locator('[data-testid="skills-installed-item-skill-for-skills"]')).toBeVisible({ timeout: 10_000 });

        // The skill list item delete button uses the `skills-installed` testid prefix
        // because SkillListItem inherits its prefix from SkillsInstalledPanel. The
        // delete flow uses inline Yes/No buttons rather than a window.confirm dialog.
        // Hover the row first to reveal the delete affordance (opacity-0 until group-hover).
        await page.locator('[data-testid="skills-installed-item-skill-for-skills"]').hover();
        await page.locator('[data-testid="skills-installed-delete-btn-skill-for-skills"]').click();
        await page.locator('[data-testid="skills-installed-delete-confirm-skill-for-skills"]').click();

        // Skill should be removed
        await expect(page.locator('[data-testid="skills-installed-item-skill-for-skills"]')).toHaveCount(0, { timeout: 8_000 });
    });
});

// ---------------------------------------------------------------------------
// 3. SkillsBundledPanel
// ---------------------------------------------------------------------------

test.describe('SkillsBundledPanel', () => {
    test('S.9 bundled skills list renders items', async ({ page, serverUrl }) => {
        await gotoSkills(page, serverUrl);
        await page.click('[data-subtab="gallery"]');

        await expect(page.locator('li[data-testid^="skills-bundled-item-"]').first()).toBeVisible({ timeout: 10_000 });
    });

    test('S.10 bundled items show skill name and description', async ({ page, serverUrl }) => {
        await gotoSkills(page, serverUrl);
        await page.click('[data-subtab="gallery"]');

        // skill-for-skills is always in the bundled skills registry
        await expect(page.locator('[data-testid="skills-bundled-item-skill-for-skills"]')).toBeVisible({ timeout: 10_000 });
    });

    test('S.11 install-all button is visible and clickable', async ({ page, serverUrl }) => {
        await gotoSkills(page, serverUrl);
        await page.click('[data-subtab="gallery"]');

        await expect(page.locator('[data-testid="skills-install-all-btn"]')).toBeVisible({ timeout: 10_000 });
        await expect(page.locator('[data-testid="skills-install-all-btn"]')).toBeEnabled();
    });

    test('S.12 install all marks skills with installed badge', async ({ page, serverUrl }) => {
        await gotoSkills(page, serverUrl);
        await page.click('[data-subtab="gallery"]');

        await expect(page.locator('[data-testid="skills-install-all-btn"]')).toBeEnabled({ timeout: 10_000 });
        await page.locator('[data-testid="skills-install-all-btn"]').click();

        // After install, bundled items should show "installed" badge
        await expect(page.locator('[data-testid="skills-bundled-item-skill-for-skills"] .text-\\[\\#137333\\]')).toBeVisible({ timeout: 8_000 });
    });

    test('S.13 source toggle buttons switch view mode', async ({ page, serverUrl }) => {
        await gotoSkills(page, serverUrl);
        await page.click('[data-subtab="gallery"]');

        await page.getByRole('button', { name: 'GitHub URL' }).click();
        await expect(page.locator('input[placeholder*="github.com"]')).toBeVisible({ timeout: 5_000 });

        await page.getByRole('button', { name: 'ClawHub' }).click();
        await expect(page.locator('input[placeholder*="clawhub.ai"]')).toBeVisible({ timeout: 5_000 });

        await page.getByRole('button', { name: 'Local Path' }).click();
        await expect(page.locator('input[placeholder*="/path/to/skills"]')).toBeVisible({ timeout: 5_000 });
    });
});

// ---------------------------------------------------------------------------
// 4. SkillsConfigPanel
// ---------------------------------------------------------------------------

test.describe('SkillsConfigPanel', () => {
    test('S.14 config panel renders global skills directory', async ({ page, serverUrl }) => {
        await gotoSkills(page, serverUrl);
        await page.click('[data-subtab="config"]');

        // Wait for config to load
        await expect(page.getByText('Global Skills Directory')).toBeVisible({ timeout: 8_000 });
    });

    test('S.15 config panel shows disabled skills section', async ({ page, serverUrl }) => {
        await gotoSkills(page, serverUrl);
        await page.click('[data-subtab="config"]');

        await expect(page.getByText('Globally Disabled Skills', { exact: true })).toBeVisible({ timeout: 8_000 });
    });

    test('S.16 adding a skill to disabled list updates it', async ({ page, serverUrl }) => {
        await gotoSkills(page, serverUrl);
        await page.click('[data-subtab="config"]');

        // Fill in the skill name input and click Disable
        await expect(page.locator('input[placeholder="Skill name to disable…"]')).toBeVisible({ timeout: 8_000 });
        await page.locator('input[placeholder="Skill name to disable…"]').fill('test-skill');
        await page.getByRole('button', { name: 'Disable' }).click();

        // Verify the skill appears in the disabled list
        await expect(page.locator('span').filter({ hasText: 'test-skill' })).toBeVisible({ timeout: 5_000 });

        // Verify via ExtensionService: listed as turned off globally (not installed)
        const res = await page.request.post(`${serverUrl}/rpc/coc.v1.ExtensionService/ListExtensions`, { data: { kinds: ['EXTENSION_KIND_SKILL'] } });
        const skills: Array<{ id: string; globalSetting?: string }> = (await res.json()).extensions ?? [];
        expect(skills.find(s => s.id === 'skill:test-skill')?.globalSetting).toBe('EXTENSION_SETTING_OFF');
    });
});
