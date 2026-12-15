import { describe, it, expect, vi } from 'vitest';
vi.unmock('../../../src/react/api/rpc');
vi.unmock('../../../src/react/api/workItems');
import type { CocClient } from '../../../src/react/api/coc-client';
import { workItemsApi } from '../../../src/react/api/workItems';

function connectResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const bodyOf = (fetchMock: ReturnType<typeof vi.fn>, call = 0) => {
    const body = fetchMock.mock.calls[call][1]?.body;
    return JSON.parse(typeof body === 'string' ? body : new TextDecoder().decode(body as Uint8Array));
};

function clientAt(baseUrl: string, fetchMock: ReturnType<typeof vi.fn>): CocClient {
    return { options: { baseUrl, apiBasePath: '/api', fetch: fetchMock } } as unknown as CocClient;
}

const record = { id: 'wi-1', title: 'Fix', status: 'created', pinnedAt: '2026-12-01T00:00:00Z' };

describe('workItemsApi over WorkItemService', () => {
    it("lists on the client's own server and answers the stored records", async () => {
        const fetchMock = vi.fn().mockImplementation(async () => connectResponse({ workItems: [{ id: 'wi-1', details: record }], total: 3, nextPageToken: '1' }));
        const page = await workItemsApi(clientAt('https://remote.test', fetchMock)).listForOrigin('gh_acme', { status: 'created', limit: 1, q: 'fix' }, { workspaceId: 'ws-1' });

        expect(String(fetchMock.mock.calls[0][0])).toBe('https://remote.test/rpc/coc.v1.WorkItemService/ListWorkItems');
        expect(bodyOf(fetchMock)).toEqual({ repoId: 'ws-1', originId: 'gh_acme', statuses: ['WORK_ITEM_STATUS_CREATED'], query: 'fix', pageSize: 1 });
        expect(page).toEqual({ items: [record], total: 3, hasMore: true });
    });

    it('writes REST update fields through the details mask', async () => {
        const fetchMock = vi.fn().mockImplementation(async () => connectResponse({ workItem: { id: 'wi-1', details: { ...record, autoExecute: true } } }));
        const updated = await workItemsApi(clientAt('', fetchMock)).updateForOrigin('gh_acme', 'wi-1', { autoExecute: true }, { workspaceId: 'ws-1' });
        expect(bodyOf(fetchMock)).toEqual({ repoId: 'ws-1', originId: 'gh_acme', workItem: { id: 'wi-1', details: { autoExecute: true } }, updateMask: 'details' });
        expect(updated).toMatchObject({ autoExecute: true });
    });

    it('runs an action and answers its result; errors keep the HTTP status', async () => {
        const fetchMock = vi.fn()
            .mockImplementationOnce(async () => connectResponse({ workItem: { id: 'wi-1' }, result: { taskId: 't1' } }))
            .mockImplementationOnce(async () => connectResponse({ code: 'not_found', message: 'Work item not found' }, 404));
        const api = workItemsApi(clientAt('', fetchMock));
        expect(await api.requestChangesForOrigin('gh_acme', 'wi-1', { comments: 'redo' }, { workspaceId: 'ws-1' })).toEqual({ taskId: 't1' });
        expect(bodyOf(fetchMock)).toMatchObject({ id: 'wi-1', action: 'WORK_ITEM_ACTION_REQUEST_CHANGES', input: { comments: 'redo' } });
        await expect(api.getForOrigin('gh_acme', 'nope')).rejects.toMatchObject({ status: 404, message: 'Work item not found' });
    });
});
