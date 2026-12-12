import { test, expect } from '@playwright/test';
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

// The real shared bubble and stylesheet, isolated from running servers and jobs.
let script: string;
let css: string;
test.beforeAll(async () => {
    css = await readFile(path.resolve('../coc-dashboard/dist/bundle.css'), 'utf8');
    const result = await build({
        stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
            import React from 'react';
            import { createRoot } from 'react-dom/client';
            import { ConversationTurnBubble } from '../coc-dashboard/src/react/features/chat/conversation/ConversationTurnBubble';
            const root = createRoot(document.getElementById('fixture'));
            window.renderTurn = (overrides = {}) => root.render(
                <ConversationTurnBubble wsId="workspace-one" taskId="chat-one" turn={{
                    role: 'assistant', content: 'A compact response with unchanged metrics.',
                    timestamp: '2026-10-11T14:25:00Z', timeline: [],
                    model: 'gpt-6.1-model-with-a-long-name',
                    tokenUsage: { inputTokens: 329900, outputTokens: 387,
                        cacheReadTokens: 120000, cacheWriteTokens: 1000, totalTokens: 330287 },
                    costTimeMs: 22400, ...overrides,
                }} />
            );
            window.renderTurn();
        ` },
        bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
        conditions: ['production'], loader: { '.css': 'empty', '.ttf': 'dataurl' },
        alias: { '@spa/features': '../coc-dashboard/src/react/features', '@spa/ui': '../coc-dashboard/src/react/ui', '@spa/shared': '../coc-dashboard/src/react/shared' },
    });
    script = result.outputFiles[0].text;
});

for (const dark of [false, true]) {
    test(`assistant hover bar and ⋯ menu fit narrow panes (${dark ? 'dark' : 'light'})`, async ({ page }, testInfo) => {
        const errors: string[] = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.route('http://metrics.test/**', route => route.fulfill(
            new URL(route.request().url()).pathname === '/'
                ? { contentType: 'text/html', body: `<html class="${dark ? 'dark' : ''}"><body style="margin:0;background:${dark ? '#1e1e1e' : '#fff'}"><div id="fixture" style="margin:40px 16px 16px"></div></body></html>` }
                : { json: {} },
        ));
        await page.goto('http://metrics.test/');
        await page.addStyleTag({ content: css });
        await page.addScriptTag({ content: script });
        const message = page.locator('.chat-message');
        const bar = page.getByTestId('turn-action-bar');
        const more = page.getByTestId('bubble-more-btn');
        const menu = page.getByTestId('turn-more-menu');
        const metrics = page.getByRole('button', { name: /Token usage and elapsed time/ });

        // No avatar; the bar is hidden until the message is hovered.
        await expect(page.locator('.turn-avatar')).toHaveCount(0);
        await expect(bar).toHaveCSS('opacity', '0');

        for (const width of [900, 400, 320, 280, 220, 900]) {
            await page.locator('#fixture').evaluate((el, w) => { el.style.width = `${w}px`; }, width);
            await message.hover();
            await expect(bar).toHaveCSS('opacity', '1');
            const fixture = (await page.locator('#fixture').boundingBox())!;
            const bounds = (await bar.boundingBox())!;
            expect(bounds.x).toBeGreaterThanOrEqual(fixture.x - 1);
            expect(bounds.x + bounds.width).toBeLessThanOrEqual(fixture.x + fixture.width + 1);
            await expect(bar.locator('.bubble-copy-btn')).toBeVisible();

            // ⋯ opens the details: provider · model, time and the token/time badge.
            await more.click();
            await expect(more).toHaveAttribute('aria-expanded', 'true');
            await expect(menu).toBeVisible();
            await expect(menu.locator('.assistant-attribution')).toHaveAttribute('title', /gpt-6.1-model-with-a-long-name/);
            await expect(menu.locator('.timestamp')).toHaveAttribute('aria-label', /2026/);
            await expect(metrics).toHaveText('↓329.9k↑38722.4s');
            await expect(metrics.locator('[title="Input tokens: 329,900"]')).toBeVisible();
            await metrics.click();
            await expect(metrics).toHaveAttribute('aria-expanded', 'true');
            await expect(metrics).toContainText('Cache read: 120,000');
            await expect(metrics).toContainText('Total: 330,287');
            await expect(menu.locator('.bubble-raw-btn')).toBeVisible();
            await expect(menu.locator('.bubble-copy-html-btn')).toBeVisible();
            const menuBox = (await menu.boundingBox())!;
            expect(menuBox.x).toBeGreaterThanOrEqual(0);
            if (width === 280 || width === 900) {
                await page.screenshot({ path: testInfo.outputPath(`hover-bar-${width}.png`) });
            }
            // Escape first collapses the stats details, then closes the menu.
            await page.keyboard.press('Escape');
            await expect(metrics).toHaveAttribute('aria-expanded', 'false');
            await expect(menu).toBeVisible();
            await page.keyboard.press('Escape');
            await expect(menu).toBeHidden();
        }
        // Optional metadata, error, pinned, JSON and live turns keep the bar working.
        for (const overrides of [
            { provider: 'codex', model: 'very-long-model-'.repeat(20), pinnedAt: '2026-10-11T14:25:00Z', content: '{"answer":42}', tokenUsage: { inputTokens: 1234567890, outputTokens: 987654321 }, costTimeMs: 999999999 },
            { provider: 'claude', isError: true, tokenUsage: undefined, costTimeMs: 0 },
            { timestamp: undefined, model: undefined, tokenUsage: { outputTokens: 987654321 }, costTimeMs: undefined },
            { streaming: true },
            { tokenUsage: undefined, costTimeMs: undefined },
        ]) {
            await page.evaluate(overrides => (window as any).renderTurn(overrides), overrides);
            for (const width of [220, 400]) {
                await page.setViewportSize({ width: Math.max(320, width + 32), height: 720 });
                await page.locator('#fixture').evaluate((el, w) => { el.style.width = `${w}px`; }, width);
                await message.hover();
                await expect(bar.locator('.bubble-copy-btn')).toBeVisible();
                expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
                await expect(message).toHaveAttribute('data-ws-id', 'workspace-one');
                await expect(message).toHaveAttribute('data-chat-id', 'chat-one');
            }
        }
        expect(errors).toEqual([]);
    });
}
