import { afterEach, describe, expect, it, vi } from 'vitest';
import { GraphClient } from '../../src/teams/graph/graph-client';

const base = 'https://graph.microsoft.com/v1.0';
const item = (id: string, displayName: string) => ({ id, displayName });
const page = (value: unknown[], next?: string) => Response.json({ value, ...(next ? { '@odata.nextLink': next } : {}) });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('messaging Graph discovery and provisioning', () => {
    it('paginates team/channel discovery and validates saved IDs before reusing them', async () => {
        const fetch = vi.fn().mockResolvedValueOnce(page([], `${base}/me/joinedTeams?$skiptoken=next`))
            .mockResolvedValueOnce(page([item('team', 'CoC')]))
            .mockResolvedValueOnce(page([], `${base}/teams/team/channels?$skiptoken=next`))
            .mockResolvedValueOnce(page([item('channel', 'Machine')]));
        vi.stubGlobal('fetch', fetch);
        const client = new GraphClient({ bearerToken: 'graph' });
        expect(await client.resolveOrCreateTeamAndChannel('coc', 'machine', { teamId: 'team', channelId: 'channel' }))
            .toEqual({ teamId: 'team', channelId: 'channel' });
        expect(fetch.mock.calls.every(([url, init]) => url.startsWith(base) && init.method === 'GET')).toBe(true);
    });

    it('rejects stale saved targets and creates the missing channel in the accessible team', async () => {
        const fetch = vi.fn().mockResolvedValueOnce(page([item('current-team', 'CoC')]))
            .mockResolvedValueOnce(page([item('stale-channel', 'Other')]))
            .mockResolvedValueOnce(Response.json({ id: 'new-channel' }));
        vi.stubGlobal('fetch', fetch);
        const client = new GraphClient({ bearerToken: 'graph' });
        expect(await client.resolveOrCreateTeamAndChannel('CoC', 'Machine', { teamId: 'old-team', channelId: 'stale-channel' }))
            .toEqual({ teamId: 'current-team', channelId: 'new-channel' });
        expect(fetch.mock.calls[2]).toMatchObject([`${base}/teams/current-team/channels`, { method: 'POST' }]);
    });

    it('waits for asynchronous team provisioning before creating its channel', async () => {
        vi.useFakeTimers();
        const operation = `${base}/teams('new-team')/operations('operation')`;
        const fetch = vi.fn().mockResolvedValueOnce(page([]))
            .mockResolvedValueOnce(new Response(null, { status: 202, headers: { 'Content-Location': operation } }))
            .mockResolvedValueOnce(Response.json({ status: 'inProgress' }))
            .mockResolvedValueOnce(Response.json({ status: 'succeeded', targetResourceId: 'new-team' }))
            .mockResolvedValueOnce(page([])).mockResolvedValueOnce(Response.json({ id: 'new-channel' }));
        vi.stubGlobal('fetch', fetch);
        const pending = new GraphClient({ bearerToken: 'graph' }).resolveOrCreateTeamAndChannel('CoC', 'Machine');
        await vi.advanceTimersByTimeAsync(4000);
        expect(await pending).toEqual({ teamId: 'new-team', channelId: 'new-channel' });
        expect(fetch.mock.calls.map(([url]) => url)).toEqual([
            `${base}/me/joinedTeams`, `${base}/teams`, operation, operation,
            `${base}/teams/new-team/channels`, `${base}/teams/new-team/channels`,
        ]);
    });

    it.each(['https://foreign.example/token', `${base}/users?$skiptoken=secret`])('rejects foreign discovery cursors %s', async next => {
        const fetch = vi.fn().mockResolvedValueOnce(page([], next));
        vi.stubGlobal('fetch', fetch);
        await expect(new GraphClient({ bearerToken: 'graph' }).listJoinedTeams()).rejects.toThrow('invalid');
        expect(fetch).toHaveBeenCalledOnce();
    });

    it('fails closed on discovery errors and duplicate names without provisioning', async () => {
        const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 403 }));
        vi.stubGlobal('fetch', fetch);
        const client = new GraphClient({ bearerToken: 'graph' });
        await expect(client.resolveOrCreateTeamAndChannel('CoC', 'Machine')).rejects.toMatchObject({ status: 403 });
        fetch.mockResolvedValueOnce(page([item('one', 'CoC'), item('two', 'CoC')]));
        await expect(client.resolveOrCreateTeamAndChannel('CoC', 'Machine')).rejects.toThrow('Multiple');
        expect(fetch.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true);
    });

    it('renews only on 401, using the same explicit credential owner', async () => {
        const acquireToken = vi.fn().mockResolvedValueOnce('expired').mockResolvedValueOnce('renewed');
        const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 401 })).mockResolvedValueOnce(page([]));
        vi.stubGlobal('fetch', fetch);
        expect(await new GraphClient({ bearerToken: 'initial', acquireToken }).listJoinedTeams()).toEqual([]);
        expect(acquireToken.mock.calls.map(call => call[1])).toEqual([undefined, true]);
        expect(fetch.mock.calls.map(([, init]) => init.headers.Authorization)).toEqual(['Bearer expired', 'Bearer renewed']);
    });

    it('cancels pending provisioning and never discovers or creates channels afterward', async () => {
        vi.useFakeTimers();
        const signal = new AbortController();
        const fetch = vi.fn().mockResolvedValueOnce(page([]))
            .mockResolvedValueOnce(new Response(null, { status: 202, headers: {
                'Content-Location': `${base}/teams('team')/operations('op')`,
            } }));
        vi.stubGlobal('fetch', fetch);
        const pending = new GraphClient({ bearerToken: 'graph', signal: signal.signal }).resolveOrCreateTeamAndChannel('CoC', 'Machine');
        const rejected = expect(pending).rejects.toThrow();
        await vi.advanceTimersByTimeAsync(0);
        signal.abort();
        await rejected;
        expect(fetch).toHaveBeenCalledTimes(2);
    });
});
