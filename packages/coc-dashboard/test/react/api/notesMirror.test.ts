import { describe, expect, it, vi } from 'vitest';
import { CocClient } from '../../../src/react/api/coc-client';

vi.unmock('../../../src/react/api/notesMirror');
const { notesMirrorApi } = await import('../../../src/react/api/notesMirror');

describe('notesMirrorApi', () => {
    it('reads the notes mirror over GitService on the client\'s server', async () => {
        const fetch = vi.fn(async () => new Response(JSON.stringify({ mirror: { enabled: true, lastSyncTime: '2026-12-01T10:00:00Z' } }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        const client = new CocClient({ baseUrl: 'http://remote:4000', fetch: fetch as never });
        const status = await notesMirrorApi(client).getStatus('my_work');
        expect(String((fetch.mock.calls[0] as unknown[])[0])).toBe('http://remote:4000/rpc/coc.v1.GitService/GetNotesMirror');
        expect(status).toMatchObject({ enabled: true, inProgress: false, lastSyncTime: '2026-12-01T10:00:00.000Z', lastError: null, reconcileReport: null });
    });

    it('syncs now with SyncNotesMirror', async () => {
        const fetch = vi.fn(async () => new Response(JSON.stringify({ mirror: { enabled: true } }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        const client = new CocClient({ baseUrl: 'http://remote:4000', fetch: fetch as never });
        await notesMirrorApi(client).trigger('my_work');
        const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
        expect(String(url)).toBe('http://remote:4000/rpc/coc.v1.GitService/SyncNotesMirror');
        const body = typeof init.body === 'string' ? init.body : new TextDecoder().decode(init.body as Uint8Array);
        expect(JSON.parse(body)).toEqual({ repoId: 'my_work' });
    });
});
