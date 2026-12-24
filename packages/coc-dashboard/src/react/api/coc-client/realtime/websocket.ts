import type { ConnectionStatus, ConnectEventsOptions, NormalizedCocClientOptions, WebSocketConstructor, CocWebSocket } from '../types';
import { buildWebSocketUrl } from '../url';
import { isProcessEvent } from '@plusplusoneplusplus/coc-shared/coc';

const DEFAULT_PING_TIMEOUT_MS = 10_000;

export class ProcessWebSocketConnection {
  /** Send a targeted client protocol message over the current connection. */
  send(message: object): boolean {
    if (this.manuallyClosed || this.socket?.readyState !== this.webSocketImpl.OPEN) return false;
    this.socket.send(JSON.stringify(message));
    return true;
  }
  private socket: CocWebSocket | undefined;
  private reconnectDelayMs: number;
  private readonly reconnectBaseDelayMs: number;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private pingTimeoutTimer: ReturnType<typeof setTimeout> | undefined;
  private awaitingPing = false;
  private manuallyClosed = false;
  private lastStatus: ConnectionStatus | undefined;
  private readonly onOnline = () => this.checkConnection();
  private readonly onVisibilityChange = () => {
    if (document.visibilityState === 'visible') this.checkConnection();
  };

  constructor(
    private readonly clientOptions: NormalizedCocClientOptions,
    private readonly options: ConnectEventsOptions,
  ) {
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 1000;
    this.reconnectDelayMs = this.reconnectBaseDelayMs;
    this.connect();
    if (typeof window !== 'undefined') window.addEventListener('online', this.onOnline);
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.onVisibilityChange);
  }

  close(): void {
    if (this.manuallyClosed) return;
    this.manuallyClosed = true;
    this.clearTimers();
    if (typeof window !== 'undefined') window.removeEventListener('online', this.onOnline);
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onVisibilityChange);
    const socket = this.socket;
    if (!socket) {
      this.emitStatus('closed');
      return;
    }

    this.emitStatus('closing');
    if (socket.readyState === this.webSocketImpl.CLOSED) {
      this.socket = undefined;
      this.emitStatus('closed');
      return;
    }
    socket.close();
  }

  private connect(): void {
    const WebSocketImpl = this.webSocketImpl;
    this.clearTimers();
    this.emitStatus('connecting');
    const socket = new WebSocketImpl(buildWebSocketUrl(
      this.clientOptions.baseUrl,
      this.options.wsPath ?? this.clientOptions.wsPath,
      this.options.workspaceId ? { workspaceId: this.options.workspaceId } : undefined,
    ));
    this.socket = socket;

    socket.onopen = () => {
      if (this.socket !== socket || this.manuallyClosed) return;
      this.emitStatus('open');
      this.options.onOpen?.();
      this.pingTimer = setInterval(() => {
        this.sendPing(socket);
      }, this.options.pingIntervalMs ?? 30_000);
    };

    socket.onmessage = (event) => {
      if (this.socket !== socket || this.manuallyClosed) return;
      this.acknowledgePing();
      try {
        const parsed = JSON.parse(String(event.data));
        if (parsed?.type === 'pong') {
          return;
        } else if (isProcessEvent(parsed)) {
          this.options.onMessage(parsed);
        } else {
          this.options.onError?.(new Error('WebSocket message is not a CoC process event'));
        }
      } catch (error) {
        this.options.onError?.(error);
      }
    };

    socket.onerror = (event) => {
      if (this.socket !== socket || this.manuallyClosed) return;
      this.options.onError?.(event);
    };

    socket.onclose = () => {
      this.handleClose(socket);
    };
  }

  private sendPing(socket: CocWebSocket): void {
    if (this.socket !== socket || socket.readyState !== this.webSocketImpl.OPEN) return;
    if (this.pingTimeoutTimer) clearTimeout(this.pingTimeoutTimer);
    this.awaitingPing = true;
    this.pingTimeoutTimer = setTimeout(() => {
      if (this.socket !== socket || !this.awaitingPing) return;
      socket.close();
      this.handleClose(socket);
    }, this.options.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS);
    socket.send(JSON.stringify({ type: 'ping' }));
  }

  private acknowledgePing(): void {
    if (!this.awaitingPing) return;
    this.awaitingPing = false;
    if (this.pingTimeoutTimer) clearTimeout(this.pingTimeoutTimer);
    this.pingTimeoutTimer = undefined;
    this.reconnectDelayMs = this.reconnectBaseDelayMs;
  }

  private handleClose(socket: CocWebSocket): void {
    if (this.socket !== socket) return;
    this.socket = undefined;
    this.awaitingPing = false;
    this.clearTimers();
    this.emitStatus('closed');
    if (!this.manuallyClosed && this.options.reconnect !== false) {
      const delay = this.reconnectDelayMs;
      this.emitStatus('reconnecting');
      this.reconnectTimer = setTimeout(() => {
        if (this.manuallyClosed) return;
        this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, this.options.reconnectMaxDelayMs ?? 30_000);
        this.connect();
      }, delay);
    }
  }

  private checkConnection(): void {
    if (this.manuallyClosed) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
      this.connect();
      return;
    }
    if (this.socket?.readyState === this.webSocketImpl.OPEN) this.sendPing(this.socket);
  }

  private clearTimers(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.pingTimeoutTimer) clearTimeout(this.pingTimeoutTimer);
    this.reconnectTimer = undefined;
    this.pingTimer = undefined;
    this.pingTimeoutTimer = undefined;
  }

  private emitStatus(status: ConnectionStatus): void {
    if (this.lastStatus === status) return;
    this.lastStatus = status;
    this.options.onStatusChange?.(status);
  }

  private get webSocketImpl(): WebSocketConstructor {
    const WebSocketImpl = this.clientOptions.WebSocket as WebSocketConstructor | undefined;
    if (!WebSocketImpl) {
      throw new Error('No WebSocket implementation is available. Pass a WebSocket constructor in CocClient options when running outside a browser.');
    }
    return WebSocketImpl;
  }
}

export class EventsClient {
  constructor(private readonly options: NormalizedCocClientOptions) {}

  connect(options: ConnectEventsOptions): ProcessWebSocketConnection {
    return new ProcessWebSocketConnection(this.options, options);
  }
}
