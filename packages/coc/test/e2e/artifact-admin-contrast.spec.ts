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
                import { ArtifactThumbnail } from '../coc-dashboard/src/react/features/projects-shell/ArtifactThumbnail';
                const content = '# Project plan\\n\\nReadable body with a [link](https://example.com) and \`inline code\`.\\n\\n| Item | Status |\\n| --- | --- |\\n| Preview | Ready |\\n\\n\`\`\`\\ncode sample\\n\`\`\`';
                createRoot(document.getElementById('fixture')).render(
                    <main style={{ display: 'flex', gap: 24, padding: 24 }}>
                        <div style={{ width: 248, height: 360, overflow: 'hidden', flex: 'none' }}><div className="admin-redesign" style={{ width: 800, height: 360 }}>
                            <div className="ar-shell"><aside className="ar-sidebar">
                                <div className="ar-sidebar-head"><div className="ar-brand"><div className="ar-brand-text"><span className="ar-brand-name">Admin</span></div></div></div>
                                <div className="ar-sidebar-nav"><nav className="ar-nav-group"><div className="ar-nav-group-label">My Work</div><button className="ar-nav-item">Appearance</button></nav>
                                <div className="ar-feature-group-head">Settings</div><div style={{ background: 'var(--ar-bg-3)' }}><span className="ar-dim">Detail</span></div></div>
                            </aside></div>
                        </div></div>
                        <section><ArtifactThumbnail artifact={{ id: 'doc', title: 'Document', kind: 'markdown', revision: 1 }} workspaceId="ws" width={480} height={360} fallback={null} /></section>
                    </main>
                );
                window.fixtureContent = content;
            `,
        },
        plugins: [{
            name: 'fixture-canvas',
            setup(b) {
                b.onResolve({ filter: /^(\.\.\/canvas\/canvasRecords|\.\.\/\.\.\/api\/cocClient|\.\.\/canvas\/HtmlArtifactView)$/ }, args => ({ path: args.path, namespace: 'fixture' }));
                b.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({
                    contents: args.path.endsWith('canvasRecords')
                        ? 'export const canvasTypeOf = () => "markdown"; export const getCanvas = async () => ({content: window.fixtureContent});'
                        : args.path.endsWith('cocClient') ? 'export const getCocClientFor = () => ({});' : 'export const withArtifactCsp = html => html;',
                    loader: 'js',
                }));
            },
        }],
        bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
        conditions: ['production'], loader: { '.css': 'empty', '.ttf': 'dataurl' },
        alias: { '@plusplusoneplusplus/coc-api': '../coc-api/src/index.ts' },
    });
    script = result.outputFiles[0].text;
});

for (const theme of ['light', 'dark']) {
    test(`document and Admin text contrast in ${theme}`, async ({ page }) => {
        await page.setViewportSize({ width: 820, height: 430 });
        await page.route('http://contrast.test/**', route => route.fulfill({
            contentType: 'text/html',
            body: `<!doctype html><html class="${theme === 'dark' ? 'dark' : ''}" data-theme="${theme}"><body style="margin:0;background:${theme === 'dark' ? '#181818' : '#f5f5f5'}"><div id="fixture"></div></body></html>`,
        }));
        await page.goto('http://contrast.test/');
        await page.addStyleTag({ content: css });
        await page.addScriptTag({ content: script });
        const doc = page.getByTestId('artifact-thumbnail-doc');
        await expect(doc.locator('td').first()).toHaveText('Preview');
        if (process.env.CONTRAST_SHOTS) {
            await page.screenshot({ path: path.join(process.env.CONTRAST_SHOTS, `${theme}.png`) });
        }
        for (const selector of [
            '[data-testid="artifact-thumbnail-doc"] p',
            '[data-testid="artifact-thumbnail-doc"] h1',
            '[data-testid="artifact-thumbnail-doc"] a',
            '[data-testid="artifact-thumbnail-doc"] p code',
            '[data-testid="artifact-thumbnail-doc"] th',
            '[data-testid="artifact-thumbnail-doc"] td',
            '[data-testid="artifact-thumbnail-doc"] pre code',
            '.ar-nav-group-label',
            '.ar-feature-group-head',
            '.ar-dim',
        ]) {
            const contrast = await page.locator(selector).first().evaluate(element => {
                const rgb = (color: string) => color.match(/[\d.]+/g)!.slice(0, 3).map(Number);
                const luminance = (color: number[]) => color.map(value => {
                    const v = value / 255;
                    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
                }).reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0);
                let background: Element | null = element;
                while (background && getComputedStyle(background).backgroundColor === 'rgba(0, 0, 0, 0)') background = background.parentElement;
                if (!background) throw new Error('No background found');
                const fg = luminance(rgb(getComputedStyle(element).color));
                const bg = luminance(rgb(getComputedStyle(background).backgroundColor));
                return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
            });
            expect(contrast, `${selector} in ${theme}`).toBeGreaterThanOrEqual(4.5);
        }
    });
}
