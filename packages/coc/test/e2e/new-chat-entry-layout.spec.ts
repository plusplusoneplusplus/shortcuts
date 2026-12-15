/** Full dashboard bundle with empty RPC responses; no server or AI process. */
import { test, expect, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
let script: string;
let css: string;
test.beforeAll(async () => {
    script = await readFile(path.resolve('../coc-dashboard/dist/bundle.js'), 'utf8');
    css = await readFile(path.resolve('../coc-dashboard/dist/bundle.css'), 'utf8');
});
async function open(page: Page, width: number, projects: boolean) {
    await page.setViewportSize({ width, height: 812 });
    await page.route('http://coc.test/**', async route => {
        if (route.request().resourceType() === 'document') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><div id="app-root"></div>' });
        const url = route.request().url();
        let body: unknown = {};
        if (url.endsWith('/GetServer')) body = { server: { id: 'local', name: 'Test', features: { projectsShellEnabled: projects } } };
        if (url.endsWith('/ListRepos')) body = { repos: [{ id: 'global-workspace-00', name: 'Global', virtual: true }, { id: 'repo-test', name: 'Test repo', rootPath: '/workspace/repo', isGitRepo: true }] };
        if (url.endsWith('/GetSettings')) body = { values: { hasSeenWelcome: true, onboardingProgress: { hasCompletedTour: true, dismissed: true } } };
        if (url.endsWith('/config/runtime')) body = { features: { projectsShellEnabled: projects } };
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
    });
    await page.goto(`http://coc.test/#repos/${projects ? 'global-workspace-00' : 'repo-test'}/chats`);
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: script });
}
for (const width of [375, 1280]) {
    test(`Projects New chat layout and focus at ${width}px`, async ({ page }) => {
        await open(page, width, true);
        const editor = page.getByTestId('new-chat-input');
        await expect(editor).toBeVisible();
        const title = page.getByRole('heading', { name: 'What should we work on?' });
        await expect(title).toBeVisible();
        await expect(page.getByText('Start a new conversation', { exact: true })).toHaveCount(0);
        await expect(page.getByText('Type a message below to begin', { exact: true })).toHaveCount(0);
        const heading = await title.boundingBox();
        const input = await editor.boundingBox();
        expect(input!.y - heading!.y - heading!.height).toBeLessThan(100);
        expect(input!.y + input!.height).toBeLessThanOrEqual(812);
        if (width >= 768) {
            await expect(editor).toBeFocused();
            await page.getByRole('link', { name: 'Projects', exact: true }).click();
            await expect(editor).toHaveCount(0);
            await page.getByTestId('projects-new-chat').click();
            await expect(editor).toBeFocused();
            await page.getByTestId('projects-new-chat').click();
            await expect(editor).toBeFocused();
        } else {
            await expect(editor).not.toBeFocused();
            await page.getByTestId('projects-mobile-new-thread').click();
            await expect(editor).not.toBeFocused();
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await page.screenshot({ path: test.info().outputPath(`projects-${width}.png`) });
    });
    test(`Classic New chat layout and focus at ${width}px`, async ({ page }) => {
        await open(page, width, false);
        if (width < 768) await page.getByRole('button', { name: 'New chat', exact: true }).click();
        const editor = page.getByTestId('new-chat-input');
        await expect(editor).toBeVisible();
        await expect(page.getByText('Start a new conversation', { exact: true })).toBeVisible();
        await expect(page.getByText('Type a message below to begin', { exact: true })).toBeVisible();
        await expect(page.getByRole('heading', { name: 'What should we work on?' })).toHaveCount(0);
        if (width >= 768) await expect(editor).toBeFocused();
        else await expect(editor).not.toBeFocused();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await page.screenshot({ path: test.info().outputPath(`classic-${width}.png`) });
    });
}
