import type { RealtimeRuntime } from '../core/client';

/**
 * Browser runtime (Expo web, for quick checks). Browsers cannot attach
 * headers to WebSocket or EventSource, so a tunnel token only reaches REST
 * calls here; use the native app for private Dev Tunnels.
 */
export const realtimeRuntime: RealtimeRuntime = {
  webSocketStates: WebSocket,
  createWebSocket: url => new WebSocket(url),
  createEventSource: url => new EventSource(url),
};
