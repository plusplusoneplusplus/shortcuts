import { Code, createClient, createRouterTransport } from '@connectrpc/connect';
import { expect, it } from 'vitest';
import { ReviewTestingService } from '../src';
import { createMockReviewTestingService } from '../src/mock/mock-review-testing';

it('the mock ReviewTestingService pages through past bugs and keeps the picked ones', async () => {
    const client = createClient(ReviewTestingService, createRouterTransport(router => {
        router.service(ReviewTestingService, createMockReviewTestingService());
    }));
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
