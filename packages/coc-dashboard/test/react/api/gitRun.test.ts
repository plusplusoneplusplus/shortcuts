import { describe, it, expect, vi } from 'vitest';
vi.unmock('../../../src/react/api/rpc');
vi.unmock('../../../src/react/api/gitRun');
import type { CocClient } from '../../../src/react/api/coc-client';
import { gitRun } from '../../../src/react/api/gitRun';

function connectResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const bodyText = (body: unknown) => typeof body === 'string' ? body : body ? new TextDecoder().decode(body as Uint8Array) : '{}';

/** A CocClient stand-in: gitRun only reads where it points and its fetch. */
function clientAt(baseUrl: string, fetchMock: ReturnType<typeof vi.fn>): CocClient {
    return { options: { baseUrl, apiBasePath: '/api', fetch: fetchMock } } as unknown as CocClient;
}

const runBodies = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls.map(([, init]) => JSON.parse(bodyText(init?.body)));

describe('gitRun over GitService.Run', () => {
    it('sends each write as one Run op to the client\'s own server', async () => {
        const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(connectResponse({ success: true })));
        const git = gitRun(clientAt('https://remote.test', fetchMock));

        expect(await git.stageFile('ws-1', 'a.ts')).toEqual({ success: true });
        await git.stageFiles('ws-1', ['a.ts', 'b.ts']);
        await git.switchBranch('ws-1', 'main');
        await git.pushTo('ws-1', 'abc123');
        await git.reset('ws-1', 'abc123', 'soft');
        await git.continueOperation('ws-1');

        expect(String(fetchMock.mock.calls[0][0])).toBe('https://remote.test/rpc/coc.v1.GitService/Run');
        expect(runBodies(fetchMock)).toEqual([
            { repoId: 'ws-1', stage: { paths: ['a.ts'] } },
            { repoId: 'ws-1', stage: { paths: ['a.ts', 'b.ts'] } },
            { repoId: 'ws-1', branchSwitch: 'main' },
            { repoId: 'ws-1', push: { upToSha: 'abc123' } },
            { repoId: 'ws-1', reset: { sha: 'abc123', mode: 'RESET_MODE_SOFT' } },
            { repoId: 'ws-1', continueOperation: {} },
        ]);
    });

    it('keeps the old answers: failures, jobs, commits, discard-all, cherry-pick', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(connectResponse({ success: false, message: 'rejected: non-fast-forward' }))
            .mockResolvedValueOnce(connectResponse({ success: true, jobId: 'pull-1' }))
            .mockResolvedValueOnce(connectResponse({ success: true, sha: 'c0ffee', fileCount: 2, commitMode: 'all' }))
            .mockResolvedValueOnce(connectResponse({ success: false, message: 'nothing to commit' }))
            .mockResolvedValueOnce(connectResponse({ success: false, fileCount: 1, errors: ['x.ts: busy'], message: 'x.ts: busy' }))
            .mockResolvedValueOnce(connectResponse({ success: false, conflicts: true, message: 'conflict in a.ts' }))
            .mockResolvedValueOnce(connectResponse({ success: true, sha: 'beef' }));
        const git = gitRun(clientAt('', fetchMock));

        expect(await git.push('ws-1')).toEqual({ success: false, error: 'rejected: non-fast-forward', message: 'rejected: non-fast-forward' });
        expect(await git.pull('ws-1', { rebase: true })).toEqual({ jobId: 'pull-1' });
        expect(await git.commitWorkingTree('ws-1', 'feat: x')).toEqual({ hash: 'c0ffee', mode: 'all', fileCount: 2 });
        await expect(git.commitWorkingTree('ws-1', 'feat: x')).rejects.toThrow('nothing to commit');
        expect(await git.discardAllChanges('ws-1')).toEqual({ success: false, discarded: 1, errors: ['x.ts: busy'] });
        expect(await git.cherryPick('ws-1', 'a', { hashes: ['a', 'b'], targetBranch: 'release' })).toMatchObject({ success: false, conflicts: true, error: 'conflict in a.ts' });
        expect(await git.amend('ws-1', 'title')).toEqual({ hash: 'beef' });
        expect(String(fetchMock.mock.calls[0][0])).toBe('/rpc/coc.v1.GitService/Run');
        expect(runBodies(fetchMock)[5]).toEqual({ repoId: 'ws-1', cherryPick: { shas: ['a', 'b'], targetBranch: 'release' } });
    });

    it('turns a Connect error into a plain Error with the server message', async () => {
        const fetchMock = vi.fn().mockResolvedValue(connectResponse({ code: 'failed_precondition', message: 'Commit or stash your changes before switching branches' }, 400));
        await expect(gitRun(clientAt('', fetchMock)).switchBranch('ws-1', 'main')).rejects.toThrow('Commit or stash your changes before switching branches');
    });
});
