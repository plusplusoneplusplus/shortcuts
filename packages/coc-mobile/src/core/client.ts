import {
  CocClient,
  type CocEventSource,
  type CocWebSocket,
  type EventSourceConstructor,
  type WebSocketConstructor,
} from '@plusplusoneplusplus/coc-client';
import { tunnelHeaders, type ServerConnection } from './connection';

/**
 * Runtime pieces the platform supplies. On native, both accept request
 * headers; in a browser `headers` cannot be set on a WebSocket or
 * EventSource, so web builds only reach servers that need no tunnel token.
 */
export interface RealtimeRuntime {
  createWebSocket(url: string, headers: Record<string, string>): CocWebSocket;
  createEventSource(url: string, headers: Record<string, string>): CocEventSource;
  /** readyState constants of the platform WebSocket. */
  webSocketStates: Pick<WebSocketConstructor, 'CONNECTING' | 'OPEN' | 'CLOSING' | 'CLOSED'>;
  fetch?: typeof fetch;
}

/**
 * Build a coc-client for one server. The tunnel token rides on every REST
 * call, WebSocket and SSE stream, so the dashboard's own API layer works
 * through a private Dev Tunnel unchanged.
 */
export function createCocClient(connection: ServerConnection, runtime: RealtimeRuntime): CocClient {
  const headers = tunnelHeaders(connection);
  const { CONNECTING, OPEN, CLOSING, CLOSED } = runtime.webSocketStates;

  const WebSocketImpl = Object.assign(
    function HeaderWebSocket(url: string) { return runtime.createWebSocket(url, headers); },
    { CONNECTING, OPEN, CLOSING, CLOSED },
  ) as unknown as WebSocketConstructor;

  const EventSourceImpl = function HeaderEventSource(url: string) {
    return runtime.createEventSource(url, headers);
  } as unknown as EventSourceConstructor;

  return new CocClient({
    baseUrl: connection.baseUrl,
    defaultHeaders: headers,
    WebSocket: WebSocketImpl,
    EventSource: EventSourceImpl,
    ...(runtime.fetch ? { fetch: runtime.fetch } : {}),
  });
}
