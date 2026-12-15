import { afterEach, describe, expect, it, vi } from 'vitest';
import { CocClient } from '../../../src/react/api/coc-client';

vi.unmock('../../../src/react/api/projectSearch');
const { projectSearch } = await import('../../../src/react/api/projectSearch');

const JSON_HEADERS = { 'content-type': 'application/json' };

function clientWith(answer: (body: any) => Response) {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
        const raw = init?.body;
        return answer(raw ? JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw as Uint8Array)) : {});
    });
    const client = new CocClient({ baseUrl: 'https://owner.example', fetch: fetchMock as unknown as typeof fetch });
    return { client, fetchMock };
}

afterEach(() => vi.restoreAllMocks());

describe('project search over FileService', () => {
    it('sends a project-root name search to the owning server and answers the group shape', async () => {
        const { client, fetchMock } = clientWith(() => new Response(JSON.stringify({
            results: [{ path: 'src/a.ts', text: 'a.ts', highlights: [{ start: 4, length: 1 }], score: 9, repoId: 'ws-a', repoName: 'Alpha' }],
            project: { status: 'partial', memberCount: 2, searchableMemberCount: 1, searchedMemberCount: 1, unavailableMemberCount: 1 },
        }), { headers: JSON_HEADERS }));
        const res = await projectSearch(client).searchFiles('group 1', 'a', { limit: 5 });
        expect(String(fetchMock.mock.calls[0][0])).toBe('https://owner.example/rpc/coc.v1.FileService/SearchFiles');
        const raw = fetchMock.mock.calls[0][1]!.body;
        expect(JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw as Uint8Array))).toMatchObject({ root: { kind: 'ROOT_KIND_PROJECT', id: 'group 1' }, query: 'a', limit: 5 });
        expect(res).toEqual({
            status: 'partial', memberCount: 2, searchableMemberCount: 1, searchedMemberCount: 1, unavailableMemberCount: 1, failedMemberCount: 0,
            results: [{ workspaceId: 'ws-a', repoName: 'Alpha', path: 'src/a.ts', score: 9, indices: [4] }],
        });
    });

    it('groups text matches by member and keeps failures', async () => {
        const { client } = clientWith(() => new Response(JSON.stringify({
            results: [{ path: 'r.md', line: 2, text: 'a needle', highlights: [{ start: 2, length: 6 }], repoId: 'ws-a', repoName: 'Alpha' }],
            truncated: true,
            project: {
                status: 'partial', memberCount: 2, searchableMemberCount: 2, searchedMemberCount: 1, failedMemberCount: 1,
                members: [{ repoId: 'ws-a', repoName: 'Alpha', totalMatches: 4, truncated: true }],
                failures: [{ repoId: 'ws-b', repoName: 'Bravo', reason: 'error', message: 'boom' }],
                totalMatches: 1, limit: 1,
            },
        }), { headers: JSON_HEADERS }));
        const res = await projectSearch(client).searchContent('g', 'needle', { limit: 1 });
        expect(res.members).toEqual([{ workspaceId: 'ws-a', repoName: 'Alpha', totalMatches: 4, truncated: true, matches: [
            { path: 'r.md', line: 2, text: 'a needle', startColumn: 2, endColumn: 8, before: [], after: [] },
        ] }]);
        expect(res.failures).toEqual([{ workspaceId: 'ws-b', repoName: 'Bravo', reason: 'error', message: 'boom' }]);
        expect(res).toMatchObject({ truncated: true, totalMatches: 1, limit: 1, status: 'partial' });
    });

    it('throws an unknown project as a 404', async () => {
        const { client } = clientWith(() => new Response(JSON.stringify({ code: 'not_found', message: 'Project not found: g' }), { status: 404, headers: JSON_HEADERS }));
        await expect(projectSearch(client).searchFiles('g', 'x')).rejects.toMatchObject({ status: 404, message: 'Project not found: g' });
    });
});
