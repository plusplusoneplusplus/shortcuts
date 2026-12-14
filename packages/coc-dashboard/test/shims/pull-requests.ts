import { vi } from 'vitest';

// Pull request threads, reviewers, commits, checks and auto-merge go over
// PullRequestService (api/pullRequests), but component tests fake them as
// `client.pullRequests.<op>ForOrigin`. Route `prReads(client)` to that fake.
// Tests of the RPC module itself call `vi.unmock` on it.
vi.mock('../../src/react/api/pullRequests', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/pullRequests')>();
    return {
        ...actual,
        prReads: ((client: { pullRequests: Record<string, (...args: unknown[]) => unknown> }) => client.pullRequests) as unknown as typeof actual.prReads,
    };
});
