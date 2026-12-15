import { afterEach, describe, expect, it, vi } from 'vitest';
import { CocClient } from '../../../src/react/api/coc-client';

const target = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('../../../src/react/api/cocClient', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../src/react/api/cocClient')>()),
    getCocClientFor: () => target.client,
}));

const { readProjectChatFeed, searchProjectContent, searchProjectFiles } = await import('../../../src/react/repos/projectRpc');
const { pullAllRepoGroup } = await import('../../../src/react/repos/repoGroupService');

const JSON_HEADERS = { 'content-type': 'application/json' };
const OWNER = 'https://owner.example';

function clientWith(answer: (body: any) => Response) {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
        const raw = init?.body;
        return answer(raw ? JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw as Uint8Array)) : {});
    });
    const client = new CocClient({ baseUrl: OWNER, fetch: fetchMock as unknown as typeof fetch });
    target.client = client;
    return { client, fetchMock };
}

function sentBody(fetchMock: ReturnType<typeof vi.fn>) {
    const raw = fetchMock.mock.calls[0][1]!.body;
    return JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw as Uint8Array));
}

afterEach(() => vi.restoreAllMocks());

describe('project activity over ChatService and GitService', () => {
    it('reads the project feed through ListChats and answers the group feed shape', async () => {
        const { fetchMock } = clientWith(() => new Response(JSON.stringify({
            nextPageToken: 'next',
            projectFeed: {
                membershipKey: 'k1',
                sources: [{ repoId: 'g', role: 'group', name: 'G', available: true }, { repoId: 'ws-a', role: 'member', name: 'Alpha', available: true }],
                running: [{ ownerId: 'ws-a', queueTaskId: 't1', item: { id: 'c1', status: 'running' } }],
                history: [{ ownerId: 'g', item: { id: 'c2', status: 'completed' } }],
                snippets: [{ ownerId: 'ws-a', chatId: 'c1', text: 'hi' }],
                counts: { total: 2, running: 1, history: 1, byOwner: { g: 1, 'ws-a': 1 } },
                hasMore: true,
            },
        }), { headers: JSON_HEADERS }));
        const res = await readProjectChatFeed('g', { limit: 10, statuses: ['running'], q: 'x' }, OWNER);
        expect(String(fetchMock.mock.calls[0][0])).toBe('https://owner.example/rpc/coc.v1.ChatService/ListChats');
        expect(sentBody(fetchMock)).toMatchObject({ projectId: 'g', pageSize: 10, projectFeed: { statuses: ['running'], query: 'x' } });
        expect(res).toMatchObject({
            groupId: 'g',
            membershipKey: 'k1',
            nextCursor: 'next',
            hasMore: true,
            running: [{ id: 'c1', status: 'running', ownerWorkspaceId: 'ws-a', queueTaskId: 't1' }],
            history: [{ id: 'c2', status: 'completed', ownerWorkspaceId: 'g' }],
        });
        expect(res.sources.map(s => s.workspaceId)).toEqual(['g', 'ws-a']);
    });

    it('throws a stale cursor as a 409 STALE_CURSOR', async () => {
        clientWith(() => new Response(JSON.stringify({ code: 'failed_precondition', message: 'stale cursor' }), { status: 400, headers: JSON_HEADERS }));
        await expect(readProjectChatFeed('g', { cursor: 'old' }, OWNER)).rejects.toMatchObject({ status: 409, code: 'STALE_CURSOR' });
    });

    it('pulls every member through GitService.Run pull_all', async () => {
        const { fetchMock } = clientWith(() => new Response(JSON.stringify({
            success: true,
            memberPulls: [{ repoId: 'ws-a', name: 'Alpha', outcome: 'success', updated: true }, { repoId: 'ws-b', outcome: 'skipped-stale', message: 'gone' }],
        }), { headers: JSON_HEADERS }));
        const res = await pullAllRepoGroup('g', OWNER);
        expect(String(fetchMock.mock.calls[0][0])).toBe('https://owner.example/rpc/coc.v1.GitService/Run');
        expect(sentBody(fetchMock)).toMatchObject({ repoId: 'g', pullAll: {} });
        expect(res.results).toEqual([
            { workspaceId: 'ws-a', name: 'Alpha', outcome: 'success', updated: true },
            { workspaceId: 'ws-b', outcome: 'skipped-stale', message: 'gone' },
        ]);
    });
});

describe('project search over FileService', () => {
    it('sends a project-root name search to the owning server and answers the group shape', async () => {
        const { fetchMock } = clientWith(() => new Response(JSON.stringify({
            results: [{ path: 'src/a.ts', text: 'a.ts', highlights: [{ start: 4, length: 1 }], score: 9, repoId: 'ws-a', repoName: 'Alpha' }],
            project: { status: 'partial', memberCount: 2, searchableMemberCount: 1, searchedMemberCount: 1, unavailableMemberCount: 1 },
        }), { headers: JSON_HEADERS }));
        const res = await searchProjectFiles('group 1', 'a', { limit: 5 }, OWNER);
        expect(String(fetchMock.mock.calls[0][0])).toBe('https://owner.example/rpc/coc.v1.FileService/SearchFiles');
        const raw = fetchMock.mock.calls[0][1]!.body;
        expect(JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw as Uint8Array))).toMatchObject({ root: { kind: 'ROOT_KIND_PROJECT', id: 'group 1' }, query: 'a', limit: 5 });
        expect(res).toEqual({
            status: 'partial', memberCount: 2, searchableMemberCount: 1, searchedMemberCount: 1, unavailableMemberCount: 1, failedMemberCount: 0,
            results: [{ workspaceId: 'ws-a', repoName: 'Alpha', path: 'src/a.ts', score: 9, indices: [4] }],
        });
    });

    it('groups text matches by member and keeps failures', async () => {
        clientWith(() => new Response(JSON.stringify({
            results: [{ path: 'r.md', line: 2, text: 'a needle', highlights: [{ start: 2, length: 6 }], repoId: 'ws-a', repoName: 'Alpha' }],
            truncated: true,
            project: {
                status: 'partial', memberCount: 2, searchableMemberCount: 2, searchedMemberCount: 1, failedMemberCount: 1,
                members: [{ repoId: 'ws-a', repoName: 'Alpha', totalMatches: 4, truncated: true }],
                failures: [{ repoId: 'ws-b', repoName: 'Bravo', reason: 'error', message: 'boom' }],
                totalMatches: 1, limit: 1,
            },
        }), { headers: JSON_HEADERS }));
        const res = await searchProjectContent('g', 'needle', { limit: 1 }, OWNER);
        expect(res.members).toEqual([{ workspaceId: 'ws-a', repoName: 'Alpha', totalMatches: 4, truncated: true, matches: [
            { path: 'r.md', line: 2, text: 'a needle', startColumn: 2, endColumn: 8, before: [], after: [] },
        ] }]);
        expect(res.failures).toEqual([{ workspaceId: 'ws-b', repoName: 'Bravo', reason: 'error', message: 'boom' }]);
        expect(res).toMatchObject({ truncated: true, totalMatches: 1, limit: 1, status: 'partial' });
    });

    it('throws an unknown project as a 404', async () => {
        clientWith(() => new Response(JSON.stringify({ code: 'not_found', message: 'Project not found: g' }), { status: 404, headers: JSON_HEADERS }));
        await expect(searchProjectFiles('g', 'x', {}, OWNER)).rejects.toMatchObject({ status: 404, message: 'Project not found: g' });
    });
});
