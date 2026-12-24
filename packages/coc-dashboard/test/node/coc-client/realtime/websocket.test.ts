import { afterEach, describe, expect, it, vi } from 'vitest';
import { CocClient, type ProcessEvent } from '../../../../src/react/api/coc-client';

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  sent: string[] = [];

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({} as CloseEvent);
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.({} as Event);
  }

  message(data: unknown): void {
    this.onmessage?.({ data: typeof data === 'string' ? data : JSON.stringify(data) } as MessageEvent);
  }
}

describe('EventsClient WebSocket', () => {
  afterEach(() => {
    FakeWebSocket.instances = [];
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('builds WebSocket URL and dispatches JSON events', () => {
    const onMessage = vi.fn();
    const statuses: string[] = [];
    const client = new CocClient({
      baseUrl: 'https://example.test',
      fetch: (() => Promise.resolve(new Response('{}'))) as typeof fetch,
      WebSocket: FakeWebSocket,
    });

    const conn = client.events.connect({
      workspaceId: 'repo/a',
      onMessage,
      onStatusChange: status => statuses.push(status),
    });
    const socket = FakeWebSocket.instances[0];
    socket.open();
    socket.message({ type: 'process-updated', workspaceId: 'repo/a' });

    expect(socket.url).toBe('wss://example.test/ws?workspaceId=repo%2Fa');
    expect(statuses).toEqual(['connecting', 'open']);
    expect(onMessage).toHaveBeenCalledWith({ type: 'process-updated', workspaceId: 'repo/a' });

    conn.close();
  });

  it('sends browser protocol replies only on the current open socket and preserves command envelopes', () => {
    const onMessage = vi.fn();
    const client = new CocClient({ baseUrl: 'http://localhost:4000', WebSocket: FakeWebSocket });
    const conn = client.events.connect({ onMessage });
    const message = { type: 'browser-capability', workspaceId: 'w', focused: true };
    expect(conn.send(message)).toBe(false);
    const socket = FakeWebSocket.instances[0];
    socket.open();
    expect(conn.send(message)).toBe(true);
    expect(socket.sent).toEqual([JSON.stringify(message)]);
    const command = { type: 'browser-command', request: { id: 'r', workspaceId: 'w', processId: 'p', command: { action: 'tabs' } } };
    socket.message(command);
    expect(onMessage).toHaveBeenCalledWith(command);
    conn.close();
    expect(conn.send(message)).toBe(false);
  });

  it('manual close prevents reconnect', () => {
    vi.useFakeTimers();
    const client = new CocClient({
      baseUrl: 'http://localhost:4000',
      fetch: (() => Promise.resolve(new Response('{}'))) as typeof fetch,
      WebSocket: FakeWebSocket,
    });

    const conn = client.events.connect({ onMessage: vi.fn() });
    conn.close();
    vi.advanceTimersByTime(10_000);

    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it('retains safe bot control on remote process and queue events, including release', () => {
    const received: ProcessEvent[] = [];
    const client = new CocClient({ baseUrl: 'https://clone.example.test', WebSocket: FakeWebSocket });
    const conn = client.events.connect({ workspaceId: 'ws-remote', onMessage: event => received.push(event) });
    const socket = FakeWebSocket.instances[0];
    socket.open();
    const botControl = { state: 'active', source: 'teams', controllerLabel: 'Teams bridge' } as const;
    socket.message({ type: 'process-added', process: { id: 'topic', botControl } });
    socket.message({ type: 'queue-updated', queue: {
      queued: [{ id: 'origin', botControl }], running: [],
      stats: { queued: 1, running: 0, total: 1, isPaused: false, isDraining: false },
    } });
    socket.message({ type: 'process-updated', process: { id: 'topic' } });
    expect(socket.url).toBe('wss://clone.example.test/ws?workspaceId=ws-remote');
    expect(received[0].process?.botControl).toEqual(botControl);
    expect(received[1].queue?.queued[0].botControl).toEqual(botControl);
    expect(received[2].process).not.toHaveProperty('botControl');
    conn.close();
  });

  it('reconnects with increasing delay and pings only while open', () => {
    vi.useFakeTimers();
    const client = new CocClient({
      baseUrl: 'http://localhost:4000',
      fetch: (() => Promise.resolve(new Response('{}'))) as typeof fetch,
      WebSocket: FakeWebSocket,
    });

    client.events.connect({ onMessage: vi.fn(), reconnectBaseDelayMs: 100, pingIntervalMs: 50 });
    const first = FakeWebSocket.instances[0];
    first.open();
    vi.advanceTimersByTime(50);
    expect(first.sent).toEqual([JSON.stringify({ type: 'ping' })]);

    first.onclose?.({} as CloseEvent);
    vi.advanceTimersByTime(99);
    expect(FakeWebSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it('reconnects when a ping gets no response, but accepts any incoming message as activity', () => {
    vi.useFakeTimers();
    const onMessage = vi.fn();
    const onError = vi.fn();
    const client = new CocClient({ baseUrl: 'http://localhost:4000', WebSocket: FakeWebSocket });
    client.events.connect({
      onMessage,
      onError,
      pingIntervalMs: 50,
      pingTimeoutMs: 20,
      reconnectBaseDelayMs: 100,
    });
    const socket = FakeWebSocket.instances[0];
    socket.open();

    vi.advanceTimersByTime(50);
    expect(socket.sent).toEqual([JSON.stringify({ type: 'ping' })]);
    socket.message({ type: 'process-updated', process: { id: 'p1' } });
    vi.advanceTimersByTime(20);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();

    vi.advanceTimersByTime(30);
    vi.advanceTimersByTime(20);
    expect(socket.readyState).toBe(FakeWebSocket.CLOSED);
    expect(FakeWebSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(100);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it('accepts pong replies without reporting them as process events', () => {
    vi.useFakeTimers();
    const onMessage = vi.fn();
    const onError = vi.fn();
    const client = new CocClient({ baseUrl: 'http://localhost:4000', WebSocket: FakeWebSocket });
    client.events.connect({ onMessage, onError, pingIntervalMs: 50, pingTimeoutMs: 20 });
    const socket = FakeWebSocket.instances[0];
    socket.open();
    vi.advanceTimersByTime(50);
    socket.message({ type: 'pong' });
    vi.advanceTimersByTime(20);

    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(onMessage).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('resets reconnect delay after the first answered ping', () => {
    vi.useFakeTimers();
    const client = new CocClient({ baseUrl: 'http://localhost:4000', WebSocket: FakeWebSocket });
    client.events.connect({
      onMessage: vi.fn(),
      reconnectBaseDelayMs: 100,
      reconnectMaxDelayMs: 400,
      pingIntervalMs: 20,
      pingTimeoutMs: 10,
    });
    FakeWebSocket.instances[0].open();
    FakeWebSocket.instances[0].close();
    vi.advanceTimersByTime(100);
    FakeWebSocket.instances[1].open();
    FakeWebSocket.instances[1].close();
    vi.advanceTimersByTime(200);
    FakeWebSocket.instances[2].open();
    vi.advanceTimersByTime(20);
    FakeWebSocket.instances[2].message({ type: 'pong' });
    FakeWebSocket.instances[2].close();
    vi.advanceTimersByTime(99);
    expect(FakeWebSocket.instances).toHaveLength(3);
    vi.advanceTimersByTime(1);
    expect(FakeWebSocket.instances).toHaveLength(4);
  });

  it('checks the connection on online and visible, and reconnects immediately while waiting', () => {
    vi.useFakeTimers();
    const onlineTarget = new EventTarget();
    const documentTarget = new EventTarget();
    Object.defineProperty(documentTarget, 'visibilityState', { configurable: true, value: 'hidden' });
    vi.stubGlobal('window', onlineTarget);
    vi.stubGlobal('document', documentTarget);

    const client = new CocClient({ baseUrl: 'http://localhost:4000', WebSocket: FakeWebSocket });
    const connection = client.events.connect({
      onMessage: vi.fn(),
      reconnectBaseDelayMs: 100,
      pingTimeoutMs: 20,
    });
    const first = FakeWebSocket.instances[0];
    first.open();
    onlineTarget.dispatchEvent(new Event('online'));
    expect(first.sent).toEqual([JSON.stringify({ type: 'ping' })]);

    Object.defineProperty(documentTarget, 'visibilityState', { configurable: true, value: 'visible' });
    documentTarget.dispatchEvent(new Event('visibilitychange'));
    expect(first.sent).toHaveLength(2);

    first.close();
    onlineTarget.dispatchEvent(new Event('online'));
    expect(FakeWebSocket.instances).toHaveLength(2);
    connection.close();
  });

  it('surfaces invalid JSON without crashing', () => {
    const onError = vi.fn();
    const client = new CocClient({
      fetch: (() => Promise.resolve(new Response('{}'))) as typeof fetch,
      WebSocket: FakeWebSocket,
    });

    client.events.connect({ onMessage: vi.fn(), onError });
    FakeWebSocket.instances[0].message('{bad json');

    expect(onError).toHaveBeenCalled();
  });
});
