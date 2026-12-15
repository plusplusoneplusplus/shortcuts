import { describe, it, expect, vi } from 'vitest';
vi.unmock('../../../src/react/api/rpc');
vi.unmock('../../../src/react/api/git');
import type { CocClient } from '../../../src/react/api/coc-client';
import { gitApi } from '../../../src/react/api/git';

function connectResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const bodyText = (body: unknown) => typeof body === 'string' ? body : body ? new TextDecoder().decode(body as Uint8Array) : '{}';

/** A CocClient stand-in: gitApi only reads where it points and its fetch. */
function clientAt(baseUrl: string, fetchMock: ReturnType<typeof vi.fn>): CocClient {
    return { options: { baseUrl, apiBasePath: '/api', fetch: fetchMock } } as unknown as CocClient;
}

describe('gitApi over GitService', () => {
    it('reads from the client\'s own server and keeps the old answers', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(connectResponse({
                rootPath: '/srv/repo',
                changes: [{ path: 'src/a.ts', status: 'FILE_STATUS_MODIFIED', stage: 'CHANGE_STAGE_STAGED', additions: 2 }],
                operation: 'rebase', conflictPaths: ['src/a.ts'],
            }))
            .mockResolvedValueOnce(connectResponse({ commits: [{ sha: 'abc1234def', shortSha: 'abc1234', subject: 'x', author: 'Dev', committedAt: '2026-12-14T01:00:00Z' }], unpushedCount: 1, upstream: 'origin/main' }))
            .mockResolvedValueOnce(connectResponse({ onBase: true, branch: 'main', base: 'COMPARE_BASE_DEFAULT_BRANCH' }))
            .mockResolvedValueOnce(connectResponse({}));
        const git = gitApi(clientAt('https://remote.test', fetchMock));

        expect(await git.getWorkingTreeChanges('ws-1')).toEqual({
            changes: [{ filePath: '/srv/repo/src/a.ts', status: 'M', stage: 'staged', repositoryRoot: '/srv/repo', repositoryName: 'repo', additions: 2, deletions: 0 }],
            repoState: { operation: 'rebase', conflictFiles: ['src/a.ts'] },
        });
        expect(await git.listCommits('ws-1', { limit: 1, skip: 3 })).toEqual({
            commits: [{ hash: 'abc1234def', shortHash: 'abc1234', subject: 'x', author: 'Dev', date: '2026-12-14T01:00:00.000Z', parentHashes: [] }],
            unpushedCount: 1, upstream: 'origin/main',
        });
        expect(await git.getBranchRange('ws-1')).toEqual({ onDefaultBranch: true, branchName: 'main', baseMode: 'default-branch' });
        expect(await git.getLatestOperation('ws-1', { op: 'pull' })).toBeNull();

        expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
            'https://remote.test/rpc/coc.v1.GitService/GetStatus',
            'https://remote.test/rpc/coc.v1.GitService/ListCommits',
            'https://remote.test/rpc/coc.v1.GitService/Compare',
            'https://remote.test/rpc/coc.v1.GitService/GetOperation',
        ]);
        expect(JSON.parse(bodyText(fetchMock.mock.calls[1][1]?.body))).toEqual({ repoId: 'ws-1', pageSize: 1, pageToken: '3' });
    });

    it('throws Connect errors as plain errors with the server\'s message', async () => {
        const fetchMock = vi.fn().mockResolvedValue(connectResponse({ code: 'not_found', message: 'Commit not found' }, 404));
        await expect(gitApi(clientAt('', fetchMock)).getCommit('ws-1', 'abcd')).rejects.toThrow(/^Commit not found$/);
    });
});
