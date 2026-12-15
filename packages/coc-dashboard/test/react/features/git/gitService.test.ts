import { describe, it, expect, vi } from 'vitest';
vi.unmock('../../../../src/react/api/rpc');
vi.unmock('../../../../src/react/features/git/gitService');
import { ResetMode } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '../../../../src/react/api/coc-client';
import { gitService } from '../../../../src/react/features/git/gitService';

function connectResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const bodyText = (body: unknown) => typeof body === 'string' ? body : body ? new TextDecoder().decode(body as Uint8Array) : '{}';

/** A CocClient stand-in: gitService only reads where it points and its fetch. */
function clientAt(baseUrl: string, fetchMock: ReturnType<typeof vi.fn>): CocClient {
    return { options: { baseUrl, apiBasePath: '/api', fetch: fetchMock } } as unknown as CocClient;
}

const runBodies = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls.map(([, init]) => JSON.parse(bodyText(init?.body)));

describe('gitService over GitService', () => {
    it('sends each Run op to the client\'s own server', async () => {
        const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(connectResponse({ success: true })));
        const git = gitService(clientAt('https://remote.test', fetchMock));

        expect((await git.run({ repoId: 'ws-1', op: { case: 'stage', value: { paths: ['a.ts'] } } })).success).toBe(true);
        await git.run({ repoId: 'ws-1', op: { case: 'branchSwitch', value: 'main' } });
        await git.run({ repoId: 'ws-1', op: { case: 'push', value: { upToSha: 'abc123' } } });
        await git.run({ repoId: 'ws-1', op: { case: 'reset', value: { sha: 'abc123', mode: ResetMode.SOFT } } });
        await git.run({ repoId: 'ws-1', op: { case: 'continueOperation', value: {} } });

        expect(String(fetchMock.mock.calls[0][0])).toBe('https://remote.test/rpc/coc.v1.GitService/Run');
        expect(runBodies(fetchMock)).toEqual([
            { repoId: 'ws-1', stage: { paths: ['a.ts'] } },
            { repoId: 'ws-1', branchSwitch: 'main' },
            { repoId: 'ws-1', push: { upToSha: 'abc123' } },
            { repoId: 'ws-1', reset: { sha: 'abc123', mode: 'RESET_MODE_SOFT' } },
            { repoId: 'ws-1', continueOperation: {} },
        ]);
    });

    it('answers a failed git command as success: false with git\'s message', async () => {
        const fetchMock = vi.fn().mockResolvedValue(connectResponse({ success: false, message: 'rejected: non-fast-forward' }));
        const r = await gitService(clientAt('', fetchMock)).run({ repoId: 'ws-1', op: { case: 'push', value: {} } });
        expect(r).toMatchObject({ success: false, message: 'rejected: non-fast-forward' });
        expect(String(fetchMock.mock.calls[0][0])).toBe('/rpc/coc.v1.GitService/Run');
    });

    it('turns a Connect error into a plain Error with the server message', async () => {
        const fetchMock = vi.fn().mockResolvedValue(connectResponse({ code: 'failed_precondition', message: 'Commit or stash your changes before switching branches' }, 400));
        await expect(gitService(clientAt('', fetchMock)).run({ repoId: 'ws-1', op: { case: 'branchSwitch', value: 'main' } }))
            .rejects.toThrow(/^Commit or stash your changes before switching branches$/);
    });
});
