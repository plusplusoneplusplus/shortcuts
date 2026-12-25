import { Code, createClient, createRouterTransport } from '@connectrpc/connect';
import { expect, it } from 'vitest';
import { ReviewTestingService, ReviewTestState } from '../src';
import { createMockReviewTestingService } from '../src/mock/mock-review-testing';

const connect = () => createClient(ReviewTestingService, createRouterTransport(router => {
    router.service(ReviewTestingService, createMockReviewTestingService());
}));

it('the mock ReviewTestingService runs a review test to its end', async () => {
    const client = connect();
    const start = { repoId: 'app', reviewers: [{ provider: 'claude' }, { provider: 'codex' }] };
    await expect(client.startReviewTest(start)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    const { bugs } = await client.listPastBugs({ repoId: 'app' });
    await client.setReviewTestCases({ repoId: 'app', fixCommitShas: bugs.map(bug => bug.fix!.commitSha) });
    let test = (await client.startReviewTest(start)).test!;
    expect([test.state, test.reviews.length]).toEqual([ReviewTestState.RUNNING, 12]);
    await expect(client.startReviewTest(start)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    for (let read = 0; read < 12; read++) {test = (await client.getReviewTest({ repoId: 'app' })).test!;}
    expect(test.state).toBe(ReviewTestState.DONE);
    expect(test.scores.map(score => [score.caughtBugs, score.bugs, score.cleanPullRequests])).toEqual([[3, 3, 3], [1, 3, 3]]);

    await client.startReviewTest(start);
    expect((await client.stopReviewTest({ repoId: 'app' })).test!.state).toBe(ReviewTestState.STOPPED);
    expect((await client.getReviewTest({ repoId: 'other' })).test).toBeUndefined();
});

it('the mock ReviewTestingService pages through past bugs and keeps the picked ones', async () => {
    const client = connect();
    const first = await client.listPastBugs({ repoId: 'app', pageSize: 2 });
    expect([first.bugs.length, first.checkedFixes, first.totalFixes]).toEqual([2, 2, 3]);
    const last = await client.listPastBugs({ repoId: 'app', pageSize: 2, pageToken: first.nextPageToken });
    expect([last.bugs.length, last.nextPageToken]).toEqual([1, '']);

    const { cases } = await client.setReviewTestCases({ repoId: 'app', fixCommitShas: [last.bugs[0].fix!.commitSha] });
    expect([cases!.bugs, cases!.clean.length]).toEqual([last.bugs, 1]);
    expect((await client.getReviewTestCases({ repoId: 'app' })).cases).toEqual(cases);
    expect((await client.getReviewTestCases({ repoId: 'other' })).cases!.bugs).toEqual([]);
    await expect(client.setReviewTestCases({ repoId: 'app', fixCommitShas: ['x'] })).rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(client.listPastBugs({})).rejects.toMatchObject({ code: Code.InvalidArgument });
});

it('the mock ReviewTestingService learns rules from missed bugs and opens them as a pull request', async () => {
    const client = connect();
    const app = { repoId: 'app' };
    await expect(client.startReviewRuleTest(app)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    const { bugs } = await client.listPastBugs(app);
    await client.setReviewTestCases({ ...app, fixCommitShas: bugs.map(bug => bug.fix!.commitSha) });
    await client.startReviewTest({ ...app, reviewers: [{ provider: 'claude' }, { provider: 'codex' }] });
    for (let read = 0; read < 12; read++) {await client.getReviewTest(app);}
    await expect(client.startReviewRuleTest({ ...app, reviewer: 0 })).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect((await client.startReviewRuleTest({ ...app, reviewer: 1 })).ruleTest!.state).toBe(ReviewTestState.RUNNING);
    await client.getReviewTest(app);
    const { ruleTest } = await client.getReviewTest(app);
    expect([ruleTest!.state, ruleTest!.before!.caughtBugs, ruleTest!.after!.caughtBugs, ruleTest!.after!.bugs]).toEqual([ReviewTestState.DONE, 1, 2, 2]);
    await expect(client.createReviewRulesPullRequest({ ...app, rules: [' '] })).rejects.toMatchObject({ code: Code.InvalidArgument });
    expect((await client.createReviewRulesPullRequest({ ...app, rules: ruleTest!.rules })).ruleTest!.pullRequestUrl).toContain('/pull/');
});
