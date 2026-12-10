import RNEventSource from 'react-native-sse';
import type { CocEventSource, CocWebSocket } from '@plusplusoneplusplus/coc-client';
import type { RealtimeRuntime } from '../core/client';

/**
 * Native runtime: React Native's WebSocket takes request headers as a third
 * argument, and react-native-sse (XHR based) takes them in its options.
 */
export const realtimeRuntime: RealtimeRuntime = {
  webSocketStates: WebSocket,
  createWebSocket(url, headers) {
    const NativeWebSocket = WebSocket as unknown as new (
      url: string, protocols: string[] | undefined, options: { headers: Record<string, string> },
    ) => CocWebSocket;
    return new NativeWebSocket(url, undefined, { headers });
  },
  createEventSource(url, headers) {
    return adaptEventSource(new RNEventSource<string>(url, { headers }));
  },
};

type RNSource = RNEventSource<string>;

/** react-native-sse only has addEventListener; coc-client also sets onmessage/onerror. */
function adaptEventSource(source: RNSource): CocEventSource {
  const adapter: CocEventSource = {
    onmessage: null,
    onerror: null,
    close: () => source.close(),
    addEventListener: (type, listener) => source.addEventListener(type, listener as never),
    removeEventListener: (type, listener) => source.removeEventListener(type, listener as never),
  };
  source.addEventListener('message', event => adapter.onmessage?.(event as unknown as MessageEvent));
  source.addEventListener('error', event => adapter.onerror?.(event as unknown as Event));
  return adapter;
}
