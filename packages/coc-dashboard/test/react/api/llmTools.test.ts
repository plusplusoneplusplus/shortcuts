import { describe, it, expect, vi } from 'vitest';
vi.unmock('../../../src/react/api/rpc');
vi.unmock('../../../src/react/api/llmTools');
import type { CocClient } from '../../../src/react/api/coc-client';
import { llmToolsApi } from '../../../src/react/api/llmTools';

const connectResponse = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const bodyOf = (fetchMock: ReturnType<typeof vi.fn>, call = 0) => {
    const body = fetchMock.mock.calls[call][1]?.body;
    return JSON.parse(typeof body === 'string' ? body : new TextDecoder().decode(body as Uint8Array));
};
const urlOf = (fetchMock: ReturnType<typeof vi.fn>, call = 0) => String(fetchMock.mock.calls[call][0]);
const clientAt = (baseUrl: string, fetchMock: ReturnType<typeof vi.fn>) =>
    ({ options: { baseUrl, apiBasePath: '/api', fetch: fetchMock } }) as unknown as CocClient;

const listed = {
    extensions: [
        { id: 'tool:ask_user', kind: 'EXTENSION_KIND_LLM_TOOL', name: 'ask_user', description: 'Ask', enabled: true,
            llmTool: { label: 'Ask User', enabledByDefault: true, paramsKnown: true, params: [{ name: 'q', type: 'string', required: true }] } },
        { id: 'tool:web_fetch', kind: 'EXTENSION_KIND_LLM_TOOL', name: 'web_fetch', description: 'Fetch',
            llmTool: { label: 'Web Fetch', approvalGateable: true, approvalRequired: true } },
    ],
    llmToolPolicy: { disabled: ['web_fetch'], approvalRequired: ['web_fetch'] },
    conversationRetrievalAvailable: true,
};

describe('llmToolsApi over ExtensionService', () => {
    it("reads a repo's tools in the REST shape from the client's own server", async () => {
        const fetchMock = vi.fn().mockImplementation(async () => connectResponse(listed));
        const config = await llmToolsApi(clientAt('https://remote.test', fetchMock)).getLlmToolsConfig('repo/a');
        expect(urlOf(fetchMock)).toBe('https://remote.test/rpc/coc.v1.ExtensionService/ListExtensions');
        expect(bodyOf(fetchMock)).toEqual({ kinds: ['EXTENSION_KIND_LLM_TOOL'], repoId: 'repo/a' });
        expect(config).toEqual({
            tools: [
                { name: 'ask_user', label: 'Ask User', description: 'Ask', enabledByDefault: true, params: [{ name: 'q', type: 'string', required: true }], approvalGateable: false },
                { name: 'web_fetch', label: 'Web Fetch', description: 'Fetch', enabledByDefault: false, approvalGateable: true },
            ],
            disabledLlmTools: ['web_fetch'],
            approvalRequiredLlmTools: ['web_fetch'],
            conversationRetrievalAvailable: true,
        });
    });

    it('updates only the lists it is given, then re-reads', async () => {
        const fetchMock = vi.fn()
            .mockImplementationOnce(async () => connectResponse({}))
            .mockImplementationOnce(async () => connectResponse(listed));
        const config = await llmToolsApi(clientAt('', fetchMock)).updateLlmToolsConfig('repo-a', { approvalRequiredLlmTools: ['web_fetch'] });
        expect(urlOf(fetchMock)).toBe('/rpc/coc.v1.ExtensionService/UpdateExtension');
        expect(bodyOf(fetchMock)).toEqual({
            repoId: 'repo-a',
            extension: { kind: 'EXTENSION_KIND_LLM_TOOL', llmToolPolicy: { approvalRequired: ['web_fetch'] } },
            updateMask: 'llmToolPolicy.approvalRequired',
        });
        expect(config.approvalRequiredLlmTools).toEqual(['web_fetch']);
    });
});
