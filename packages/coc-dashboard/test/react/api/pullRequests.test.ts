import { describe, it, expect, vi } from 'vitest';
vi.unmock('../../../src/react/api/rpc');
vi.unmock('../../../src/react/api/pullRequests');
import type { CocClient } from '../../../src/react/api/coc-client';
import { create, toBinary } from '@bufbuild/protobuf';
import { PullRequestAccessErrorSchema } from '@plusplusoneplusplus/coc-api';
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

    it('reads pages, details, diffs and file sides in the REST shapes', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(connectResponse({
                pullRequests: [{ number: 7, providerId: '7', title: 'Fix', state: 'PULL_REQUEST_STATE_DRAFT', repoId: 'ws-1', author: { id: '1', name: 'Dev' },
                    createdAt: '2026-12-01T00:00:00Z', diffStats: { additions: 2, deletions: 1, changedFiles: 1 } }],
                nextPageToken: '1', fetchedAt: '2026-12-02T00:00:00Z',
            }))
            .mockResolvedValueOnce(connectResponse({ pullRequest: { number: 7, title: 'Fix', state: 'PULL_REQUEST_STATE_MERGED', mergedAt: '2026-12-03T00:00:00Z',
                mergeability: 'MERGEABILITY_MERGEABLE', autoMerge: { state: 'AUTO_MERGE_STATE_ARMED', mergeMethod: 'squash' }, headSha: 'h' } }))
            .mockResolvedValueOnce(connectResponse({ diff: 'diff --git a/x b/x\n' }))
            .mockResolvedValueOnce(connectResponse({ diff: '@@ -1 +1 @@\n', fullContextUnavailable: true }))
            .mockResolvedValueOnce(connectResponse({ sides: { path: 'src/a.ts', fileName: 'a.ts', language: 'typescript',
                base: { ref: 'b', content: 'old', exists: true }, head: { ref: 'h', content: 'new', exists: true } } }));
        const prs = prReads(clientAt('', fetchMock));

        const list = await prs.listForOrigin('o', { workspaceId: 'ws-1', status: 'merged', scope: 'all', top: 1, skip: 3, search: 'fix', force: true });
        expect(list.pullRequests).toEqual([expect.objectContaining({
            id: '7', number: 7, status: 'draft', isDraft: true, repositoryId: 'ws-1', author: { id: '1', displayName: 'Dev' },
            createdAt: '2026-12-01T00:00:00.000Z', diffStats: { additions: 2, deletions: 1, changedFiles: 1 },
        })]);
        expect(list.fetchedAt).toBe(Date.parse('2026-12-02T00:00:00Z'));
        const detail = await prs.getForOrigin('o', '7', { workspaceId: 'ws-1', repoId: 'clone-1' });
        expect(detail).toMatchObject({ status: 'merged', mergedAt: '2026-12-03T00:00:00.000Z', headSha: 'h',
            mergeability: { state: 'mergeable' }, autoMerge: { enabled: true, state: 'armed', mergeMethod: 'squash' } });
        expect(await prs.getDiffForOrigin('o', '7', { workspaceId: 'ws-1' })).toBe('diff --git a/x b/x\n');
        expect(await prs.getFileDiffForOrigin('o', '7', 'src/a.ts', { workspaceId: 'ws-1', fullContext: true }))
            .toEqual({ diff: '@@ -1 +1 @@\n', fullContextUnavailable: true });
        expect(await prs.getFileDiffContentForOrigin('o', '7', 'src/a.ts', { workspaceId: 'ws-1' })).toEqual({
            path: 'src/a.ts', fileName: 'a.ts', language: 'typescript', binary: false, tooLarge: false,
            base: { ref: 'b', content: 'old', exists: true }, head: { ref: 'h', content: 'new', exists: true },
        });
        expect(calls(fetchMock)).toEqual([
            ['coc.v1.PullRequestService/ListPullRequests', { repoId: 'ws-1', filter: 'PULL_REQUEST_FILTER_MERGED', query: 'fix', pageSize: 1, pageToken: '3', refresh: true }],
            ['coc.v1.PullRequestService/GetPullRequest', { repoId: 'clone-1', number: 7 }],
            ['coc.v1.PullRequestService/GetPullRequestDiff', { repoId: 'ws-1', number: 7 }],
            ['coc.v1.PullRequestService/GetPullRequestDiff', { repoId: 'ws-1', number: 7, path: 'src/a.ts', fullContext: true }],
            ['coc.v1.PullRequestService/GetPullRequestDiff', { repoId: 'ws-1', number: 7, path: 'src/a.ts', sides: true }],
        ]);
    });

    it('keeps chat bindings, review progress and recently opened pull requests on the server', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(connectResponse({ chats: [{ number: 7, chatId: 'chat-1', createdAt: '2026-12-01T00:00:00Z' }] }))
            .mockResolvedValueOnce(connectResponse({ chats: [] }))
            .mockResolvedValueOnce(connectResponse({}))
            .mockResolvedValueOnce(connectResponse({}))
            .mockResolvedValueOnce(connectResponse({ archivedChatId: 'chat-1' }))
            .mockResolvedValueOnce(connectResponse({ progress: { repoId: 'ws-1', number: 7, headSha: 'h', reviewedFiles: ['a.ts'], updatedAt: '2026-12-01T00:00:00Z' } }))
            .mockResolvedValueOnce(connectResponse({ progress: { repoId: 'ws-1', number: 7, headSha: 'h', visitedFiles: ['b.ts'], lastSelectedFile: 'b.ts' } }))
            .mockResolvedValueOnce(connectResponse({ pullRequests: [{ repoId: 'ws-1', number: 7, title: 'Fix', url: 'https://x/7', openedAt: '2026-12-01T00:00:00Z' }] }))
            .mockResolvedValueOnce(connectResponse({ pullRequests: [] }))
            .mockResolvedValueOnce(connectResponse({}));
        const prs = prReads(clientAt('', fetchMock));
        const ws = { workspaceId: 'ws-1' };

        expect(await prs.listChatBindingsForOrigin('o', { ...ws, taskId: 'chat-1' }))
            .toEqual({ bindings: { 7: { taskId: 'chat-1', createdAt: '2026-12-01T00:00:00.000Z' } } });
        await expect(prs.getChatBindingForOrigin('o', '8', ws)).rejects.toMatchObject({ status: 404 });
        expect(await prs.createChatBindingForOrigin('o', '7', 'chat-2', ws)).toEqual({ prId: '7', taskId: 'chat-2' });
        await prs.deleteChatBindingForOrigin('o', '7', ws);
        expect(await prs.startFreshChatForOrigin('o', '7', 'ws-1')).toEqual({ prId: '7', archivedTaskId: 'chat-1' });
        expect(await prs.getReviewProgressForOrigin('o', '7', 'h', ws)).toEqual({
            repoId: 'ws-1', prId: '7', headSha: 'h', reviewedFiles: ['a.ts'], visitedFiles: [], lastSelectedFile: null, updatedAt: '2026-12-01T00:00:00.000Z',
        });
        expect(await prs.saveReviewProgressForOrigin('o', '7', { headSha: 'h', visitedFiles: ['b.ts'], lastSelectedFile: 'b.ts' }, ws))
            .toMatchObject({ visitedFiles: ['b.ts'], lastSelectedFile: 'b.ts' });
        expect(await prs.listRecentOpenedForOrigin('o', ws)).toEqual({ entries: [
            { workspaceId: 'ws-1', repoId: 'ws-1', number: 7, title: 'Fix', webUrl: 'https://x/7', openedAt: '2026-12-01T00:00:00.000Z' },
        ] });
        expect(await prs.recordRecentOpenedForOrigin('o', { number: 9, title: 'New', webUrl: 'https://x/9' }, ws)).toEqual({ entries: [] });
        await prs.removeRecentOpenedForOrigin('o', 9, ws);

        expect(calls(fetchMock)).toEqual([
            ['coc.v1.PullRequestService/ListPullRequestChats', { repoId: 'ws-1', chatId: 'chat-1' }],
            ['coc.v1.PullRequestService/ListPullRequestChats', { repoId: 'ws-1', number: 8 }],
            ['coc.v1.PullRequestService/UpdatePullRequestChat', { repoId: 'ws-1', number: 7, chatId: 'chat-2' }],
            ['coc.v1.PullRequestService/UpdatePullRequestChat', { repoId: 'ws-1', number: 7 }],
            ['coc.v1.PullRequestService/UpdatePullRequestChat', { repoId: 'ws-1', number: 7, archiveBoundChat: true }],
            ['coc.v1.PullRequestService/GetReviewProgress', { repoId: 'ws-1', number: 7, headSha: 'h' }],
            ['coc.v1.PullRequestService/UpdateReviewProgress', { progress: { repoId: 'ws-1', number: 7, headSha: 'h', visitedFiles: ['b.ts'], lastSelectedFile: 'b.ts' } }],
            ['coc.v1.PullRequestService/ListRecentPullRequests', { repoId: 'ws-1' }],
            ['coc.v1.PullRequestService/UpdateRecentPullRequests', { repoId: 'ws-1', add: { number: 9, title: 'New', url: 'https://x/9' } }],
            ['coc.v1.PullRequestService/UpdateRecentPullRequests', { repoId: 'ws-1', remove: 9 }],
        ]);
    });

    it('turns a missing provider sign-in into the unconfigured body the views show', async () => {
        const detail = create(PullRequestAccessErrorSchema, { reason: 'unconfigured', detected: 'github', remoteUrl: 'https://github.com/o/r' });
        const value = btoa(String.fromCharCode(...toBinary(PullRequestAccessErrorSchema, detail))).replace(/=+$/, '');
        const fetchMock = vi.fn().mockResolvedValue(connectResponse({
            code: 'unauthenticated', message: 'No GitHub token', details: [{ type: PullRequestAccessErrorSchema.typeName, value }],
        }, 401));
        await expect(prReads(clientAt('', fetchMock)).listForOrigin('o', { workspaceId: 'ws-1' })).rejects.toMatchObject({
            status: 401,
            body: { error: 'unconfigured', detected: 'github', remoteUrl: 'https://github.com/o/r', message: 'No GitHub token' },
        });
    });

    it('throws Connect errors as plain errors with the server message', async () => {
        const fetchMock = vi.fn().mockResolvedValue(connectResponse({ code: 'not_found', message: 'Repo ws-9 not found' }, 404));
        await expect(prReads(clientAt('', fetchMock)).getChecksForOrigin('o', '1', { workspaceId: 'ws-9' })).rejects.toThrow('Repo ws-9 not found');
    });
});
