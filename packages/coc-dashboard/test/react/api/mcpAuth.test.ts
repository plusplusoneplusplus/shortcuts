import { describe, expect, it, vi } from 'vitest';
import { CocApiError } from '../../../src/react/api/coc-client';

vi.unmock('../../../src/react/api/mcpAuth');
const { mcpAuthApi, mcpAuthRequest } = await import('../../../src/react/api/mcpAuth');

type Call = { url: string; body: any };

function fakeFetch(answer: (call: Call) => { status?: number; body: unknown }) {
    const calls: Call[] = [];
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
        const raw = init?.body;
        const text = typeof raw === 'string' ? raw : raw ? new TextDecoder().decode(raw as Uint8Array) : '';
        const call = { url: String(url), body: text ? JSON.parse(text) : undefined };
        calls.push(call);
        const { status = 200, body } = answer(call);
        return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    });
    return { fetch, calls };
}

const pending = { id: 'r1', serverName: 'kusto', serverUrl: 'https://k.test/mcp', chatId: 'c1', repoId: 'ws', status: 'MCP_AUTH_STATUS_PENDING', createdAt: '1', updatedAt: '2' };

describe('mcpAuthApi over ExtensionService', () => {
    it('starts a sign-in and reads a request in the REST shapes', async () => {
        const { fetch, calls } = fakeFetch(call => call.url.endsWith('/CreateMcpAuthRequest')
            ? { body: { request: { id: 'r1', serverName: 'kusto', authorizationUrl: 'https://login.test', status: 'MCP_AUTH_STATUS_PENDING' } } }
            : { body: { request: { ...pending, status: 'MCP_AUTH_STATUS_FAILED', error: 'denied' } } });
        const api = mcpAuthApi({ apiBase: 'https://owner.test/api', fetch });
        expect(await api.start({ serverName: 'kusto', workspaceId: 'ws', force: true })).toEqual({ requestId: 'r1', authorizationUrl: 'https://login.test', alreadyAuthenticated: false });
        expect(calls[0]).toEqual({ url: 'https://owner.test/rpc/coc.v1.ExtensionService/CreateMcpAuthRequest', body: { serverName: 'kusto', repoId: 'ws', force: true } });
        expect(await api.get('r1')).toEqual({
            id: 'r1', serverName: 'kusto', serverUrl: 'https://k.test/mcp', processId: 'c1', workspaceId: 'ws', status: 'failed', createdAt: 1, updatedAt: 2, error: 'denied',
        });
    });

    it('answers already-authenticated starts without a request', async () => {
        const { fetch } = fakeFetch(() => ({ body: { alreadyAuthenticated: true } }));
        expect(await mcpAuthApi({ apiBase: '/api', fetch }).start({ serverName: 'kusto' })).toEqual({ requestId: '', alreadyAuthenticated: true });
    });

    it('maps old paths with owner guards onto the RPCs, and NotFound onto a 404', async () => {
        const { fetch, calls } = fakeFetch(call => call.url.endsWith('/DeleteMcpAuthRequest')
            ? { status: 404, body: { code: 'not_found', message: 'Pending OAuth request not found' } }
            : { body: { request: { ...pending, status: 'MCP_AUTH_STATUS_COMPLETED' }, retryEnqueued: true } });
        const request = mcpAuthRequest({ options: { baseUrl: 'https://owner.test', apiBasePath: '/api', fetch } } as any);
        expect(await request('/mcp-oauth/pending/r1/complete-and-retry?workspaceId=ws&processId=c1', { method: 'POST' })).toMatchObject({ status: 'completed', retryEnqueued: true });
        expect(calls[0].body).toEqual({ id: 'r1', retry: true, repoId: 'ws', chatId: 'c1' });
        const error = await request('/mcp-oauth/pending/r1?workspaceId=ws&processId=c1', { method: 'DELETE' }).catch(e => e);
        expect(error).toBeInstanceOf(CocApiError);
        expect(error.status).toBe(404);
    });
});
