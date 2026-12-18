import { test, expect } from '@playwright/test';
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

let script: string;
let css: string;
test.beforeAll(async () => {
    css = await readFile(path.resolve('../coc-dashboard/dist/bundle.css'), 'utf8');
    const result = await build({
        stdin: {
            resolveDir: process.cwd(), loader: 'tsx', contents: `
                import React from 'react';
                import { createRoot } from 'react-dom/client';
                import { ConversationTurnBubble } from '../coc-dashboard/src/react/features/chat/conversation/ConversationTurnBubble';
                import { QueuedFollowUps } from '../coc-dashboard/src/react/features/chat/QueuedBubble';
                const turn = { role: 'user', content: 'Please check the attached screenshot and keep the message content intact.', timestamp: '2026-01-15T10:00:00Z', timeline: [] };
                createRoot(document.getElementById('fixture')).render(<>
                    <ConversationTurnBubble turn={{ ...turn, steered: true, images: ['data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="60"><rect width="80" height="60" fill="#57606a"/></svg>')] }} />
                    <ConversationTurnBubble turn={{ ...turn, content: 'A normal message' }} />
                    <QueuedFollowUps queue={[{ id: 'queued', content: 'A queued follow-up', status: 'queued' }]} />
                </>);
            `,
        },
        bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
        conditions: ['production'], loader: { '.css': 'empty', '.ttf': 'dataurl' },
        alias: {
            '@spa/features': '../coc-dashboard/src/react/features',
            '@spa/ui': '../coc-dashboard/src/react/ui',
            '@spa/shared': '../coc-dashboard/src/react/shared',
            '@plusplusoneplusplus/coc-api': '../coc-api/src/index.ts',
        },
    });
    script = result.outputFiles[0].text;
});

test('steered status stays compact, readable and separate from queued delivery', async ({ page }, testInfo) => {
    await page.route('http://steered.test/**', route => route.fulfill(
        new URL(route.request().url()).pathname === '/'
            ? { contentType: 'text/html', body: '<html><body style="margin:0"><main id="fixture" class="p-4 bg-white dark:bg-[#1e1e1e]"></main></body></html>' }
            : { json: {} },
    ));
    await page.goto('http://steered.test/');
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: script });
    const label = page.getByTestId('steered-label');
    await expect(label).toHaveText('Follow-up sent during reply');
    await expect(label).toHaveCount(1);
    await expect(page.getByTestId('queued-label')).toHaveText('Queued · 1');
    await expect(page.getByTestId('user-plain-text').first()).toHaveText('Please check the attached screenshot and keep the message content intact.');
    await expect(page.getByTestId('image-gallery').locator('img')).toBeVisible();

    for (const width of [375, 1440]) {
        await page.setViewportSize({ width, height: 700 });
        for (const dark of [false, true]) {
            await page.locator('html').evaluate((el, enabled) => el.classList.toggle('dark', enabled), dark);
            const metrics = await label.evaluate(el => {
                const style = getComputedStyle(el);
                const card = el.closest('.turn-bubble')!;
                const luminance = (color: string) => {
                    const channels = color.match(/\d+/g)!.slice(0, 3).map(v => {
                        const c = Number(v) / 255;
                        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
                    });
                    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
                };
                const fg = luminance(style.color);
                const bg = luminance(getComputedStyle(card).backgroundColor);
                return {
                    contrast: (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05),
                    height: el.getBoundingClientRect().height,
                    overflow: document.documentElement.scrollWidth - innerWidth,
                    cardOverflow: card.scrollWidth - card.clientWidth,
                    padding: style.padding, border: style.borderWidth, font: style.fontFamily,
                    interactive: el.matches('button, a, [role="button"], [tabindex]'),
                };
            });
            expect(metrics.contrast).toBeGreaterThanOrEqual(4.5);
            expect(metrics.height).toBe(16);
            expect(metrics.overflow).toBeLessThanOrEqual(0);
            expect(metrics.cardOverflow).toBeLessThanOrEqual(0);
            expect(metrics.padding).toBe('0px');
            expect(metrics.border).toBe('0px');
            expect(metrics.font).not.toContain('monospace');
            expect(metrics.interactive).toBe(false);
            await page.screenshot({ path: testInfo.outputPath(`steered-${width}-${dark ? 'dark' : 'light'}.png`) });
        }
    }
});
