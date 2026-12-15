import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import {
    useRemoteServerHealth,
    type ServerHealthState,
} from '../../../src/react/hooks/useRemoteServerHealth';
import type { RemoteServer } from '../../../src/react/utils/serverRegistry';
import { rpcRequestBody } from '../../helpers/rpc-fetch';

const SERVER_A: RemoteServer = {
    id: 'a',
    kind: 'url',
    label: 'Box A',
    url: 'https://a.example.com',
    addedAt: 100,
    updatedAt: 100,
};

const SERVER_B: RemoteServer = {
    id: 'b',
    kind: 'devtunnel',
    label: 'Box B',
    tunnelId: 'box-b',
    addedAt: 200,
    updatedAt: 200,
};

const EMPTY_SERVERS: RemoteServer[] = [];
const ONE_SERVER: RemoteServer[] = [SERVER_A];
const TWO_SERVERS: RemoteServer[] = [SERVER_A, SERVER_B];

const KIND: Record<string, string> = { url: 'REMOTE_SERVER_KIND_URL', devtunnel: 'REMOTE_SERVER_KIND_DEV_TUNNEL', ssh: 'REMOTE_SERVER_KIND_SSH' };

/**
 * ServerService.GetRemoteServer's answer (Connect JSON) for a health check
 * that found `body`; a non-2xx check is a health with its error, not online.
 */
function jsonResponse(body: any, status = 200): Response {
    const ok = status >= 200 && status < 300;
    const health = {
        serverId: body.serverId ?? '', online: ok && body.status === 'online', ...(body.kind ? { kind: KIND[body.kind] } : {}),
        ...(body.effectiveUrl ? { effectiveUrl: body.effectiveUrl } : {}), ...(body.localPort ? { localPort: body.localPort } : {}),
        ...(body.version ? { version: body.version } : {}), ...(body.commit ? { commit: body.commit } : {}),
        ...(body.serverName ? { serverName: body.serverName } : {}), ...(body.uptime ? { uptimeSeconds: String(body.uptime) } : {}),
        ...(body.processCount ? { processCount: body.processCount } : {}), ...(body.error ? { error: body.error } : {}),
        ...(body.lastChecked ? { checkedAt: new Date(body.lastChecked).toISOString() } : {}),
    };
    return new Response(JSON.stringify({ health }), { status: 200, headers: { 'content-type': 'application/json' } });
}
const GET_SERVER = '/rpc/coc.v1.ServerService/GetRemoteServer';

describe('useRemoteServerHealth', () => {
    let fetchMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('returns an empty array when given no servers', () => {
        const { result, unmount } = renderHook(() => useRemoteServerHealth(EMPTY_SERVERS));
        try {
            expect(result.current.healthStates).toEqual([]);
        } finally {
            unmount();
        }
    });

    it('starts with status="checking" before any fetch resolves', () => {
        let resolveFetch: (value: Response) => void = () => {};
        fetchMock.mockReturnValue(new Promise<Response>(r => { resolveFetch = r; }));
        const { result, unmount } = renderHook(() => useRemoteServerHealth(ONE_SERVER));
        try {
            expect(result.current.healthStates).toHaveLength(1);
            expect(result.current.healthStates[0].status).toBe('checking');
            expect(result.current.healthStates[0].server).toEqual(SERVER_A);
        } finally {
            unmount();
            resolveFetch(jsonResponse({}, 500));
        }
    });

    it('polls backend health and populates returned metadata', async () => {
        fetchMock.mockImplementation(async () => jsonResponse({
            serverId: 'a',
            kind: 'url',
            status: 'online',
            effectiveUrl: 'https://a.example.com',
            uptime: 1234,
            processCount: 7,
            version: '1.2.3',
            commit: 'abc1234',
            serverName: 'box-a',
            lastChecked: 10,
        }));

        const { result, unmount } = renderHook(() => useRemoteServerHealth(ONE_SERVER));
        try {
            await waitFor(() => expect(result.current.healthStates[0].status).toBe('online'));
            const state = result.current.healthStates[0];
            expect(fetchMock).toHaveBeenCalledWith(GET_SERVER, expect.any(Object));
            expect(rpcRequestBody(fetchMock.mock.calls[0][1])).toEqual({ id: 'a' });
            expect(state.uptime).toBe(1234);
            expect(state.processCount).toBe(7);
            expect(state.version).toBe('1.2.3');
            expect(state.commit).toBe('abc1234');
            expect(state.serverName).toBe('box-a');
            expect(state.effectiveUrl).toBe('https://a.example.com');
            expect(state.lastChecked).toBe(10);
        } finally {
            unmount();
        }
    });

    it('marks a server offline when fetch throws', async () => {
        fetchMock.mockRejectedValue(new Error('network down'));
        const { result, unmount } = renderHook(() => useRemoteServerHealth(ONE_SERVER));
        try {
            await waitFor(() => expect(result.current.healthStates[0].status).toBe('offline'));
            expect(result.current.healthStates[0].error).toBe('network down');
            expect(result.current.healthStates[0].lastChecked).toBeTypeOf('number');
        } finally {
            unmount();
        }
    });

    it('marks a server offline when backend health returns a non-200 status', async () => {
        fetchMock.mockImplementation(async () => jsonResponse({ error: 'bad' }, 503));
        const { result, unmount } = renderHook(() => useRemoteServerHealth(ONE_SERVER));
        try {
            await waitFor(() => expect(result.current.healthStates[0].status).toBe('offline'));
            expect(result.current.healthStates[0].error).toBe('bad');
        } finally {
            unmount();
        }
    });

    it('polls every server independently and returns one entry per server', async () => {
        fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
            if (rpcRequestBody(init).id === 'a') {
                return Promise.resolve(jsonResponse({
                    serverId: 'a',
                    kind: 'url',
                    status: 'online',
                    version: 'v-a',
                    uptime: 10,
                    lastChecked: 1,
                }));
            }
            return Promise.resolve(jsonResponse({
                serverId: 'b',
                kind: 'devtunnel',
                status: 'offline',
                tunnelId: 'box-b',
                localPort: 4000,
                error: 'B is down',
                lastChecked: 2,
            }));
        });

        const { result, unmount } = renderHook(() => useRemoteServerHealth(TWO_SERVERS));
        try {
            await waitFor(() => {
                expect(result.current.healthStates).toHaveLength(2);
                const a = result.current.healthStates.find(s => s.server.id === 'a');
                const b = result.current.healthStates.find(s => s.server.id === 'b');
                expect(a?.status).toBe('online');
                expect(b?.status).toBe('offline');
            });
            expect(result.current.healthStates.find(s => s.server.id === 'a')?.version).toBe('v-a');
            expect(result.current.healthStates.find(s => s.server.id === 'b')?.error).toBe('B is down');
            expect(result.current.healthStates.find(s => s.server.id === 'b')?.localPort).toBe(4000);
        } finally {
            unmount();
        }
    });

    it('clears the polling interval on unmount', () => {
        let resolveFetch: (value: Response) => void = () => {};
        fetchMock.mockReturnValue(new Promise<Response>(r => { resolveFetch = r; }));
        const clearSpy = vi.spyOn(global, 'clearInterval');
        const { unmount } = renderHook(() => useRemoteServerHealth(ONE_SERVER));
        unmount();
        expect(clearSpy).toHaveBeenCalled();
        resolveFetch(jsonResponse({}, 500));
    });

    it('refetch() triggers an immediate re-poll without waiting for the interval', async () => {
        vi.useFakeTimers();
        fetchMock.mockImplementation(async () => jsonResponse({
            serverId: 'a',
            kind: 'url',
            status: 'online',
            lastChecked: 1,
        }));

        const { result, unmount } = renderHook(() => useRemoteServerHealth(ONE_SERVER));
        try {
            await act(async () => {
                await vi.advanceTimersByTimeAsync(0);
            });
            expect(result.current.healthStates[0].status).toBe('online');
            const callsAfterFirstPoll = fetchMock.mock.calls.length;

            // No interval advance — refetch alone should fire another poll.
            await act(async () => {
                result.current.refetch();
                await vi.advanceTimersByTimeAsync(0);
            });
            expect(fetchMock.mock.calls.length).toBeGreaterThan(callsAfterFirstPoll);
        } finally {
            unmount();
            vi.useRealTimers();
        }
    });

    it('refetch() is a no-op when there are no servers', () => {
        const { result, unmount } = renderHook(() => useRemoteServerHealth(EMPTY_SERVERS));
        try {
            expect(() => result.current.refetch()).not.toThrow();
            expect(fetchMock).not.toHaveBeenCalled();
        } finally {
            unmount();
        }
    });

    it('re-polls after the 30s interval', async () => {
        vi.useFakeTimers();
        fetchMock.mockImplementation(async () => jsonResponse({
            serverId: 'a',
            kind: 'url',
            status: 'online',
            lastChecked: 1,
        }));

        const { result, unmount } = renderHook(() => useRemoteServerHealth(ONE_SERVER));
        try {
            await act(async () => {
                await vi.advanceTimersByTimeAsync(0);
            });
            expect(result.current.healthStates[0].status).toBe('online');
            const callsAfterFirstPoll = fetchMock.mock.calls.length;

            await act(async () => {
                await vi.advanceTimersByTimeAsync(30_000);
            });
            expect(fetchMock.mock.calls.length).toBeGreaterThan(callsAfterFirstPoll);
        } finally {
            unmount();
            vi.useRealTimers();
        }
    });
});

const _typeCheck: ServerHealthState | undefined = undefined;
void _typeCheck;
