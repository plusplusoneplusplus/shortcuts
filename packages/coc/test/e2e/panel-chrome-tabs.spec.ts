import { test, expect } from '@playwright/test';
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';

const PANEL = '../coc-dashboard/src/react/features/repo-detail/unified-right-panel';
let script: string;
let css: string;

// Exercise the actual strip and stylesheet without a running CoC server.
test.beforeAll(async () => {
    css = (await postcss([tailwindcss({
        content: [`${PANEL}/UnifiedPanelTabStrip.tsx`],
        darkMode: 'class',
    })]).process('@tailwind base; @tailwind components; @tailwind utilities;', { from: undefined })).css;
    css += await readFile(`${PANEL}/unifiedPanelTabs.css`, 'utf8');
    const bundle = await build({
        stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
            import React from 'react';
            import { createRoot } from 'react-dom/client';
            import { UnifiedPanelTabStrip } from '${PANEL}/UnifiedPanelTabStrip';
            import { EMPTY_UNIFIED_PANEL, openTab, visibleTabs } from '${PANEL}/unifiedPanelTabsModel';
            let initial = EMPTY_UNIFIED_PANEL;
            const page = (label, url) => ({ kind: 'browser', label, resourceId: label, ownerWorkspaceId: 'ws', chatId: 'chat', browserChatId: 'chat', browserUrl: url });
            // Saved order mixes sections; the strip shows Automation, Git, Canvas, then the rest.
            for (const input of [
                { kind: 'file', label: 'a.ts', resourceId: 'a.ts', ownerWorkspaceId: 'ws', chatId: 'chat' },
                page('Design', 'coc://canvas/design'),
                { kind: 'file', label: 'b.ts', resourceId: 'b.ts', ownerWorkspaceId: 'ws', chatId: 'chat' },
                page('Git', 'coc://git'),
                { kind: 'browser', label: 'Documentation', resourceId: 'docs', ownerWorkspaceId: 'ws', chatId: 'chat' },
                { kind: 'file', label: 'c.ts', resourceId: 'c.ts', ownerWorkspaceId: 'ws', chatId: 'chat' },
                { kind: 'file', label: 'active.ts', resourceId: 'active.ts', ownerWorkspaceId: 'ws', chatId: 'chat' },
                page('Plan', 'coc://artifact/plan'),
                page('Automation (2)', 'coc://automation'),
            ]) initial = openTab(initial, input);
            const initialTabs = visibleTabs(initial, 'chat');
            const automationId = initialTabs.find(t => t.label === 'Automation (2)').id;
            function Fixture() {
                const [tabs, setTabs] = React.useState(initialTabs);
                const [activeId, setActive] = React.useState(initialTabs.find(t => t.label === 'active.ts').id);
                const [narrow, setNarrow] = React.useState(false);
                return <>
                    <div style={{ width: narrow ? 320 : 1300 }}>
                        <UnifiedPanelTabStrip tabs={tabs} activeId={activeId} fixedId={automationId}
                            onActivate={setActive} onMove={() => {}} onOpenMenu={() => {}}
                            onClose={id => setTabs(previous => previous.filter(t => t.id !== id))}
                            onCloseMany={() => {}} />
                        <div data-testid="content" style={{ height: 150,
                            background: document.documentElement.classList.contains('dark') ? '#1e1e1e' : '#fff' }} />
                    </div>
                    <button onClick={() => setNarrow(true)}>Narrow panel</button>
                </>;
            }
            createRoot(document.getElementById('fixture')).render(<Fixture />);
        ` },
        bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
        loader: { '.css': 'empty' },
    });
    script = bundle.outputFiles[0].text;
});

for (const dark of [false, true]) {
    test(`Chrome tabs keep fixed sections inline and controls reachable (${dark ? 'dark' : 'light'})`, async ({ page }, testInfo) => {
        const errors: string[] = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.setViewportSize({ width: 1400, height: 600 });
        await page.setContent(`<html class="${dark ? 'dark' : ''}"><head><style>${css}</style></head>
            <body><div id="fixture"></div></body></html>`);
        await page.addScriptTag({ content: script });
        const list = page.getByRole('tablist', { name: 'Open resources' });
        const active = page.getByRole('tab', { selected: true });
        await expect(active).toContainText('active.ts');
        await expect(active).toHaveCSS('border-top-left-radius', '10px');
        await expect(active).toHaveCSS('background-color', dark ? 'rgb(30, 30, 30)' : 'rgb(255, 255, 255)');
        await expect(active).toHaveCSS('border-right-width', '0px');
        const corner = await active.evaluate(node => {
            const style = getComputedStyle(node, '::before');
            return { background: style.backgroundImage, width: style.width, pointerEvents: style.pointerEvents };
        });
        expect(corner.background).toContain('radial-gradient');
        expect(corner.width).toBe('8px');
        expect(corner.pointerEvents).toBe('none');
        // Everything else keeps its saved order (workspace pages ahead of chat files).
        const labels = await page.locator('[data-testid^="unified-panel-tab-label-"]').allTextContents();
        expect(labels).toEqual([
            'Automation (2)', 'Git', 'Design', 'Plan', 'Documentation', 'a.ts', 'b.ts', 'c.ts', 'active.ts',
        ]);
        const sections = page.locator('[data-strip-section]');
        const tops = await sections.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().top));
        expect(new Set(tops).size).toBe(1);
        const listBox = (await list.boundingBox())!;
        const dividers = page.getByTestId('unified-panel-section-divider');
        await expect(dividers).toHaveCount(3);
        for (const divider of await dividers.all()) {
            const box = (await divider.boundingBox())!;
            expect(box.width).toBe(1);
            expect(box.y).toBeGreaterThanOrEqual(listBox.y);
            expect(box.y + box.height).toBeLessThanOrEqual(listBox.y + listBox.height);
        }
        await expect(page.locator('[data-testid^="unified-panel-group"]')).toHaveCount(0);
        await expect(page.getByRole('button', { name: 'Close Automation (2)' })).toHaveCount(0);
        await page.screenshot({ path: testInfo.outputPath('tabs.png') });

        const a = page.getByRole('tab').filter({ hasText: 'a.ts' });
        await a.click();
        await expect(a).toHaveAttribute('aria-selected', 'true');
        await expect(a).toHaveCSS('background-color', dark ? 'rgb(30, 30, 30)' : 'rgb(255, 255, 255)');
        await page.emulateMedia({ forcedColors: 'active' });
        await expect(a).toHaveCSS('outline-style', 'solid');
        await page.emulateMedia({ forcedColors: 'none' });
        await a.getByRole('button', { name: 'Close a.ts', exact: true }).click();
        await expect(a).toHaveCount(0);

        await page.getByRole('button', { name: 'Narrow panel' }).click();
        expect(await list.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);
        await expect(page.getByRole('button', { name: 'Open resource', exact: true })).toBeVisible();
        await expect(page.getByTestId('unified-panel-tab-strip')).toHaveCSS('height', '41px');
        expect(errors).toEqual([]);
    });
}
