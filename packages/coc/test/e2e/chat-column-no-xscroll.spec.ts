/**
 * The chat conversation column (project orchestrator chat, threads, any chat)
 * must never scroll sideways. A relay row's long delivery error used to refuse
 * to shrink and widened the column, so a horizontal scrollbar appeared above
 * the composer and messages were cut off on the left.
 *
 * Renders the real scroller class, RelayRow and turn bubbles with the built
 * stylesheet in Chromium. Sources:
 * packages/coc-dashboard/src/react/features/chat/ConversationArea.tsx
 * packages/coc-dashboard/src/react/features/chat/conversation/RelayRow.tsx
 */
import { test, expect } from '@playwright/test';
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const ERROR = 'Remote server rejected the follow-up (HTTP 404). No follow-up was admitted.';
const TABLE = '| Area | What changed | Status |\n|---|---|---|\n| sandbox_cleanup_long_identifier_name | Removing the sandbox keeps the chat history readable and deletes the workspace | merged |';

let script: string;
let css: string;
test.beforeAll(async () => {
    css = await readFile(path.resolve('../coc-dashboard/dist/bundle.css'), 'utf8');
    const result = await build({
        stdin: {
            resolveDir: process.cwd(), loader: 'tsx', contents: `
                import React from 'react';
                import { createRoot } from 'react-dom/client';
                import { conversationScrollClass, pinScrollLeft } from '../coc-dashboard/src/react/features/chat/ConversationArea';
                import { RelayRow } from '../coc-dashboard/src/react/features/chat/conversation/RelayRow';
                import { ConversationTurnBubble } from '../coc-dashboard/src/react/features/chat/conversation/ConversationTurnBubble';
                const at = '2026-12-15T05:00:00Z';
                const thread = { orchestrator: false, title: 'Explain deleted sandbox follow-ups', href: '#repos/ws/chats/t1' };
                createRoot(document.getElementById('fixture')).render(
                    <div data-testid="scroller" className={conversationScrollClass('inline')} onScroll={pinScrollLeft}>
                        <ConversationTurnBubble wsId="ws" taskId="c" turnIndex={0} turn={{ role: 'user', content: 'What happens if I message a thread whose sandbox was deleted?', timestamp: at, timeline: [] }} />
                        <RelayRow wsId="ws" defaultOpen={false} items={[{ key: 'e', kind: 'sent', target: thread, content: 'Reopen the thread.', error: ${JSON.stringify(ERROR)} }]} />
                        <ConversationTurnBubble wsId="ws" taskId="c" turnIndex={1} turn={{ role: 'assistant', content: ${JSON.stringify('CoC should create a new sandbox.\n\n' + TABLE + '\n\n```\nconst veryLongLine = "' + 'x'.repeat(160) + '";\n```\n\nhttps://example.com/' + 'a'.repeat(120))}, timestamp: at, timeline: [] }} />
                    </div>
                );
            `,
        },
        bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
        conditions: ['production'], loader: { '.css': 'empty', '.ttf': 'dataurl' },
        alias: { '@spa/features': '../coc-dashboard/src/react/features', '@spa/ui': '../coc-dashboard/src/react/ui', '@spa/shared': '../coc-dashboard/src/react/shared' },
    });
    script = result.outputFiles[0].text;
});

test('the chat column never scrolls sideways, even with a long relay error, table or code', async ({ page }) => {
    await page.route('http://column.test/**', route => route.fulfill(
        new URL(route.request().url()).pathname === '/'
            ? { contentType: 'text/html', body: '<html><body style="margin:0"><div id="fixture" style="width:360px;height:700px;display:flex;flex-direction:column"></div></body></html>' }
            : { json: {} },
    ));
    await page.goto('http://column.test/');
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: script });
    const scroller = page.getByTestId('scroller');
    await expect(page.getByTestId('relay-row-error')).toBeVisible();
    await expect(page.locator('table')).toBeVisible();

    for (const width of [360, 300]) {
        await page.locator('#fixture').evaluate((el, w) => { el.style.width = `${w}px`; }, width);
        const m = await scroller.evaluate(el => {
            const box = el.getBoundingClientRect();
            const row = el.querySelector<HTMLElement>('[data-testid="relay-row"]')!;
            const error = el.querySelector<HTMLElement>('[data-testid="relay-row-error"]')!;
            return {
                overflowX: getComputedStyle(el).overflowX,
                // Nothing in the column is wider than the column itself.
                contentOverflow: el.scrollWidth - el.clientWidth,
                rowOverflow: row.scrollWidth - row.clientWidth,
                errorRight: error.getBoundingClientRect().right - box.right,
                errorTitle: error.getAttribute('title'),
            };
        });
        expect(m.overflowX, String(width)).toBe('hidden');
        expect(m.contentOverflow, String(width)).toBeLessThanOrEqual(0);
        expect(m.rowOverflow, String(width)).toBeLessThanOrEqual(0);
        expect(m.errorRight, String(width)).toBeLessThanOrEqual(0);
        expect(m.errorTitle).toBe(ERROR);
    }

    // Even a programmatic nudge (focus, scrollIntoView, selection drag) snaps back.
    await scroller.evaluate(el => { el.style.paddingRight = '0'; el.firstElementChild!.setAttribute('style', 'width:900px'); el.scrollLeft = 200; });
    await expect.poll(() => scroller.evaluate(el => el.scrollLeft)).toBe(0);
});
