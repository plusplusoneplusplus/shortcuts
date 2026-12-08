import { test, expect } from '@playwright/test';
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';

// Exercise the chat renderer and its copy hook with production CSS, without a server.
let script: string;
let css: string;
const source = ['  Keep  spaces\tand indentation  ', '', 'Long prose '.repeat(80), 'x'.repeat(4000), '<tag>&"', ''].join('\n');

test.beforeAll(async () => {
    const result = await build({
        stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
            import React, { useRef } from 'react';
            import { createRoot } from 'react-dom/client';
            import { chatMarkdownToHtml } from './src/server/spa/client/react/features/chat/conversation/markdownHtml';
            import { useCodeBlockActions } from './src/server/spa/client/react/hooks/ui/useCodeBlockActions';
            const source = ${JSON.stringify(source)};
            Object.defineProperty(navigator, 'clipboard', { configurable: true,
                value: { writeText: async text => { window.copied = text; } } });
            function Fixture() {
                const ref = useRef(null);
                useCodeBlockActions(ref);
                return <div ref={ref} className="markdown-body" dangerouslySetInnerHTML={{
                    __html: chatMarkdownToHtml(['\x60\x60\x60text', source, '\x60\x60\x60'].join('\\n'))
                }} />;
            }
            createRoot(document.getElementById('fixture')).render(<Fixture />);
        ` },
        bundle: true, write: false, jsx: 'automatic', format: 'iife', platform: 'browser',
    });
    script = result.outputFiles[0].text;
    css = await readFile('src/server/spa/client/dist/bundle.css', 'utf8');
});

for (const dark of [false, true]) {
    test(`compact chat code wraps and copies exactly (${dark ? 'dark' : 'light'})`, async ({ page }) => {
        const errors: string[] = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.setContent(`<html class="${dark ? 'dark' : ''}"><body><div id="fixture"></div></body></html>`);
        await page.addStyleTag({ content: css });
        await page.addScriptTag({ content: script });
        const code = page.locator('.code-block-compact code');
        await expect(code).toBeVisible();
        for (const width of [1000, 320, 200]) {
            await page.setViewportSize({ width, height: 700 });
            const metrics = await code.evaluate(element => {
                const style = getComputedStyle(element);
                const pre = element.parentElement!;
                return {
                    text: element.textContent,
                    whiteSpace: style.whiteSpace,
                    overflowWrap: style.overflowWrap,
                    overflow: pre.scrollWidth - pre.clientWidth,
                    pageOverflow: document.documentElement.scrollWidth - innerWidth,
                    height: element.getBoundingClientRect().height,
                    lineHeight: parseFloat(style.lineHeight),
                };
            });
            expect(metrics.text).toBe(source);
            expect(metrics.whiteSpace).toBe('pre-wrap');
            expect(metrics.overflowWrap).toBe('anywhere');
            expect(metrics.overflow).toBeLessThanOrEqual(1);
            expect(metrics.pageOverflow).toBeLessThanOrEqual(1);
            expect(metrics.height).toBeGreaterThan(10 * metrics.lineHeight);
        }
        const copy = page.getByRole('button');
        await expect(copy).toHaveAccessibleName('Copy all');
        await copy.focus();
        await expect(copy).toBeVisible();
        await page.keyboard.press('Enter');
        await expect(copy).toHaveAccessibleName('Copied!');
        expect(await page.evaluate(() => (window as any).copied)).toBe(source);
        expect(errors).toEqual([]);
    });
}
