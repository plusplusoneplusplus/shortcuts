import { test, expect } from '@playwright/test';
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';

// In-memory bundle and fixture-only clients. No server, served assets or Git writes.
let script: string;
let css: string;
test.beforeAll(async () => {
    const result = await build({
        stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
            import React from 'react';
            import { createRoot } from 'react-dom/client';
            import { WorkingTreeAllFilesDiff } from '../coc-dashboard/src/react/features/git/working-tree/WorkingTreeAllFilesDiff';
            // GitService as the fixture answers it: GetStatus lists one file in each stage, Diff
            // gives a patch naming the stage it was asked for (or the file's sides).
            const STAGE_NAME = { 1: 'staged', 2: 'unstaged', 3: 'untracked' };
            window.fixtureClient = { git: {
                getStatus: async () => ({ rootPath: '/repo', operation: '', conflictPaths: [], untrackedTruncated: false, untrackedTotal: 0,
                    changes: [1, 2, 3].map(stage => ({ stage, path: 'src/components/a-very-long-example-file-name-for-review-layout.tsx', oldPath: '', status: stage === 3 ? 6 : 1, additions: 0, deletions: 0, binary: false })) }),
                diff: async req => req.sides
                    ? { head: { content: 'new text', ref: '', exists: true }, base: { content: '', ref: '', exists: false }, binary: false, tooLarge: false, language: '', headMatchesWorkingCopy: false }
                    : { diff: '@@ -1 +1 @@\\n-old\\n+' + STAGE_NAME[req.source.value] + ' this is a deliberately long line that must remain readable and scroll inside the diff without making the toolbar overflow', truncated: false, totalLines: 0 },
            } };
            createRoot(document.getElementById('fixture')).render(<WorkingTreeAllFilesDiff workspaceId="ws" onFileSelect={() => {}} />);
        ` },
        bundle: true, write: false, outfile: '/tmp/working-changes-review-fixture.js',
        jsx: 'automatic', format: 'iife', platform: 'browser',
        plugins: [{ name: 'working-review-fixture', setup(builder) {
            // Layout only: keep every file on the Classic viewer.
            builder.onLoad({ filter: /[/\\]diffEngineResolution\.ts$/ }, () => ({ loader: 'ts', contents: `
                export const FALLBACK_REASON_PRECEDENCE = [];
                export const FALLBACK_REASON_MESSAGE = {};
                export const isRetryableFallback = () => false;
                export const resolveDiffEngineSelection = () => ({ engine: 'legacy', fallback: null });
            ` }));
            // GitService calls go to the fixture client's fake.
            builder.onLoad({ filter: /[/\\]features[/\\]git[/\\]gitService\.ts$/ }, () => ({ loader: 'ts', contents: `
                export const gitService = client => client.git;
                export const runError = (r, fallback = 'Git operation failed') => r.message || fallback;
                export const changeStageOf = stage => ({ staged: 1, unstaged: 2, untracked: 3 })[stage] ?? 0;
                export const isNotFound = () => false;
            ` }));
            builder.onLoad({ filter: /[/\\]QueueContext\.tsx$/ }, () => ({ loader: 'ts', contents: `export const useQueue = () => ({ dispatch() {}, state: {} }); export const useQueueOptional = () => null;` }));
            builder.onLoad({ filter: /[/\\]useDiffComments\.ts$/ }, () => ({ loader: 'ts', contents: `export const useDiffComments = () => ({ comments: [], aiLoadingIds: new Set(), aiErrors: new Map(), resolvingIds: new Set(), deletingIds: new Set(), runRelocation() {} });` }));
            builder.onLoad({ filter: /[/\\]cloneRouting\.ts$/ }, () => ({ loader: 'ts', contents: `
                export const useCocClient = () => window.fixtureClient;
                export const useCloneBaseUrl = () => undefined;
                export const useUnresolvedRemoteServer = () => null;
                export const useCloneWsUrl = () => path => path;
                export const useResolveCloneBaseUrl = () => () => undefined;
            ` }));
        } }],
    });
    script = result.outputFiles.find(file => file.path.endsWith('.js'))!.text;
    css = await readFile('../coc-dashboard/dist/bundle.css', 'utf8') + result.outputFiles.filter(file => file.path.endsWith('.css')).map(file => file.text).join('\n');
});

for (const dark of [false, true]) {
    test(`shared working review resizes and becomes a keyboard-accessible drawer (${dark ? 'dark' : 'light'})`, async ({ page }) => {
        const errors: string[] = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.route('http://working-review.test/**', route => route.fulfill({ contentType: 'text/html', body: '<html><body></body></html>' }));
        await page.goto('http://working-review.test/');
        await page.setContent(`<html class="${dark ? 'dark' : ''}"><body><div id="fixture" style="width:1100px;height:1000px"></div></body></html>`);
        await page.addStyleTag({ content: '*{box-sizing:border-box}body{margin:0}button,input,select{background:transparent;color:inherit;border:0}' + css });
        await page.addScriptTag({ content: script });
        const navigator = page.getByRole('complementary', { name: 'Changed files' });
        const separator = page.getByRole('separator', { name: 'Resize changed files list' });
        await expect(page.getByTestId('working-tree-file-diff-content')).toContainText('staged');
        await expect(navigator).toBeVisible();
        await expect(separator).toBeVisible();
        // The Git detail host is a block inside a flex column. Its child must
        // fill the available height even though the host itself is not flex.
        const expectFullHeight = async () => {
            const host = (await page.locator('#fixture').boundingBox())!;
            await expect.poll(async () => {
                const bounds = (await page.getByTestId('git-file-review').boundingBox())!;
                return Math.abs(bounds.y + bounds.height - host.y - host.height);
            }).toBeLessThanOrEqual(1);
            const review = (await page.getByTestId('git-file-review').boundingBox())!;
            const diff = (await page.getByTestId('working-tree-file-diff').boundingBox())!;
            expect(Math.abs(diff.y + diff.height - review.y - review.height)).toBeLessThanOrEqual(1);
        };
        await expectFullHeight();
        await page.locator('#fixture').evaluate(element => { element.style.height = '700px'; });
        await expectFullHeight();
        await page.locator('#fixture').evaluate(element => { element.style.display = 'flex'; });
        await expectFullHeight();
        const layouts = navigator.getByRole('group', { name: 'File list view' });
        // Sidebar queries must not switch the desktop shell into its drawer tier.
        for (const key of ['Home', 'End', 'Home']) {
            await separator.focus();
            await page.keyboard.press(key);
            const narrow = key === 'Home';
            await expect.poll(async () => (await navigator.boundingBox())!.width).toBe(narrow ? 180 : 560);
            for (const label of ['Groups', 'Tree', 'Flat']) {
                const button = layouts.getByRole('button', { name: label, exact: true });
                await expect(button).toHaveAttribute('title', label);
                await expect(button.locator('svg')).toBeVisible({ visible: narrow });
                await expect(button.locator('.git-review-layout-label')).toBeVisible({ visible: !narrow });
            }

            const title = (await navigator.locator('.git-review-filter-title').boundingBox())!;
            const selector = (await layouts.boundingBox())!;
            // Regression: the selector must stay in the heading row at minimum width.
            expect(selector.y + selector.height).toBeLessThanOrEqual(title.y + title.height + 1);
            const heading = (await navigator.locator('.git-review-filter-title strong').boundingBox())!;
            expect(Math.abs(heading.y + heading.height / 2 - selector.y - selector.height / 2)).toBeLessThanOrEqual(1);
            await expect(navigator.getByRole('button', { name: 'Close file navigator', exact: true })).toBeHidden();
            expect(await navigator.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
        }
        const treeButton = layouts.getByRole('button', { name: 'Tree', exact: true });
        await treeButton.focus();
        await page.keyboard.press('Enter');
        await expect(treeButton).toHaveAttribute('aria-pressed', 'true');
        await page.keyboard.press('Tab');
        await expect(layouts.getByRole('button', { name: 'Flat', exact: true })).toBeFocused();
        await page.keyboard.press('Space');
        await expect(layouts.getByRole('button', { name: 'Flat', exact: true })).toHaveAttribute('aria-pressed', 'true');
        const width = (await navigator.boundingBox())!.width;
        await separator.focus();
        await page.keyboard.press('ArrowRight');
        await expect.poll(async () => (await navigator.boundingBox())!.width).toBe(width + 16);
        await page.getByRole('button', { name: 'Tree', exact: true }).click();
        await expect(navigator.locator('[data-file-path]')).toHaveCount(3);
        await navigator.getByRole('button', { name: /, Unstaged,/ }).click();
        await expect(page.getByTestId('working-tree-file-diff-content')).toContainText('unstaged');
        await page.locator('#fixture').evaluate(element => { element.style.width = '420px'; });
        await expect(navigator).toBeHidden();
        await expect(separator).toBeHidden();
        const trigger = page.getByRole('button', { name: 'Files · 3' });
        await trigger.click();
        await expect(navigator).toBeVisible();
        await expect(page.getByRole('textbox')).toBeFocused();
        await page.keyboard.press('Escape');
        await expect(navigator).toBeHidden();
        await expect(trigger).toBeFocused();
        await trigger.click();
        await navigator.getByRole('button', { name: /, Untracked,/ }).click();
        await expect(page.getByTestId('working-tree-file-diff-content')).toContainText('new text');
        await expect(navigator).toBeHidden();
        await expectFullHeight();
        expect(errors).toEqual([]);
    });
}

test('long paths and diff lines keep toolbars inside narrow review widths', async ({ page }, testInfo) => {
    await page.route('http://working-review.test/**', route => route.fulfill({ contentType: 'text/html', body: '<html><body></body></html>' }));
    await page.goto('http://working-review.test/');
    await page.setContent('<html><body><div id="fixture" style="width:540px;height:800px"></div></body></html>');
    await page.addStyleTag({ content: '*{box-sizing:border-box}body{margin:0}button,input,select{background:transparent;color:inherit;border:0}' + css });
    await page.addScriptTag({ content: script });
    await expect(page.getByTestId('working-tree-file-diff-content')).toContainText('deliberately long line');
    for (const viewport of [1100, 1440, 1920]) {
        await page.setViewportSize({ width: viewport, height: 900 });
        for (const width of [300, 540]) {
            await page.locator('#fixture').evaluate((element, value) => { element.style.width = `${value}px`; }, width);
            for (const selector of ['git-review-toolbar', 'working-tree-file-diff-header']) {
                const toolbar = page.getByTestId(selector);
                await expect.poll(() => toolbar.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
            }
            if (width === 540) await page.screenshot({ path: testInfo.outputPath(`review-${viewport}.png`) });
        }
    }
});
