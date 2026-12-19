import { beforeEach, describe, expect, it, vi } from 'vitest';

const git = vi.hoisted(() => ({
    getRepository: vi.fn(),
    getPullRequests: vi.fn(),
    getPullRequestById: vi.fn(),
}));
const sdk = vi.hoisted(() => ({ getGitApi: vi.fn() }));

// The service calls Azure DevOps through coc-native's Rust client; route its
// SDK-named methods to the fakes, with the SDK's positional arguments, and its
// resource-area lookup to sdk.getGitApi. The adapter (checks) is covered in Rust.
const sdkArguments: Record<string, string[]> = {
    'git.getRepository': ['repositoryId', 'project'],
    'git.getPullRequests': ['repositoryId', 'searchCriteria', 'project', '$skip', '$top'],
    'git.getPullRequestById': ['pullRequestId', 'project'],
};
vi.mock('@plusplusoneplusplus/coc-native', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>()),
    resolveAdoAccessTokenValue: vi.fn(async () => 'test-token'),
    createAdoPullRequestsAdapter: vi.fn(() => ({ getChecks: async () => [] })),
    NativeAdoRestClient: vi.fn(function () {
        return {
            resourceAreaUrl: async () => { await sdk.getGitApi(); return 'https://dev.azure.com/org'; },
            request: async (method: string, params: Record<string, unknown>) => {
                const names = sdkArguments[method];
                const operation = (git as unknown as Record<string, ((...args: unknown[]) => unknown) | undefined>)[method.slice('git.'.length)];
                if (!names || !operation) throw new Error(`unexpected Azure DevOps method ${method}`);
                const result = await operation(...names.map(name => params[name]));
                return { statusCode: 200, result: method === 'git.getPullRequests' && result ? { value: result } : result };
            },
        };
    }),
}));

import {
    createPrProviderClientFactory,
    parsePrQueryRequest,
    runPrQuery,
} from '../../../src/server/git/query-pull-requests-service';

const pr = {
    pullRequestId: 42, title: 'PR', status: 1,
    lastMergeSourceCommit: { commitId: 'head' },
    repository: { id: 'repo-id', name: 'repo', project: { id: 'project-id', name: 'project' } },
};

const run = (args: Record<string, unknown> = {}, signal?: AbortSignal) => runPrQuery(
    parsePrQueryRequest({ provider: 'ado', repository: 'org/project/repo', ...args }),
    { createClient: createPrProviderClientFactory('/unused'), signal },
) as Promise<any>;

beforeEach(() => {
    vi.resetAllMocks();
    sdk.getGitApi.mockResolvedValue(git);
    git.getRepository.mockResolvedValue({ id: 'repo-id', project: { id: 'project-id' } });
    git.getPullRequests.mockResolvedValue([pr]);
    git.getPullRequestById.mockResolvedValue(pr);
});

describe('ADO cancellation through the service', () => {
    for (const mode of ['query', 'get']) {
        it.each(['api-probe', 'api-pr', 'probe', 'pr'])(
            `starts no requests after a delayed %s completes following ${mode} cancellation`,
            async (stage) => {
                const controller = new AbortController();
                const operation = stage.startsWith('api-') ? sdk.getGitApi : stage === 'probe' ? git.getRepository
                    : (mode === 'query' ? git.getPullRequests : git.getPullRequestById);
                const response = await operation();
                operation.mockClear();
                const precedingApiCalls = stage === 'api-pr' ? 1 : 0;
                for (let i = 0; i < precedingApiCalls; i++) operation.mockResolvedValueOnce(git);
                let release!: () => void;
                let started!: () => void;
                const gate = new Promise<void>(resolve => { release = resolve; });
                const entered = new Promise<void>(resolve => { started = resolve; });
                operation.mockImplementationOnce(async () => { started(); await gate; return response; });
                const pending = run(mode === 'get' ? { ids: 42 } : {}, controller.signal);
                await entered;
                controller.abort();
                await expect(pending).rejects.toMatchObject({ code: 'cancelled' });
                const operations = [sdk.getGitApi, ...Object.values(git)];
                const counts = operations.map(mock => mock.mock.calls.length);
                release();
                await new Promise(resolve => setImmediate(resolve));
                expect(operations.map(mock => mock.mock.calls.length)).toEqual(counts);
            },
        );
    }

    it('does not dispatch for an already cancelled invocation', async () => {
        const controller = new AbortController();
        controller.abort();
        await expect(run({ ids: 42 }, controller.signal)).rejects.toMatchObject({ code: 'cancelled' });
        expect(sdk.getGitApi).not.toHaveBeenCalled();
    });
});

it('round-trips ADO cursors within and across fixed provider pages', async () => {
    const page = Array.from({ length: 100 }, (_, i) => ({ ...pr, pullRequestId: i + 1 }));
    git.getPullRequests.mockImplementation(async (_repo, _criteria, _project, skip) =>
        skip === 0 ? page : [{ ...pr, pullRequestId: 101 }]);
    const first = await run({ limit: 99 });
    expect(first.items.map((item: { id: number }) => item.id)).toEqual(page.slice(0, 99).map(item => item.pullRequestId));
    const second = await run({ limit: 1, cursor: first.nextCursor });
    expect(second.items.map((item: { id: number }) => item.id)).toEqual([100]);
    const third = await run({ limit: 1, cursor: second.nextCursor });
    expect(third.items.map((item: { id: number }) => item.id)).toEqual([101]);
    expect(third.nextCursor).toBeUndefined();
    expect(git.getPullRequests.mock.calls.map(call => call[3])).toEqual([0, 0, 100]);
});
