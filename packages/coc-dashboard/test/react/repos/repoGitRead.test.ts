import { describe, it, expect, vi } from 'vitest';
vi.unmock('../../../src/react/api/rpc');
vi.unmock('../../../src/react/repos/repoGitRead');
import type { CocClient } from '../../../src/react/api/coc-client';
import { getRepoGit, listRepoGit } from '../../../src/react/repos/repoGitRead';

const connectResponse = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const bodyOf = (fetchMock: ReturnType<typeof vi.fn>, call = 0) => {
    const body = fetchMock.mock.calls[call][1]?.body;
    return JSON.parse(typeof body === 'string' ? body : new TextDecoder().decode(body as Uint8Array));
};
const clientAt = (baseUrl: string, fetchMock: ReturnType<typeof vi.fn>) =>
    ({ options: { baseUrl, apiBasePath: '/api', fetch: fetchMock } }) as unknown as CocClient;

describe('repo git summaries over ProjectService.ListRepos', () => {
    it('reads one repo\'s RepoGit from the client\'s own server', async () => {
        const fetchMock = vi.fn().mockImplementation(async () => connectResponse({ repos: [
            { id: 'repo/a', name: 'a', git: { isGitRepo: true, branch: 'main', dirty: true, ahead: 2, upstream: 'origin/main', remoteUrl: 'https://x/y' } },
        ] }));
        const info = await getRepoGit(clientAt('https://remote.test', fetchMock), 'repo/a', { refresh: true });
        expect(String(fetchMock.mock.calls[0][0])).toBe('https://remote.test/rpc/coc.v1.ProjectService/ListRepos');
        expect(bodyOf(fetchMock)).toEqual({ ids: ['repo/a'], git: true, refresh: true });
        expect(info).toMatchObject({ branch: 'main', dirty: true, ahead: 2, behind: 0, upstream: 'origin/main', detached: false, isGitRepo: true, remoteUrl: 'https://x/y' });
    });

    it('rejects an unknown repo or a failed read', async () => {
        const unknown = vi.fn().mockImplementation(async () => connectResponse({ repos: [] }));
        await expect(getRepoGit(clientAt('', unknown), 'nope')).rejects.toThrow(/Could not read Git status/);
        const failed = vi.fn().mockImplementation(async () => connectResponse({ repos: [{ id: 'a', git: { error: true } }] }));
        await expect(getRepoGit(clientAt('', failed), 'a')).rejects.toThrow(/Could not read Git status/);
    });

    it('batches: every asked id answers, unknown or failed ones null, plain folders not git', async () => {
        const fetchMock = vi.fn().mockImplementation(async () => connectResponse({ repos: [
            { id: 'a', git: { isGitRepo: true, branch: 'dev' } },
            { id: 'folder', git: {} },
            { id: 'broken', git: { error: true } },
        ] }));
        const results = await listRepoGit(clientAt('', fetchMock), ['a', 'folder', 'broken', 'gone'], { trigger: 'manual-refresh' });
        expect(bodyOf(fetchMock)).toEqual({ ids: ['a', 'folder', 'broken', 'gone'], git: true, trigger: 'manual-refresh' });
        expect(results.a).toMatchObject({ branch: 'dev', dirty: false, isGitRepo: true, remoteUrl: '', upstream: '' });
        expect(results.folder).toMatchObject({ branch: '', dirty: false, isGitRepo: false, remoteUrl: '' });
        expect(results.broken).toBeNull();
        expect(results.gone).toBeNull();
    });
});
