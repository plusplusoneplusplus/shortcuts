/**
 * The "Previous message" pill over a conversation that is scrolled up: it goes to the start of the message being
 * read, then back one message per click, landing clear of the pill.
 * Source: packages/coc-dashboard/src/react/features/chat/conversation/PreviousMessageButton.tsx
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Page } from '@playwright/test';
import { test, expect, safeRmSync } from './fixtures/server-fixture';
import { seedQueueTask, seedWorkspace } from './fixtures/seed';

const SCROLLER = '[data-testid="activity-chat-conversation"]';

/** How far message `index` starts below the top of the conversation. */
function startOf(page: Page, index: number): Promise<number> {
    return page.locator(SCROLLER).evaluate((el, i) => {
        const section = el.querySelectorAll('[data-conversation-section]')[i];
        return Math.round(section.getBoundingClientRect().top - el.getBoundingClientRect().top);
    }, index);
}

test.describe('Previous message button', () => {
    test.use({ viewport: { width: 800, height: 600 } });

    test('goes back one message per click from inside a long reply', async ({ page, serverUrl, mockAI }) => {
        const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-previous-message-'));
        const wsId = `previous-${Date.now().toString(36)}`;
        try {
            await seedWorkspace(serverUrl, wsId, 'previous', rootPath);
            const paragraphs = (name: string) => Array.from({ length: 40 }, (_, i) => `${name} paragraph ${i}.`).join('\n\n');
            mockAI.mockSendMessage.mockResolvedValueOnce({ success: true, sessionId: 'sess-previous', response: paragraphs('First') });
            mockAI.mockSendMessage.mockResolvedValueOnce({ success: true, sessionId: 'sess-previous', response: paragraphs('Second') });
            const task = await seedQueueTask(serverUrl, { repoId: wsId, payload: { workspaceId: wsId, prompt: 'First question' } });
            await page.goto(`${serverUrl}/#repos/${encodeURIComponent(wsId)}/activity/${encodeURIComponent(`queue_${task.id as string}`)}`);
            await expect(page.locator('.chat-message.assistant').last()).toContainText('First paragraph 39', { timeout: 15_000 });
            await expect(page.locator('.streaming-indicator')).toHaveCount(0, { timeout: 15_000 });
            await page.fill('[data-testid="activity-chat-input"]', 'Second question');
            await page.keyboard.press('Enter');
            await expect(page.locator('.chat-message.assistant').last()).toContainText('Second paragraph 39', { timeout: 15_000 });
            await expect(page.locator('.streaming-indicator')).toHaveCount(0, { timeout: 15_000 });

            const button = page.getByTestId('previous-message-btn');
            await expect(button).toBeHidden();
            await page.locator(SCROLLER).hover();
            await page.mouse.wheel(0, -400);
            await expect(button).toBeVisible();

            // The start of the reply being read, then the question above it.
            await button.click();
            await expect.poll(() => startOf(page, 3)).toBe(48);
            await button.click();
            await expect.poll(() => startOf(page, 2)).toBe(48);
            // Two quick clicks: back past the first reply to the first message.
            await button.click();
            await button.click();
            await expect.poll(() => page.locator(SCROLLER).evaluate(el => el.scrollTop)).toBeLessThan(5);
            await expect(button).toBeHidden();
            await expect(page.getByTestId('scroll-to-bottom-btn')).toHaveClass(/visible/);
        } finally {
            safeRmSync(rootPath);
        }
    });
});
