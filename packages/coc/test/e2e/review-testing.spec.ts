/** The Review testing page: past bugs come from a real Git history, the reviews are scripted. */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { expect, safeRmSync, test } from './fixtures/server-fixture';
import { seedWorkspace, updateServerSettings } from './fixtures/seed';
import { MOCK_PR_OPEN } from './fixtures/pr-fixtures';
import { setupPrRoutes } from './fixtures/pr-mock';
import { gotoWorkspace } from './fixtures/remote-shell';
import { expandPrPanel, openPrPanel } from './fixtures/pr-navigation';
import { routeRepoGit } from './fixtures/repo-git-rpc';

const HISTORY = [
    ['Start', 'README.md', 'hi\n'],
    ['Retry failed uploads (#1)', 'upload.ts', 'retry(1);\n'],
    ['Cache the repo list (#2)', 'cache.ts', 'keepForever();\n'],
    ['Show the branch in the title (#3)', 'title.ts', 'branch();\n'],
    ['Remember the last tab (#4)', 'tab.ts', 'remember();\n'],
    ['Fix uploads sent twice (#5)', 'upload.ts', 'retryOnce();\n'],
    ['Fix stale repo names (#6)', 'cache.ts', 'keepAnHour();\n'],
];

test('finds the past bugs of a repo and shows how the reviewers did on them', async ({ page, serverUrl }, testInfo) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-review-testing-'));
    const repoId = 'ws-review-testing';
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd: dir });
    try {
        git('init', '-q', '-b', 'main');
        for (const [title, file, text] of HISTORY) {
            fs.writeFileSync(path.join(dir, file), text);
            git('add', '.');
            git('commit', '-qm', title);
        }
        await seedWorkspace(serverUrl, repoId, 'review-testing-project', dir);
        expect((await updateServerSettings(serverUrl, { 'features.reviewTesting': true })).status).toBe(200);
        await routeRepoGit(page, repoId, { branch: 'main' });
        await setupPrRoutes(page, serverUrl, repoId, { pullRequests: [MOCK_PR_OPEN] });

        let cases: any;
        let reads = 0;
        await page.route('**/rpc/coc.v1.ReviewTestingService/SetReviewTestCases', async route => {
            const response = await route.fetch();
            cases = (await response.json()).cases;
            await route.fulfill({ response });
        });
        const answer = (isDone: boolean) => {
            const review = (reviewer: number, one: any, bug?: any) => ({
                reviewer, commitSha: one.commitSha, state: isDone ? 'TEST_REVIEW_STATE_DONE' : 'TEST_REVIEW_STATE_PENDING',
                ...(isDone && bug ? { caughtFixShas: [bug.fix.commitSha], findings: [{ path: 'upload.ts', line: 1, isSerious: true, text: 'A slow upload is sent a second time.' }] } : {}),
            });
            const score = isDone ? { bugs: 2, cleanPullRequests: 2, seconds: 95 } : {};
            return { test: {
                state: isDone ? 'REVIEW_TEST_STATE_DONE' : 'REVIEW_TEST_STATE_RUNNING', cases,
                scores: [
                    { reviewer: { provider: 'copilot' }, ...score, ...(isDone ? { caughtBugs: 1, falseAlarms: 1 } : {}) },
                    { reviewer: { provider: 'codex' }, ...score },
                ],
                reviews: [0, 1].flatMap(reviewer => [
                    ...cases.bugs.map((bug: any, at: number) => review(reviewer, bug.cause, reviewer === 0 && at === 0 ? bug : undefined)),
                    ...cases.clean.map((one: any) => review(reviewer, one)),
                ]),
            } };
        };
        await page.route('**/rpc/coc.v1.ReviewTestingService/StartReviewTest', route => route.fulfill({ json: answer(false) }));
        let ruleTest: any;
        await page.route('**/rpc/coc.v1.ReviewTestingService/GetReviewTest', route => (cases ? route.fulfill({ json: { ...answer(++reads > 0), ruleTest } }) : route.fallback()));
        await page.route('**/rpc/coc.v1.ReviewTestingService/StartReviewRuleTest', route => {
            const score = { reviewer: { provider: 'codex' }, bugs: 9, cleanPullRequests: 9, seconds: 95 };
            ruleTest = {
                state: 'REVIEW_TEST_STATE_DONE', doneReviews: 18, totalReviews: 18, learnedFrom: [cases.bugs[1]],
                rules: ['When data is cached, check what makes it old; otherwise users keep seeing names that are gone.', 'When a request is retried, check that the server can tell the second one from the first.'],
                before: { ...score, caughtBugs: 1 }, after: { ...score, caughtBugs: 8, falseAlarms: 2, isClearlyBest: true },
            };
            return route.fulfill({ json: { ruleTest } });
        });
        await page.route('**/rpc/coc.v1.ReviewTestingService/CreateReviewRulesPullRequest', route => {
            ruleTest = { ...ruleTest, pullRequestUrl: 'https://github.com/acme/app/pull/7' };
            return route.fulfill({ json: { ruleTest } });
        });

        await gotoWorkspace(page, serverUrl, repoId);
        await openPrPanel(page);
        await expandPrPanel(page);
        await page.getByTestId('review-testing-open').click();
        await page.getByTestId('review-testing-find').click();
        const bugs = page.getByTestId('review-testing-bug');
        await expect(bugs).toHaveCount(2);
        await expect(bugs.first()).toContainText('#2 Cache the repo list');
        await expect(bugs.first()).toContainText('#6 Fix stale repo names');
        await expect(page.getByTestId('review-testing-run')).toBeEnabled();
        await page.screenshot({ path: testInfo.outputPath('past-bugs.png') });

        await page.getByTestId('review-testing-run').click();
        await expect(page.getByTestId('review-testing-verdict')).toHaveText('0 of 8 reviews done');
        await page.screenshot({ path: testInfo.outputPath('running.png') });
        await expect(page.getByTestId('review-testing-verdict')).toHaveText('Too close to call.', { timeout: 10_000 });
        await expect(page.getByTestId('review-testing-score').first()).toContainText('1 of 2');
        await page.getByTestId('review-testing-change').first().locator('summary').click();
        await expect(page.getByText('A slow upload is sent a second time.')).toBeVisible();
        await page.screenshot({ path: testInfo.outputPath('results.png') });
        await page.getByTestId('review-testing-change').first().locator('summary').click();
        await page.getByTestId('review-testing-suggest').click();
        await expect(page.getByTestId('review-testing-rules-verdict')).toHaveText('The rules clearly help.');
        await expect(page.getByTestId('review-testing-rule')).toHaveCount(2);
        await page.getByTestId('review-testing-rules').screenshot({ path: testInfo.outputPath('rules.png') });
        await page.getByTestId('review-testing-open-rules').click();
        await expect(page.getByRole('link', { name: 'View pull request' })).toBeVisible();
        await page.setViewportSize({ width: 390, height: 844 });
        await expect(page.getByRole('button', { name: 'Back' })).toBeVisible();
        await expect(page.getByTestId('review-testing-verdict')).toBeVisible();
        await page.screenshot({ path: testInfo.outputPath('phone.png') });
        await page.getByTestId('review-testing-rules').screenshot({ path: testInfo.outputPath('phone-rules.png') });
    } finally {
        safeRmSync(dir);
    }
});
