import { describe, expect, it, vi } from 'vitest';
import type { CocEventSource, CocWebSocket } from '@plusplusoneplusplus/coc-client';
import { createCocClient, type RealtimeRuntime } from '../src/core/client';

const STATES = { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 };

function fakeRuntime() {
  const sockets: Array<{ url: string; headers: Record<string, string>; socket: CocWebSocket }> = [];
  const sources: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetch = vi.fn(async () => new Response(JSON.stringify({ workspaces: [] }), {
    status: 200, headers: { 'content-type': 'application/json' },
  }));
  const runtime: RealtimeRuntime = {
    webSocketStates: STATES,
    fetch: fetch as unknown as typeof globalThis.fetch,
    createWebSocket(url, headers) {
      const socket: CocWebSocket = {
        readyState: STATES.CONNECTING, onopen: null, onmessage: null, onclose: null, onerror: null,
        send: vi.fn(), close: vi.fn(),
      };
      sockets.push({ url, headers, socket });
      return socket;
    },
    createEventSource(url, headers) {
      sources.push({ url, headers });
      const source: CocEventSource = { onmessage: null, onerror: null, close: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() };
      return source;
    },
  };
  return { runtime, sockets, sources, fetch };
}

describe('createCocClient', () => {
  it('sends the tunnel token on REST calls', async () => {
    const { runtime, fetch } = fakeRuntime();
    const client = createCocClient({ baseUrl: 'https://pc.devtunnels.ms', tunnelToken: 'tok' }, runtime);
    await client.workspaces.list();
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://pc.devtunnels.ms/api/workspaces');
    expect(new Headers(init.headers).get('X-Tunnel-Authorization')).toBe('tunnel tok');
  });

  it('opens the event WebSocket with the token header and the workspace filter', () => {
    const { runtime, sockets } = fakeRuntime();
    const client = createCocClient({ baseUrl: 'https://pc.devtunnels.ms', tunnelToken: 'tok' }, runtime);
    const connection = client.events.connect({ workspaceId: 'ws1', onMessage: () => {} });
    expect(sockets).toHaveLength(1);
    expect(sockets[0].url).toMatch(/^wss:\/\/pc\.devtunnels\.ms\/ws\?workspaceId=ws1$/);
    expect(sockets[0].headers).toEqual({ 'X-Tunnel-Authorization': 'tunnel tok' });
    connection.close();
    expect(sockets[0].socket.close).toHaveBeenCalled();
  });

  it('opens the chat SSE stream with the token header', () => {
    const { runtime, sources } = fakeRuntime();
    const client = createCocClient({ baseUrl: 'http://localhost:4000', tunnelToken: 'tok' }, runtime);
    const stream = client.processes.stream('p 1', { workspaceId: 'ws1', onEvent: () => {} });
    expect(sources).toEqual([{ url: 'http://localhost:4000/api/processes/p%201/stream?workspace=ws1', headers: { 'X-Tunnel-Authorization': 'tunnel tok' } }]);
    stream.close();
  });

  it('adds no header when there is no token', async () => {
    const { runtime, fetch, sockets } = fakeRuntime();
    const client = createCocClient({ baseUrl: 'http://localhost:4000' }, runtime);
    await client.workspaces.list();
    client.events.connect({ onMessage: () => {} }).close();
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(new Headers(init.headers).has('X-Tunnel-Authorization')).toBe(false);
    expect(sockets[0].headers).toEqual({});
  });
});
