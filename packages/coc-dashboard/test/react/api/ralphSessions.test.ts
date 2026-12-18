import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('../../../src/react/api/ralphSessions');

import { ralphSessions } from '../../../src/react/api/ralphSessions';
import { CocClient } from '../../../src/react/api/coc-client';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const bodyOf = (init: unknown) => {
    const body = (init as RequestInit).body;
    return JSON.parse(typeof body === 'string' ? body : new TextDecoder().decode(body as Uint8Array));
};

let fetchMock: ReturnType<typeof vi.fn>;
const clientAt = (baseUrl: string) => new CocClient({ baseUrl, fetch: fetchMock as unknown as typeof fetch });
const ids = Array.from({ length: 13 }, (_, i) => `repo-${i}`);

beforeEach(() => { fetchMock = vi.fn(); });
afterEach(() => vi.unstubAllGlobals());

describe('ralphAttentionBatch', () => {
    it('asks once for 13 repos and gives each repo its own count', async () => {
        fetchMock.mockResolvedValue(json({ automations: [
            { id: 'a', repoId: 'repo-3' }, { id: 'b', repoId: 'repo-3' }, { id: 'c', repoId: 'repo-9' }, { id: 'd', repoId: 'other' },
        ] }));
        const counts = await ralphSessions(clientAt('http://one.test')).ralphAttentionBatch(ids);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0];
        expect(String(url)).toContain('AutomationService/ListAutomations');
        expect(bodyOf(init)).toEqual({ ralph: true, awaitingInputOnly: true, repoIds: ids });
        expect(Object.keys(counts)).toEqual(ids);
        expect(counts['repo-3']).toBe(2);
        expect(counts['repo-9']).toBe(1);
        expect(counts['repo-0']).toBe(0);
    });

    it('falls back to one request per repo on a server that predates repo_ids, and remembers it', async () => {
        fetchMock.mockImplementation(async (_url, init) => {
            const body = bodyOf(init);
            if (!body.repoId) return json({ code: 'invalid_argument', message: 'repo_id is required' }, 400);
            return json({ automations: body.repoId === 'repo-1' ? [{ id: 'x', repoId: 'repo-1' }] : [] });
        });
        const api = ralphSessions(clientAt('http://old.test'));
        const counts = await api.ralphAttentionBatch(ids.slice(0, 3));
        expect(counts).toEqual({ 'repo-0': 0, 'repo-1': 1, 'repo-2': 0 });
        expect(fetchMock).toHaveBeenCalledTimes(1 + 3);
        fetchMock.mockClear();
        await api.ralphAttentionBatch(ids.slice(0, 3));
        expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('uses the one-repo form for a single repo', async () => {
        fetchMock.mockResolvedValue(json({ automations: [] }));
        await ralphSessions(clientAt('http://single.test')).ralphAttentionBatch(['repo-0']);
        expect(bodyOf(fetchMock.mock.calls[0][1])).toEqual({ repoId: 'repo-0', ralph: true, awaitingInputOnly: true });
    });
});
