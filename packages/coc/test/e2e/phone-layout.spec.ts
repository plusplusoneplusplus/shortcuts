/**
 * Phone-size layouts that must keep the important part on screen:
 *   - Admin > Models: a model's name and its Enable switch are both inside the
 *     screen, with no sideways scroll (the table used to be 760 px wide).
 *   - A project's title keeps at least 80 px between its icon and buttons.
 *
 * Renders the real components with the built stylesheet in Chromium. Sources:
 * packages/coc-dashboard/src/react/features/models/ProviderModelsSection.tsx
 * packages/coc-dashboard/src/react/features/projects-shell/ProjectView.tsx
 * Set PHONE_LAYOUT_SHOTS to a folder to also save screenshots.
 */
import { test, expect, type Page } from '@playwright/test';
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const WIDTHS = [320, 390];
const THEMES = ['light', 'dark'] as const;
const SHOTS = process.env.PHONE_LAYOUT_SHOTS;

let script: string;
let css: string;
test.beforeAll(async () => {
    css = await readFile(path.resolve('../coc-dashboard/dist/bundle.css'), 'utf8');
    const result = await build({
        stdin: {
            resolveDir: process.cwd(), loader: 'tsx', contents: `
                import React from 'react';
                import { createRoot } from 'react-dom/client';
                import { ProviderModelsSection } from '../coc-dashboard/src/react/features/models/ProviderModelsSection';
                import { ProjectChatHeader } from '../coc-dashboard/src/react/features/projects-shell/ProjectView';
                import { getOrFetchConfig, configCacheKey } from '../coc-dashboard/src/react/api/staticConfigCache';

                const names = ['GPT-5.2', 'Claude Sonnet 4.5', 'Gemini 3 Pro Preview', 'GPT-5.1-Codex-Max'];
                const models = Array.from({ length: 23 }, (_, i) => ({
                    id: 'model-' + i + '-' + names[i % names.length].toLowerCase().replace(/[^a-z0-9]+/g, '-'),
                    name: names[i % names.length],
                    enabled: i % 3 !== 0,
                    supportedReasoningEfforts: i % 2 ? ['low', 'medium', 'high'] : [],
                    defaultReasoningEffort: i % 2 ? 'medium' : undefined,
                    capabilities: { supports: { vision: i % 2 === 0, reasoningEffort: i % 2 === 1 }, limits: { max_context_window_tokens: 128000 } },
                }));
                const params = new URLSearchParams(location.search);
                const root = createRoot(document.getElementById('fixture'));
                if (params.get('view') === 'models') {
                    getOrFetchConfig(configCacheKey.models('copilot'), async () => ({ provider: 'copilot', models })).then(() => {
                        const dialog = params.get('dialog') === '1';
                        root.render(<div className="admin-redesign" style={{ width: dialog ? 800 : '100%', height: 700 }}>
                            <div className="ar-shell"><aside className="ar-sidebar" />
                                <main className="ar-main"><div className="aip-page"><ProviderModelsSection provider="copilot" available /></div></main>
                            </div>
                        </div>);
                    });
                } else {
                    const project = { selectionId: 'p', workspaceId: 'p', name: params.get('name') || 'CoC', kind: 'project', icon: '', color: '' };
                    root.render(<ProjectChatHeader project={project as never} menu={{ pinned: false, onAction: () => {} }} threads={{ status: { working: 2, needsYou: 1 } as never, onOpen: () => {} }} />);
                }
            `,
        },
        bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
        conditions: ['production'], loader: { '.css': 'empty', '.ttf': 'dataurl' },
    });
    script = result.outputFiles[0].text;
});

async function open(page: Page, query: string, width: number, theme: 'light' | 'dark'): Promise<void> {
    await page.setViewportSize({ width, height: 700 });
    await page.route('http://phone.test/**', route => route.fulfill(
        new URL(route.request().url()).pathname === '/'
            ? { contentType: 'text/html', body: `<html class="${theme === 'dark' ? 'dark' : ''}" data-theme="${theme}"><body style="margin:0"><div id="fixture"></div></body></html>` }
            : { json: {} },
    ));
    await page.goto(`http://phone.test/?${query}`);
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: script });
}

async function shot(page: Page, name: string, width: number, theme: string): Promise<void> {
    if (SHOTS) {await page.screenshot({ path: path.join(SHOTS, `${name}-${width}-${theme}.png`) });}
}

test('model cards fit a narrow Admin pane on a wide screen', async ({ page }) => {
    await open(page, 'view=models&dialog=1', 1440, 'light');
    const pane = page.locator('.ar-main');
    const rows = page.getByTestId('provider-model-card');
    await expect(rows).toHaveCount(23);
    const paneBox = (await pane.boundingBox())!;
    expect(paneBox.width).toBeLessThanOrEqual(640);
    await expect(rows.first()).toHaveCSS('display', 'grid');
    for (let i = 0; i < 23; i++) {
        const row = rows.nth(i);
        for (const selector of ['.aip-model-name button', '[data-testid="provider-model-toggle"]']) {
            const box = (await row.locator(selector).boundingBox())!;
            expect(box.x).toBeGreaterThanOrEqual(paneBox.x);
            expect(box.x + box.width).toBeLessThanOrEqual(paneBox.x + paneBox.width);
        }
    }
    expect(await page.getByTestId('provider-models-grid').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
});

for (const width of WIDTHS) {
    for (const theme of THEMES) {
        test(`model name and switch are both on screen at ${width}px (${theme})`, async ({ page }) => {
            await open(page, 'view=models', width, theme);
            const rows = page.getByTestId('provider-model-card');
            await expect(rows).toHaveCount(23);
            await shot(page, 'models', width, theme);
            for (let i = 0; i < 23; i++) {
                const m = await rows.nth(i).evaluate(row => {
                    const name = row.querySelector<HTMLElement>('.aip-model-name button')!.getBoundingClientRect();
                    const toggle = row.querySelector<HTMLElement>('[data-testid="provider-model-toggle"]')!.getBoundingClientRect();
                    return { nameLeft: name.left, nameRight: name.right, toggleLeft: toggle.left, toggleRight: toggle.right };
                });
                expect(m.nameLeft, `name ${i}`).toBeGreaterThanOrEqual(0);
                expect(m.nameRight, `name ${i}`).toBeLessThanOrEqual(width);
                expect(m.toggleLeft, `switch ${i}`).toBeGreaterThanOrEqual(0);
                expect(m.toggleRight, `switch ${i}`).toBeLessThanOrEqual(width);
            }
            const scroll = await page.getByTestId('provider-models-grid').evaluate(el => el.scrollWidth - el.clientWidth);
            expect(scroll).toBeLessThanOrEqual(0);
        });

        test(`project title has at least 80px at ${width}px (${theme})`, async ({ page }) => {
            await open(page, 'view=header&name=A+very+long+project+name+that+needs+room', width, theme);
            const title = page.locator('h1');
            await expect(title).toBeVisible();
            await shot(page, 'header', width, theme);
            const box = (await title.boundingBox())!;
            expect(box.width).toBeGreaterThanOrEqual(80);
            expect(await title.evaluate(el => el.scrollWidth - el.clientWidth)).toBeGreaterThanOrEqual(0);
        });
    }
}
