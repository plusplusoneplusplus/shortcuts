import { describe, it, expect, vi } from 'vitest';
vi.unmock('../../../src/react/api/rpc');
vi.unmock('../../../src/react/api/pullRequests');
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import { prReads } from '../../../src/react/api/pullRequests';

function connectResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const bodyText = (body: unknown) => typeof body === 'string' ? body : body ? new TextDecoder().decode(body as Uint8Array) : '{}';

/** A CocClient stand-in: prReads only reads where it points and its fetch. */
function clientAt(baseUrl: string, fetchMock: ReturnType<typeof vi.fn>): CocClient {
    return { options: { baseUrl, apiBasePath: '/api', fetch: fetchMock } } as unknown as CocClient;
}

const calls = (fetchMock: ReturnType<typeof vi.fn>) =>
    fetchMock.mock.calls.map(([url, init]) => [String(url).replace(/^.*\/rpc\//, ''), JSON.parse(bodyText(init?.body))]);

describe('prReads over PullRequestService', () => {
    it('asks the client\'s own server, keyed by repo and number, and maps answers to the REST shapes', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(connectResponse({ threads: [
                {
                    id: '11', resolved: true, status: 'resolved', path: 'src/a.ts', startLine: 3, endLine: 5, onOldSide: true,
                    createdAt: '2026-12-01T00:00:00Z',
                    comments: [{ id: '1', author: { id: '7', name: 'Rev', login: 'rev' }, body: 'nit', createdAt: '2026-12-01T00:00:00Z' }],
                },
                { id: '12', resolved: false, comments: [] },
            ] }))
            .mockResolvedValueOnce(connectResponse({ reviewers: [{ person: { id: '7', name: 'Rev' }, vote: 'REVIEW_VOTE_APPROVED_WITH_SUGGESTIONS', required: true }] }))
            .mockResolvedValueOnce(connectResponse({ commits: [{ sha: 'abcdef123', shortSha: 'abcdef1', subject: 'feat: x', message: 'feat: x\n\nbody', author: { name: 'Dev' }, authoredAt: '2026-12-01T00:00:00Z' }] }))
            .mockResolvedValueOnce(connectResponse({ checks: [
                { id: 'a', name: 'build', state: 'CHECK_STATE_FAILURE', source: 'status', url: 'https://ci/a', startedAt: '2026-12-01T00:00:00Z', completedAt: '2026-12-01T00:01:30Z' },
                { id: 'b', name: 'lint' },
            ] }))
            .mockResolvedValueOnce(connectResponse({}));
        const prs = prReads(clientAt('https://remote.test', fetchMock));

        const { threads } = await prs.getThreadsForOrigin('origin-1', '42', { workspaceId: 'ws-1' });
        const { reviewers } = await prs.getReviewersForOrigin('origin-1', '42', { workspaceId: 'ws-1', force: true });
        const { commits } = await prs.getCommitsForOrigin('origin-1', '42', { workspaceId: 'ws-1', repoId: 'clone-1' });
        const { checks } = await prs.getChecksForOrigin('origin-1', '42', { workspaceId: 'ws-1' });
        expect(await prs.setAutoMergeForOrigin('origin-1', '42', true, { workspaceId: 'ws-1', mergeMethod: 'squash' })).toEqual({ enabled: true });

        expect(String(fetchMock.mock.calls[0][0])).toBe('https://remote.test/rpc/coc.v1.PullRequestService/ListReviewThreads');
        expect(calls(fetchMock)).toEqual([
            ['coc.v1.PullRequestService/ListReviewThreads', { repoId: 'ws-1', number: 42 }],
            ['coc.v1.PullRequestService/ListReviewers', { repoId: 'ws-1', number: 42, refresh: true }],
            ['coc.v1.PullRequestService/ListPullRequestCommits', { repoId: 'clone-1', number: 42 }],
            ['coc.v1.PullRequestService/ListPullRequestChecks', { repoId: 'ws-1', number: 42 }],
            ['coc.v1.PullRequestService/SetAutoMerge', { repoId: 'ws-1', number: 42, enabled: true, mergeMethod: 'squash' }],
        ]);

        expect(threads).toEqual([
            {
                id: '11', status: 'resolved', createdAt: '2026-12-01T00:00:00.000Z',
                comments: [{ id: '1', author: { id: '7', displayName: 'Rev', login: 'rev' }, body: 'nit', createdAt: '2026-12-01T00:00:00.000Z' }],
                threadContext: { filePath: 'src/a.ts', line: 5, startLine: 3, endLine: 5, side: 'left' },
            },
            { id: '12', status: 'active', createdAt: '', comments: [] },
        ]);
        expect(reviewers).toEqual([{ identity: { id: '7', displayName: 'Rev' }, vote: 'approved-with-suggestions', isRequired: true }]);
        expect(commits).toEqual([{
            id: 'abcdef123', shortId: 'abcdef1', subject: 'feat: x', message: 'feat: x\n\nbody',
            author: { id: '', displayName: 'Dev' }, authoredAt: '2026-12-01T00:00:00.000Z',
        }]);
        expect(checks).toEqual([
            {
                id: 'a', name: 'build', status: 'failure', source: 'status', detailsUrl: 'https://ci/a',
                startedAt: '2026-12-01T00:00:00.000Z', completedAt: '2026-12-01T00:01:30.000Z', durationMs: 90_000,
            },
            { id: 'b', name: 'lint', status: 'unknown', source: 'check' },
        ]);
    });

    it('throws Connect errors as plain errors with the server message', async () => {
        const fetchMock = vi.fn().mockResolvedValue(connectResponse({ code: 'not_found', message: 'Repo ws-9 not found' }, 404));
        await expect(prReads(clientAt('', fetchMock)).getChecksForOrigin('o', '1', { workspaceId: 'ws-9' })).rejects.toThrow('Repo ws-9 not found');
    });
});
