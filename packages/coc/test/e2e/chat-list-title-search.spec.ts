/**
 * Chat list search (classic look) — Ctrl+F / ⌘F in a repo's Activity list finds chats by title as well as by
 * message: the chats whose title has the query first, then the message matches, each chat once.
 *
 * DOM contract (kept in sync with ChatListSearchBox.tsx and ChatListSearchResults.tsx):
 *   Search box:   [data-testid="queue-search-input"]
 *   Match count:  [data-testid="queue-search-count"]
 *   Results:      [data-section="search-results"] [data-testid="search-result-item"][data-task-id]
 *   Snippet:      [data-testid="search-snippet"]
 *   Nothing:      [data-testid="search-no-results"]
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test, expect, safeRmSync } from './fixtures/server-fixture';
import { seedProcess, seedWorkspace } from './fixtures/seed';
import { nowRelativeIso } from './fixtures/chat-groups-seed';
import { gotoActivity } from './fixtures/chat-folders-seed';
import type { Page } from '@playwright/test';

async function makeWorkspace(serverUrl: string, slug: string): Promise<{ wsId: string; cleanup: () => void }> {
    const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), `e2e-${slug}-`));
    const wsId = `${slug}-${Date.now().toString(36)}`;
    await seedWorkspace(serverUrl, wsId, slug, rootPath);
    return { wsId, cleanup: () => safeRmSync(rootPath) };
}

/**
 * A completed chat with its own title and, optionally, one user message. The message comes with the chat: the store
 * inserts it into conversation_turns, whose insert trigger adds it to the full-text index the search reads.
 */
async function seedChat(serverUrl: string, wsId: string, id: string, title: string, message?: string): Promise<void> {
    const at = nowRelativeIso(-5);
    await seedProcess(serverUrl, id, {
        type: 'chat',
        status: 'completed',
        workspaceId: wsId,
        customTitle: title,
        promptPreview: `Prompt of ${id}`,
        startTime: at,
        endTime: at,
        metadata: { type: 'chat', workspaceId: wsId, mode: 'ask' },
        conversationTurns: message ? [{ role: 'user', content: message, timestamp: at, turnIndex: 0, timeline: [] }] : [],
    });
}

const results = (page: Page) => page.locator('[data-section="search-results"] [data-testid="search-result-item"]');

async function searchFor(page: Page, query: string): Promise<void> {
    await page.locator('[data-testid="queue-search-input"]').fill(query);
}

test.describe('Chat list search — titles and messages', () => {
    let cleanup: () => void = () => {};

    test.afterEach(() => {
        cleanup();
        cleanup = () => {};
    });

    test('finds a chat by its title, by a message, by both, and shows when nothing matched', async ({ page, serverUrl }) => {
        const ws = await makeWorkspace(serverUrl, 'titlesearch');
        cleanup = ws.cleanup;

        await seedChat(serverUrl, ws.wsId, 'ts-title', 'Zebrafinch rollout');
        await seedChat(serverUrl, ws.wsId, 'ts-message', 'Weekly sync', 'We talked about the quokkaland migration.');
        await seedChat(serverUrl, ws.wsId, 'ts-both-message', 'Release notes', 'See the pelicanport docs.');
        await seedChat(serverUrl, ws.wsId, 'ts-both-title', 'Pelicanport cleanup', 'Pelicanport again.');

        await gotoActivity(page, serverUrl, ws.wsId);
        await expect(page.locator('[data-task-id="ts-title"]').first()).toBeVisible({ timeout: 10_000 });

        // Ctrl+F / ⌘F from the list opens its search box. The empty chat's composer in the detail pane has focus
        // when the page opens, and Ctrl+F there is the browser's own find, so first focus the list: its selected
        // scope tab, which focusing does not change.
        await page.getByRole('tablist', { name: 'Activity scope' }).getByRole('tab', { selected: true }).focus();
        await page.keyboard.press('ControlOrMeta+f');
        await expect(page.locator('[data-testid="queue-search-input"]')).toBeFocused();

        // Title only: no message has the word.
        await searchFor(page, 'Zebrafinch');
        await expect(results(page)).toHaveCount(1, { timeout: 10_000 });
        await expect(results(page).first()).toHaveAttribute('data-task-id', 'ts-title');
        await expect(page.locator('[data-testid="queue-search-count"]')).toHaveText('1');
        await expect(page.locator('[data-section="search-results"] [data-testid="search-snippet"]')).toHaveCount(0);

        // Message only: shown with its snippet, as before.
        await searchFor(page, 'quokkaland');
        await expect(results(page)).toHaveCount(1, { timeout: 10_000 });
        await expect(results(page).first()).toHaveAttribute('data-task-id', 'ts-message');
        await expect(page.locator('[data-section="search-results"] [data-testid="search-snippet"]')).toContainText('quokkaland');
        await expect(page.locator('[data-testid="queue-search-count"]')).toHaveText('1');

        // Both: the title match first and once, though its message matches too; then the other chat's message.
        // The count is every match: one title and two messages.
        await searchFor(page, 'pelicanport');
        await expect(results(page)).toHaveCount(2, { timeout: 10_000 });
        await expect(results(page).nth(0)).toHaveAttribute('data-task-id', 'ts-both-title');
        await expect(results(page).nth(1)).toHaveAttribute('data-task-id', 'ts-both-message');
        await expect(page.locator('[data-testid="queue-search-count"]')).toHaveText('3');

        // Nothing.
        await searchFor(page, 'nonexistentword');
        await expect(page.locator('[data-testid="search-no-results"]')).toBeVisible({ timeout: 10_000 });
        await expect(results(page)).toHaveCount(0);
        await expect(page.locator('[data-testid="queue-search-count"]')).toHaveText('0');
    });
});
