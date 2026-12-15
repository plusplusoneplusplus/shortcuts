/**
 * PR auto-fix repair prompts in a real browser, narrow side panel and wide.
 *
 * Mode: mock-e2e (real server; turns served through the chat RPC, like
 * relay-rows.spec.ts). Source:
 * packages/coc-dashboard/src/react/features/chat/conversation/RelayRow.tsx
 *
 * A repair turn carries `turnSource: { source: 'trigger', prAutoFix }` and
 * shows as one short "Auto-fix: … on #N" row that opens to the exact prompt.
 * The same prompt typed by the user stays the user's bubble.
 */
import { test, expect, type Page } from './fixtures/server-fixture';
import { request } from './fixtures/seed';
import { routeChatTurns } from './fixtures/chat-rpc';
import { buildCiFailurePrompt, buildConflictRepairPrompt } from '../../src/server/triggers/ci-failure-prompt';

const now = () => new Date().toISOString();
const PR_URL = 'https://github.com/example/repo/pull/1623';
const CONFLICT = buildConflictRepairPrompt({
    prNumber: 1623, prKey: '["github","github.com","example/repo",1623]', headRef: 'feature/auto-fix',
    headSha: 'a'.repeat(40), baseRef: 'main', baseSha: 'b'.repeat(40),
});
const CI = buildCiFailurePrompt(1602, [{ name: 'Linux / unit', detailsUrl: 'https://ci.example/run/1' }], 'feature/ci',
    'Error: expected 3 rows, got 2\n    at test/react/rows.test.tsx:42:9');

async function open(page: Page, serverUrl: string, width: number): Promise<void> {
    const id = `queue_autofix-${width}-${Date.now().toString(36)}`;
    await request(`${serverUrl}/api/processes`, { method: 'POST', body: JSON.stringify({
        id, promptPreview: 'Fix the queue reload', fullPrompt: 'Fix the queue reload', status: 'completed', startTime: now(), type: 'chat',
    }) });
    const trigger = (prAutoFix: object, i: number) => ({ source: 'trigger', triggerId: 'monitor', deliveryId: `d${i}`, prAutoFix });
    await routeChatTurns(page, id, [
        { role: 'user', content: 'Fix the queue reload', timestamp: now(), turnIndex: 0, timeline: [] },
        { role: 'assistant', content: 'Opened PR #1623.', timestamp: now(), turnIndex: 1, timeline: [] },
        { role: 'user', content: CONFLICT, timestamp: now(), turnIndex: 2, timeline: [],
            turnSource: trigger({ kind: 'conflict', prNumber: '1623', prUrl: PR_URL }, 2) },
        { role: 'assistant', content: 'Merged main into the branch and pushed.', timestamp: now(), turnIndex: 3, timeline: [] },
        { role: 'user', content: CI, timestamp: now(), turnIndex: 4, timeline: [],
            turnSource: trigger({ kind: 'ci', prNumber: '1602', prUrl: PR_URL.replace('1623', '1602'), failingChecks: 1 }, 4) },
        { role: 'assistant', content: 'Fixed the failing unit test.', timestamp: now(), turnIndex: 5, timeline: [] },
        // Typed by the user: same words, no trigger source.
        { role: 'user', content: CONFLICT, timestamp: now(), turnIndex: 6, timeline: [] },
        { role: 'assistant', content: 'That was a copy of the auto-fix prompt.', timestamp: now(), turnIndex: 7, timeline: [] },
    ]);
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${serverUrl}/#popout/activity/${encodeURIComponent(id)}`);
    await expect(page.getByText('That was a copy of the auto-fix prompt.')).toBeVisible({ timeout: 15000 });
}

for (const [name, width] of [['narrow side panel', 380], ['wide view', 1400]] as const) {
    test(`auto-fix prompts are compact rows in the ${name}`, async ({ page, serverUrl }, testInfo) => {
        await open(page, serverUrl, width);
        const rows = page.locator('[data-testid="relay-row"][data-relay-kind="autofix"]');
        await expect(rows).toHaveCount(2);
        await expect(rows.getByTestId('relay-row-summary')).toHaveText([
            'Auto-fix: merge conflict on #1623', 'Auto-fix: 1 failing check on #1602']);
        await expect(rows.first().getByTestId('relay-pr-link')).toHaveAttribute('href', PR_URL);

        // Collapsed: one line, inside the column, prompt hidden.
        for (const row of await rows.all()) {
            const box = (await row.boundingBox())!;
            expect(box.height).toBeLessThan(40);
            expect(box.width).toBeLessThanOrEqual(width);
        }
        await expect(rows.first()).not.toContainText('explicitly authorized');
        await rows.first().scrollIntoViewIfNeeded();
        await page.screenshot({ path: testInfo.outputPath(`collapsed-${width}.png`), fullPage: true });

        // Opened: the whole prompt, as sent.
        await rows.first().getByTestId('relay-row-summary').click();
        await expect(rows.first().getByTestId('relay-item-text')).toContainText('This existing-PR repair is explicitly authorized.');
        await expect(rows.first().getByTestId('relay-item-text')).toContainText('After pushing, report the new head SHA');
        await expect(rows.first().getByTestId('relay-show-more')).toHaveCount(0);
        await rows.nth(1).getByTestId('relay-row-summary').click();
        await expect(rows.nth(1).getByTestId('relay-item-text')).toContainText('expected 3 rows, got 2');
        await page.screenshot({ path: testInfo.outputPath(`expanded-${width}.png`), fullPage: true });
        await rows.first().getByTestId('relay-row-summary').click();
        await expect(rows.first().getByTestId('relay-item-text')).toHaveCount(0);

        // The typed lookalike is still the user's own message.
        await expect(page.locator('[data-testid="relay-row"]')).toHaveCount(2);
        await expect(page.locator('.turn-bubble', { hasText: 'Provider-qualified PR' })).toHaveCount(1);
    });
}
