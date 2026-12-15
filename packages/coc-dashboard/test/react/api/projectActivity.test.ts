import { afterEach, describe, expect, it, vi } from 'vitest';
import { CocClient } from '../../../src/react/api/coc-client';

vi.unmock('../../../src/react/api/projectActivity');
const { projectActivity } = await import('../../../src/react/api/projectActivity');

const JSON_HEADERS = { 'content-type': 'application/json' };

function clientWith(answer: (body: any) => Response) {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
        const raw = init?.body;
        return answer(raw ? JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw as Uint8Array)) : {});
    });
    const client = new CocClient({ baseUrl: 'https://owner.example', fetch: fetchMock as unknown as typeof fetch });
    return { client, fetchMock };
}

function sentBody(fetchMock: ReturnType<typeof vi.fn>) {
    const raw = fetchMock.mock.calls[0][1]!.body;
    return JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw as Uint8Array));
}

afterEach(() => vi.restoreAllMocks());

describe('project activity over ChatService and GitService', () => {
    it('reads the project feed through ListChats and answers the group feed shape', async () => {
        const { client, fetchMock } = clientWith(() => new Response(JSON.stringify({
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
        const res = await projectActivity(client).chats('g', { limit: 10, statuses: ['running'], q: 'x' });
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
        const { client } = clientWith(() => new Response(JSON.stringify({ code: 'failed_precondition', message: 'stale cursor' }), { status: 400, headers: JSON_HEADERS }));
        await expect(projectActivity(client).chats('g', { cursor: 'old' })).rejects.toMatchObject({ status: 409, code: 'STALE_CURSOR' });
    });

    it('pulls every member through GitService.Run pull_all', async () => {
        const { client, fetchMock } = clientWith(() => new Response(JSON.stringify({
            success: true,
            memberPulls: [{ repoId: 'ws-a', name: 'Alpha', outcome: 'success', updated: true }, { repoId: 'ws-b', outcome: 'skipped-stale', message: 'gone' }],
        }), { headers: JSON_HEADERS }));
        const res = await projectActivity(client).pullAll('g');
        expect(String(fetchMock.mock.calls[0][0])).toBe('https://owner.example/rpc/coc.v1.GitService/Run');
        expect(sentBody(fetchMock)).toMatchObject({ repoId: 'g', pullAll: {} });
        expect(res.results).toEqual([
            { workspaceId: 'ws-a', name: 'Alpha', outcome: 'success', updated: true },
            { workspaceId: 'ws-b', outcome: 'skipped-stale', message: 'gone' },
        ]);
    });

    it('throws an unknown project as a 404', async () => {
        const { client } = clientWith(() => new Response(JSON.stringify({ code: 'not_found', message: 'Project not found: g' }), { status: 404, headers: JSON_HEADERS }));
        await expect(projectActivity(client).pullAll('g')).rejects.toMatchObject({ status: 404, message: 'Project not found: g' });
    });
});
