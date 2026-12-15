import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('../../../src/react/api/badgeCounts');

import { fetchBadgeCounts } from '../../../src/react/api/badgeCounts';
import { resetSpaCocClientForTests } from '../../../src/react/api/cocClient';

let fetchMock: ReturnType<typeof vi.fn>;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
    resetSpaCocClientForTests();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('fetchBadgeCounts', () => {
    it('reads every scope of one server in a single ListRepos badges call', async () => {
        fetchMock.mockResolvedValue(json({ repos: [{ id: 'a', unreadCount: 2, ralphAwaitingInput: 1 }] }));
        const counts = await fetchBadgeCounts(undefined, ['a', 'b', 'a']);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0];
        expect(String(url)).toContain('coc.v1.ProjectService/ListRepos');
        const body = (init as RequestInit).body;
        expect(JSON.parse(typeof body === 'string' ? body : new TextDecoder().decode(body as Uint8Array))).toEqual({ ids: ['a', 'b'], badges: true });
        expect(counts?.get('a')).toEqual({ unread: 2, ralphAwaitingInput: 1 });
        expect(counts?.get('b')).toEqual({ unread: 0, ralphAwaitingInput: 0 });
    });

    it('throws when the server fails, so the caller can fall back', async () => {
        fetchMock.mockResolvedValue(json({ code: 'internal', message: 'boom' }, 500));
        await expect(fetchBadgeCounts(undefined, ['a'])).rejects.toThrow();
    });
});
