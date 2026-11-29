import { test, expect } from '@playwright/test';
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

let script: string;
let css: string;
test.beforeAll(async () => {
    css = await readFile(path.resolve('src/server/spa/client/dist/bundle.css'), 'utf8');
    const result = await build({
        stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
            import React from 'react';
            import { createRoot } from 'react-dom/client';
            import { ToolCallView } from './src/server/spa/client/react/features/chat/conversation/tool-calls/ToolCallView';
            import { ChatRenderContextProvider } from './src/server/spa/client/react/features/chat/conversation/ChatRenderContext';
            import { ToolCallVariantProvider } from './src/server/spa/client/react/features/chat/conversation/tool-calls/ToolCallVariant';
            const length = 4 * 1024 * 1024 - 4;
            const row = 'captured output '.repeat(8) + '\\n';
            window.capturedText = innerWidth < 768
                ? row.repeat(Math.floor(length / row.length)) + 'x'.repeat(length % row.length) + 'END\\n'
                : 'x'.repeat(length) + 'END\\n';
            const root = createRoot(document.getElementById('fixture'));
            window.renderOwner = owner => root.render(
                <ChatRenderContextProvider value={{ wsId: 'workspace-fixture', chatId: 'chat-fixture', conversationOwnerKey: owner }}>
                    <ToolCallVariantProvider value={innerWidth < 768 ? 'whisper-row' : 'card'}>
                        <ToolCallView toolCall={{ id: 'shell-fixture', name: 'shell', status: 'completed',
                            args: { command: "tail -n 12 logs/build.log" }, result: window.capturedText }} />
                    </ToolCallVariantProvider>
                </ChatRenderContextProvider>
            );
            window.renderOwner('owner-a');
        ` },
        bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
        conditions: ['production'], loader: { '.css': 'empty', '.ttf': 'dataurl' },
        alias: { '@spa/features': './src/server/spa/client/react/features', '@spa/ui': './src/server/spa/client/react/ui', '@spa/shared': './src/server/spa/client/react/shared' },
    });
    script = result.outputFiles[0].text;
});

for (const width of [320, 900]) {
    for (const dark of [false, true]) {
        test(`shell reader is bounded and keyboard usable at ${width}px (${dark ? 'dark' : 'light'})`, async ({ page, context }) => {
            const errors: string[] = [];
            const requests: string[] = [];
            page.on('pageerror', error => errors.push(error.message));
            page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
            await context.grantPermissions(['clipboard-read', 'clipboard-write']);
            await page.setViewportSize({ width, height: 700 });
            await page.route('https://shell-output.example.test/**', route => {
                requests.push(route.request().url());
                return route.fulfill({ contentType: 'text/html', body: `<html class="${dark ? 'dark' : ''}">
                    <body style="margin:0"><button id="outside">Outside</button><div id="fixture"></div></body></html>` });
            });
            await page.goto('https://shell-output.example.test/');
            await page.addStyleTag({ content: css });
            await page.addScriptTag({ content: script });
            const trigger = page.getByRole('button', { name: 'Show available command output', exact: true });
            await expect(trigger).toBeVisible();
            const beforeRequests = requests.length;
            await trigger.focus();
            await page.evaluate(() => {
                const state = window as unknown as { ticks: number; timer: number; maxGap: number };
                state.ticks = 0;
                state.maxGap = 0;
                let last = performance.now();
                state.timer = window.setInterval(() => {
                    const now = performance.now();
                    state.maxGap = Math.max(state.maxGap, now - last);
                    last = now;
                    state.ticks++;
                }, 10);
            });
            await page.keyboard.press('Enter');
            const dialog = page.getByRole('dialog', { name: 'Available command output' });
            const area = dialog.getByRole('textbox');
            await expect(area).toBeVisible();
            await expect(dialog.getByText('Page 1 of 128', { exact: true })).toBeVisible();
            const responsiveness = await page.evaluate(() => {
                const state = window as unknown as { ticks: number; timer: number; maxGap: number };
                clearInterval(state.timer);
                return { ticks: state.ticks, maxGap: state.maxGap };
            });
            expect(responsiveness.ticks).toBeGreaterThan(5);
            expect(responsiveness.maxGap).toBeLessThan(100);
            expect(await area.inputValue()).toHaveLength(32 * 1024);
            await expect(area).toHaveAttribute('readonly', '');
            await expect(area).toHaveAttribute('wrap', 'off');
            const bounds = (await dialog.boundingBox())!;
            expect(bounds.x).toBeGreaterThanOrEqual(0);
            expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
            expect(bounds.height).toBeLessThanOrEqual(700);
            expect(await dialog.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
            expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
            await dialog.getByRole('button', { name: 'Last', exact: true }).focus();
            await page.keyboard.press('Enter');
            await expect(dialog.getByText('Page 128 of 128', { exact: true })).toBeVisible();
            expect((await area.inputValue()).endsWith('END\n')).toBe(true);
            await area.focus();
            await page.keyboard.press('ControlOrMeta+A');
            expect(await area.evaluate(element => (element as HTMLTextAreaElement).selectionEnd)).toBe(32 * 1024);
            await area.evaluate(element => { element.scrollLeft = 200; });
            expect(await area.evaluate(element => element.scrollLeft)).toBeGreaterThan(0);
            if (width < 768) {
                await area.evaluate(element => { element.scrollTop = 200; });
                expect(await area.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
            }
            await dialog.getByRole('button', { name: 'Copy available output', exact: true }).focus();
            await page.keyboard.press('Enter');
            await expect(dialog.getByText('Copied available output.', { exact: true })).toBeVisible();
            expect(await page.evaluate(async () => (await navigator.clipboard.readText()).length)).toBe(4 * 1024 * 1024);
            await page.screenshot({ path: test.info().outputPath('shell-output.png') });
            const close = dialog.getByRole('button', { name: 'Close', exact: true });
            await close.focus();
            await page.keyboard.press('Shift+Tab');
            await expect(dialog.getByRole('button', { name: 'Copy available output', exact: true })).toBeFocused();
            await page.keyboard.press('Escape');
            await expect(dialog).toBeHidden();
            await expect(trigger).toBeFocused();
            await page.keyboard.press('Enter');
            await expect(area).toBeVisible();
            await page.evaluate(() => (window as unknown as { renderOwner(owner: string): void }).renderOwner('owner-b'));
            await expect(dialog).toBeHidden();
            expect(requests.length).toBe(beforeRequests);
            expect(errors).toEqual([]);
        });
    }
}
