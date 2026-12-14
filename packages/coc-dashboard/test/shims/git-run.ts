import { vi } from 'vitest';

// Git writes go over GitService.Run, but component tests fake them as
// `client.git.<op>` on the clone-aware client they hand in. Route `gitRun(client)`
// to that fake; Run-only ops map onto the old merge/rebase continue/abort names.
// Tests of the RPC module itself call `vi.unmock` on it.
vi.mock('../../src/react/api/gitRun', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/gitRun')>();
    return {
        ...actual,
        gitRun: ((client: { git: Record<string, (...args: unknown[]) => unknown> }) => client.git) as unknown as typeof actual.gitRun,
    };
});
