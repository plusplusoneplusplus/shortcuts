import { execSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { expect, safeRmSync, test } from './fixtures/server-fixture';
import { seedWorkspace, updateServerSettings } from './fixtures/seed';
import { MOCK_PR_DIFF, MOCK_PR_OPEN } from './fixtures/pr-fixtures';
import { setupPrRoutes } from './fixtures/pr-mock';
import { gotoWorkspace } from './fixtures/remote-shell';
import { openPrPanel } from './fixtures/pr-navigation';
import { routeRepoGit } from './fixtures/repo-git-rpc';

test('Review asks the picked provider and shows its findings in the chat of the pull request', async ({ page, serverUrl, mockAI }, testInfo) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-pr-review-'));
    const repoId = 'ws-pr-review';
    const pr = { ...MOCK_PR_OPEN, baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40) };
    mockAI.mockSendMessage.mockImplementation(async () => ({
        success: true,
        sessionId: 'review-session',
        response: '**Error** · `src/retry.ts:42` · the last attempt is never made\n\nWhen `limit` is 1 the loop ends before the first call. Use `<=`.',
    }));
    try {
        execSync('git init', { cwd: dir, stdio: 'ignore' });
        await seedWorkspace(serverUrl, repoId, 'pr-review-project', dir);
        expect((await updateServerSettings(serverUrl, { 'features.reviewTesting': true })).status).toBe(200);
        await routeRepoGit(page, repoId, { branch: 'main' });
        await setupPrRoutes(page, serverUrl, repoId, { pullRequests: [pr], prDetail: pr, diff: MOCK_PR_DIFF });

        await gotoWorkspace(page, serverUrl, repoId);
        await openPrPanel(page);
        await page.getByTestId('pr-row').first().click();
        await page.getByTestId('pr-review-button').click();
        await expect(page.getByTestId('pr-review-with-copilot')).toBeVisible();
        await page.screenshot({ path: testInfo.outputPath('review-menu.png') });
        await page.getByTestId('pr-review-with-copilot').click();

        await expect(page.getByTestId('pr-chat-panel')).toContainText('the last attempt is never made', { timeout: 20_000 });
        await page.screenshot({ path: testInfo.outputPath('review-findings.png') });
        const [{ prompt }] = mockAI.mockSendMessage.calls[0] as [{ prompt: string }];
        expect(prompt).toContain(`git show ${pr.baseSha}:REVIEW.md`);
        expect(prompt).toContain(`git diff ${pr.baseSha}...${pr.headSha}`);
    } finally {
        safeRmSync(dir);
    }
});
