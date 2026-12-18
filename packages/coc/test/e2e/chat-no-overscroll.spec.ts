/**
 * The chat can't be scrolled past its last message into blank space.
 *
 * Absolutely positioned content inside the conversation (the checklist card's
 * sr-only "Done:" labels) anchored to the region around the scroller, and that
 * region was itself scrollable (`overflow-x: hidden` makes the other axis
 * `auto`). Wheeling at the bottom of the chat then scrolled the whole
 * conversation up and left an empty area under the checklist.
 * Source: packages/coc-dashboard/src/react/features/chat/ConversationArea.tsx
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test, expect, safeRmSync } from './fixtures/server-fixture';
import { seedQueueTask, seedWorkspace } from './fixtures/seed';

const SCROLLER = '[data-testid="activity-chat-conversation"]';

test.describe('chat scroll ends at the last message', () => {
    test.use({ viewport: { width: 933, height: 700 } });

    test('a checklist card under a long reply adds no scrollable blank space', async ({ page, serverUrl, mockAI }) => {
        const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-no-overscroll-'));
        const wsId = `overscroll-${Date.now().toString(36)}`;
        let finish: (() => void) | undefined;
        try {
            await seedWorkspace(serverUrl, wsId, 'overscroll', rootPath);
            mockAI.mockSendMessage.mockImplementation(async (opts: any) => {
                opts.onStreamingChunk?.(Array.from({ length: 40 }, (_, i) => `Paragraph ${i} of the reply.`).join('\n\n'));
                const parameters = { title: 'Finish the work', steps: [1, 2, 3, 4].map(i => ({ text: `Step ${i}`, status: 'done' })) };
                opts.onToolEvent?.({ type: 'tool-start', toolCallId: 'tc-checklist', toolName: 'update_checklist', parameters });
                opts.onToolEvent?.({ type: 'tool-complete', toolCallId: 'tc-checklist', toolName: 'update_checklist', parameters, result: 'ok' });
                await new Promise<void>(resolve => { finish = resolve; });
                return { success: true, response: 'Done.', sessionId: 'sess-overscroll' };
            });
            const task = await seedQueueTask(serverUrl, { repoId: wsId, payload: { workspaceId: wsId, prompt: 'Question' } });
            await page.goto(`${serverUrl}/#repos/${encodeURIComponent(wsId)}/activity/${encodeURIComponent(`queue_${task.id as string}`)}`);
            await expect(page.getByTestId('chat-checklist-card')).toBeVisible({ timeout: 20_000 });

            const region = () => page.locator(SCROLLER).evaluate(el => {
                const outer = el.parentElement!;
                return { overflow: outer.scrollHeight - outer.clientHeight, top: outer.scrollTop };
            });
            // Only the conversation scrolls; the region around it has nothing to scroll.
            await expect.poll(async () => (await region()).overflow).toBe(0);

            // Wheeling down past the end leaves the checklist resting on the bottom.
            await page.locator(SCROLLER).hover();
            await page.mouse.wheel(0, 3000);
            await page.waitForTimeout(300);
            expect((await region()).top).toBe(0);
            const gap = await page.locator(SCROLLER).evaluate(el => {
                const card = el.querySelector('[data-testid="chat-checklist-card"]')!.getBoundingClientRect();
                return Math.round(el.getBoundingClientRect().bottom - card.bottom);
            });
            expect(gap).toBeLessThanOrEqual(24);
        } finally {
            finish?.();
            safeRmSync(rootPath);
        }
    });
});
