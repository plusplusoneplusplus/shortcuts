import { vi } from 'vitest';

// Repo list badges first try one ProjectService.ListRepos `badges` per server
// (api/badgeCounts). Component tests fake the per-repo unread and Ralph
// calls instead, so answer "not supported" here: ReposContext then falls
// back to those per-repo calls. Tests of the batched path override
// `fetchBadgeCounts`; tests of api/badgeCounts itself call `vi.unmock`.
vi.mock('../../src/react/api/badgeCounts', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/badgeCounts')>();
    return { ...actual, fetchBadgeCounts: vi.fn(async () => undefined) };
});
