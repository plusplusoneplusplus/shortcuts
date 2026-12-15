import { describe, it, expect, vi } from 'vitest';
vi.unmock('../../../src/react/api/rpc');
vi.unmock('../../../src/react/api/prompts');
import type { CocClient } from '../../../src/react/api/coc-client';
import { promptsApi } from '../../../src/react/api/prompts';

const connectResponse = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const bodyOf = (fetchMock: ReturnType<typeof vi.fn>, call = 0) => {
    const body = fetchMock.mock.calls[call][1]?.body;
    return JSON.parse(typeof body === 'string' ? body : new TextDecoder().decode(body as Uint8Array));
};
const urlOf = (fetchMock: ReturnType<typeof vi.fn>, call = 0) => String(fetchMock.mock.calls[call][0]);
const clientAt = (baseUrl: string, fetchMock: ReturnType<typeof vi.fn>) =>
    ({ options: { baseUrl, apiBasePath: '/api', fetch: fetchMock } }) as unknown as CocClient;

const prompt = (extra: Record<string, unknown> = {}) => ({
    id: 'prompt:task-creation', kind: 'EXTENSION_KIND_PROMPT', name: 'Task Creation', description: 'Plans',
    prompt: { group: 'Pipeline', source: 'forge/tasks', text: 'Ask: ${description}', ...extra },
});

describe('promptsApi over ExtensionService', () => {
    it("lists prompts by id on the admin client's own server", async () => {
        const fetchMock = vi.fn().mockImplementation(async () => connectResponse({ extensions: [prompt()] }));
        const all = await promptsApi(clientAt('https://remote.test', fetchMock)).getPrompts();
        expect(urlOf(fetchMock)).toBe('https://remote.test/rpc/coc.v1.ExtensionService/ListExtensions');
        expect(bodyOf(fetchMock)).toEqual({ kinds: ['EXTENSION_KIND_PROMPT'] });
        expect(all).toEqual({ 'task-creation': {
            id: 'task-creation', title: 'Task Creation', group: 'Pipeline', source: 'forge/tasks', description: 'Plans',
            text: 'Ask: ${description}',
        } });
    });

});
