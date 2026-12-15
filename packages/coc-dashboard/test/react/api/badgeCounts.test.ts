import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('../../../src/react/api/badgeCounts');

import { fetchBadgeCounts, resetBadgeCountsForTests } from '../../../src/react/api/badgeCounts';
import { resetSpaCocClientForTests } from '../../../src/react/api/cocClient';

let fetchMock: ReturnType<typeof vi.fn>;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
    resetBadgeCountsForTests();
    resetSpaCocClientForTests();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('fetchBadgeCounts', () => {
    it('reads every scope of one server in a single GetBadgeCounts call', async () => {
        fetchMock.mockResolvedValue(json({ counts: { a: { unreadCount: 2, ralphAwaitingInput: 1 }, b: {} } }));
        const counts = await fetchBadgeCounts(undefined, ['a', 'b', 'a']);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0];
        expect(String(url)).toContain('coc.v1.ProjectService/GetBadgeCounts');
        const body = (init as RequestInit).body;
        expect(JSON.parse(typeof body === 'string' ? body : new TextDecoder().decode(body as Uint8Array))).toEqual({ scopeIds: ['a', 'b'] });
        expect(counts?.get('a')).toEqual({ unread: 2, ralphAwaitingInput: 1 });
        expect(counts?.get('b')).toEqual({ unread: 0, ralphAwaitingInput: 0 });
    });

    it('answers undefined for a server without the RPC and stops asking it', async () => {
        fetchMock.mockResolvedValue(json({ code: 'unimplemented', message: 'no such method' }, 404));
        expect(await fetchBadgeCounts(undefined, ['a'])).toBeUndefined();
        expect(await fetchBadgeCounts(undefined, ['a'])).toBeUndefined();
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });
});
