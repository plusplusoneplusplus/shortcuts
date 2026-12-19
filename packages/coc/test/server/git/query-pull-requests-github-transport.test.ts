import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const transport = vi.hoisted(() => ({
    graphql: vi.fn(),
    repos: { get: vi.fn(), getCombinedStatusForRef: vi.fn() },
    checks: { listForRef: vi.fn() },
    pulls: { get: vi.fn(), listReviews: vi.fn() },
}));
// The service calls GitHub through coc-native's Rust client (the adapters'
// paging and error handling are tested in Rust); route its Octokit-named endpoints and GraphQL to the fakes.
vi.mock('@plusplusoneplusplus/coc-native', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>()),
    createGitHubPullRequestsAdapter: vi.fn(() => ({ getChecks: async () => [], getReviewers: async () => [] })),
    NativeGitHubRestClient: vi.fn(function () {
        return {
            request: (name: string, params?: Record<string, unknown>) => {
                const [group, method] = name.split('.');
                const endpoint = (transport as unknown as Record<string, Record<string, ((p: unknown) => unknown) | undefined>>)[group]?.[method];
                if (!endpoint) throw new Error(`unexpected GitHub endpoint ${name}`);
                return endpoint(params);
            },
            graphql: (query: string, variables?: Record<string, unknown>) => transport.graphql(query, variables),
        };
    }),
}));
import { createPrProviderClientFactory, parsePrQueryRequest, runPrQuery } from '../../../src/server/git/query-pull-requests-service';

let dataDir: string;
const run = (args: Record<string, unknown> = {}, signal?: AbortSignal) => runPrQuery(
    parsePrQueryRequest({ provider: 'github', repository: 'owner/repo', ...args }),
    { createClient: createPrProviderClientFactory(dataDir), signal },
) as Promise<any>;

beforeEach(() => {
    vi.resetAllMocks();
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'query-pr-gh-transport-'));
    fs.writeFileSync(path.join(dataDir, 'providers.json'), JSON.stringify({ providers: { github: { token: 'test-token' } } }));
    transport.repos.get.mockResolvedValue({ data: {} });
    transport.pulls.get.mockResolvedValue({ data: {
        number: 42, title: 'PR', state: 'open', labels: [], head: { sha: 'head', ref: 'feature' }, base: { ref: 'main' },
    } });
    transport.pulls.listReviews.mockResolvedValue({ data: [] });
    transport.checks.listForRef.mockResolvedValue({ data: { check_runs: [] } });
    transport.repos.getCombinedStatusForRef.mockResolvedValue({ data: { statuses: [] } });
    transport.graphql.mockResolvedValue({ search: { pageInfo: { hasNextPage: false }, nodes: [{
        number: 42, title: 'PR', state: 'OPEN', commits: { nodes: [{ commit: { oid: 'head', statusCheckRollup: {
            state: 'SUCCESS', contexts: { pageInfo: { hasNextPage: true }, nodes: [] },
        } } }] },
    }] } });
});
afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

describe('GitHub cancellation through the service', () => {
    it.each(['probe', 'list'])('does not continue after a delayed %s response', async (stage) => {
        const controller = new AbortController();
        const operation = stage === 'probe' ? transport.repos.get : transport.graphql;
        let release!: () => void;
        let started!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const entered = new Promise<void>(resolve => { started = resolve; });
        const response = await operation();
        operation.mockClear();
        operation.mockImplementationOnce(async () => { started(); await gate; return response; });
        const pending = run(stage === 'list' ? {} : { ids: 42 }, controller.signal);
        await entered;
        controller.abort();
        await expect(pending).rejects.toMatchObject({ code: 'cancelled' });
        const operations = [transport.graphql, transport.repos.get, transport.pulls.get, transport.pulls.listReviews,
            transport.checks.listForRef, transport.repos.getCombinedStatusForRef];
        const counts = operations.map(mock => mock.mock.calls.length);
        release();
        await new Promise(resolve => setImmediate(resolve));
        expect(operations.map(mock => mock.mock.calls.length)).toEqual(counts);
    });

    it('does not dispatch for an already cancelled invocation', async () => {
        const controller = new AbortController();
        controller.abort();
        await expect(run({ ids: 42 }, controller.signal)).rejects.toMatchObject({ code: 'cancelled' });
        expect(transport.repos.get).not.toHaveBeenCalled();
    });
});
