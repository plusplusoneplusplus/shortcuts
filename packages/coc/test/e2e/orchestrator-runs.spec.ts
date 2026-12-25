/**
 * Messages in a row from the orchestrator fold into one "N messages from orchestrator" row, which opens in view.
 *
 * Renders the real ConversationArea with the built stylesheet and scrolls it in Chromium (like
 * relay-row-layout.spec.ts). Source: packages/coc-dashboard/src/react/features/chat/ConversationArea.tsx
 */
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
                import React, { useRef } from 'react';
                import { createRoot } from 'react-dom/client';
                import { ConversationArea } from '../coc-dashboard/src/react/features/chat/ConversationArea';
                import { useStickToBottom } from '../coc-dashboard/src/react/features/chat/hooks/useStickToBottom';
                const turns = [];
                const add = (role, content, extra) => turns.push({ role, content, timestamp: '2026-01-15T14:19:00Z', turnIndex: turns.length, timeline: [], ...extra });
                const relayed = content => add('user', content, { turnSource: { source: 'chat', chatId: 'o', workspaceId: 'ws', title: 'Orchestrator', role: 'orchestrator' } });
                relayed('**Task:** check the basics on both machines.');
                add('assistant', 'Both machines are checked.\\n\\n'.repeat(12));
                for (let i = 1; i <= 22; i++) relayed('PR ' + (2900 + i) + ' merged. Pull main before the next run.');
                add('user', 'and free up the space.');
                add('assistant', 'Freed 41 GB.');
                for (let i = 1; i <= 27; i++) relayed('Thread ' + i + ' finished its build. The machine is yours.');
                function Chat() {
                    const scrollRef = useRef(null);
                    useStickToBottom(scrollRef, 't', true);
                    return <ConversationArea loading={false} error={null} turns={turns} pendingQueue={[]} isScrolledUp={false} scrollRef={scrollRef}
                        onScrollToBottom={() => {}} isPending={false} task={{ status: 'completed' }} fullTask={null} onCancel={() => {}} onMoveToTop={() => {}}
                        variant="inline" taskId="t" wsId="ws" />;
                }
                createRoot(document.getElementById('fixture')).render(<Chat />);
            `,
        },
        bundle: true, write: false, format: 'iife', platform: 'browser',
        loader: { '.css': 'empty', '.ttf': 'empty', '.woff': 'empty', '.woff2': 'empty' },
    });
    script = result.outputFiles[0].text;
});

test('a run at the end of the chat opens in view and closes again', async ({ page }) => {
    await page.setViewportSize({ width: 760, height: 700 });
    // An origin of its own, for the page's storage.
    await page.route('http://fixture.test/**', route => route.fulfill({ contentType: 'text/html', body: '<div id="fixture" style="height:100vh;display:flex;flex-direction:column"></div>' }));
    await page.goto('http://fixture.test/');
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: script });
    const runs = page.getByTestId('orchestrator-run');
    const rows = page.getByTestId('relay-row-summary');
    await expect(runs).toHaveText(['22 messages from orchestrator', '27 messages from orchestrator']);
    // The first message stands alone, so it keeps its own row.
    await expect(rows).toHaveCount(1);
    await expect(runs.last()).toBeInViewport();
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/closed.png` });

    await runs.last().click();
    await expect(rows).toHaveCount(28);
    // Following the end of the chat would scroll the row and its first messages away.
    await page.waitForTimeout(300);
    await expect(runs.last()).toBeInViewport();
    await expect(page.getByText('Thread 1 finished its build.')).toBeInViewport();
    await expect(page.getByText('Thread 5 finished its build.')).toBeInViewport();
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/open.png` });

    await runs.last().click();
    await expect(rows).toHaveCount(1);
});
