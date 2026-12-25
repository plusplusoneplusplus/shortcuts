/** WebSocket hook for the dedicated /ws/terminal endpoint. */

import { useRef, useEffect, useState, useCallback } from 'react';
import { getWsPath } from '../../../utils/config';
import { cloneWsUrl } from '../../../api/wsUrl';
import { lookupCloneBaseUrl } from '../../../repos/cloneRegistry';
import { tr } from '../../../../i18n';

export type { WsStatus } from '../../../hooks/useWebSocket';
type WsStatus = 'connecting' | 'open' | 'closed';

// Client → Server (aligned with packages/coc/src/server/terminal/types.ts)
export type TerminalClientMessage =
    | { type: 'terminal-create'; workspaceId: string; cols?: number; rows?: number }
    | { type: 'terminal-attach'; sessionId: string }
    | { type: 'terminal-input'; sessionId: string; data: string }
    | { type: 'terminal-resize'; sessionId: string; cols: number; rows: number }
    | { type: 'terminal-close'; sessionId: string }
    | { type: 'ping' };

// Server → Client (aligned with packages/coc/src/server/terminal/types.ts)
export interface TerminalSessionInfo {
    id: string;
    workspaceId: string;
    cols: number;
    rows: number;
    createdAt: number;
    lastActivity: number;
    /** PID of the live PTY, or `null` for an exited session. */
    pid: number | null;
    /** Lifecycle state; exited sessions are read-only and restartable */
    status?: 'running' | 'exited';
    exitedAt?: number;
    exitCode?: number;
    cwd?: string;
    title?: string;
}

export type TerminalServerMessage =
    | { type: 'terminal-created'; session: TerminalSessionInfo }
    | { type: 'terminal-output'; sessionId: string; data: string }
    | { type: 'terminal-exit'; sessionId: string; exitCode: number; signal?: number }
    | { type: 'terminal-error'; sessionId: string | null; message: string }
    | { type: 'terminal-replay'; sessionId: string; data: string; truncated: boolean }
    /**
     * Synthesized client-side (never sent by the server): a one-line status note for the user, e.g. the AC-07
     * fallback when a reattach finds the session gone and a fresh shell is spawned instead.
     */
    | { type: 'terminal-notice'; sessionId: string | null; message: string }
    | { type: 'pong' };

export interface UseTerminalWebSocketOptions {
    routingRef?: string | null;
    onMessage: (msg: TerminalServerMessage) => void;
    onConnect?: () => void;
    onDisconnect?: () => void;
}

export interface UseTerminalWebSocketReturn {
    status: WsStatus;
    hasConnected: boolean;
    initialConnectionFailed: boolean;
    connect: (workspaceId: string, cols: number, rows: number, options?: TerminalConnectOptions) => void;
    /** Detach only: closes the socket and leaves the server-side PTY running. */
    disconnect: () => void;
    /** Explicit user action: ends the server-side PTY, then closes the socket. */
    killSession: () => void;
    sendInput: (data: string) => void;
    sendResize: (cols: number, rows: number) => void;
}

export type TerminalConnectOptions =
    | { mode?: 'create' }
    | { mode: 'attach'; sessionId: string };

interface ConnectParams {
    workspaceId: string;
    cols: number;
    rows: number;
    mode: 'create' | 'attach';
    sessionId?: string;
}

export function useTerminalWebSocket({
    routingRef,
    onMessage,
    onConnect,
    onDisconnect,
}: UseTerminalWebSocketOptions): UseTerminalWebSocketReturn {
    const [status, setStatus] = useState<WsStatus>('closed');
    const [hasConnected, setHasConnected] = useState(false);
    const [initialConnectionFailed, setInitialConnectionFailed] = useState(false);
    const hasConnectedRef = useRef(false);
    const wsRef = useRef<WebSocket | null>(null);
    const sessionIdRef = useRef<string | null>(null);
    const reconnectDelayRef = useRef(1000);
    const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const pingIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
    const manualCloseRef = useRef(false);
    /**
     * True once a create-mode tab has adopted the session id the server handed back. Only an adopted attach may fall
     * back to creating a new shell — an attach the caller asked for explicitly keeps failing loudly.
     */
    const adoptedRef = useRef(false);
    const onMessageRef = useRef(onMessage);
    const onConnectRef = useRef(onConnect);
    const onDisconnectRef = useRef(onDisconnect);

    // Store connect params for reconnect
    const connectParamsRef = useRef<ConnectParams | null>(null);

    useEffect(() => { onMessageRef.current = onMessage; }, [onMessage]);
    useEffect(() => { onConnectRef.current = onConnect; }, [onConnect]);
    useEffect(() => { onDisconnectRef.current = onDisconnect; }, [onDisconnect]);

    const cleanup = useCallback(() => {
        if (pingIntervalRef.current) {
            clearInterval(pingIntervalRef.current);
            pingIntervalRef.current = null;
        }
        if (reconnectTimerRef.current) {
            clearTimeout(reconnectTimerRef.current);
            reconnectTimerRef.current = null;
        }
    }, []);

    const doConnect = useCallback(() => {
        const params = connectParamsRef.current;
        if (!params) return;

        cleanup();
        // Keep the id a create-mode tab already adopted: a reconnect reattaches to that PTY instead of spawning a
        // second shell.
        if (params.mode === 'attach') {
            sessionIdRef.current = params.sessionId ?? null;
        }
        if (wsRef.current && wsRef.current.readyState <= WebSocket.OPEN) {
            wsRef.current.close();
        }

        const basePath = getWsPath();
        // Route the terminal PTY socket to the workspace's clone: a remote clone targets its server's baseUrl; a
        // local clone resolves to undefined → the legacy page-origin URL, so local behavior is unchanged.
        const cloneBaseUrl = routingRef === null ? undefined : lookupCloneBaseUrl(routingRef ?? params.workspaceId);
        const wsUrl = cloneWsUrl(
            `${basePath}/terminal?workspaceId=${encodeURIComponent(params.workspaceId)}&cols=${params.cols}&rows=${params.rows}`,
            cloneBaseUrl,
        );
        setStatus('connecting');

        const ws = new WebSocket(wsUrl);
        wsRef.current = ws;

        ws.onopen = () => {
            reconnectDelayRef.current = 1000;
            setStatus('open');
            hasConnectedRef.current = true;
            setHasConnected(true);
            setInitialConnectionFailed(false);
            if (params.mode === 'attach') {
                if (!params.sessionId) {
                    throw new Error(tr('terminal.cannotAttachTerminalWebSocketWithoutA'));
                }
                ws.send(JSON.stringify({
                    type: 'terminal-attach',
                    sessionId: params.sessionId,
                }));
            } else {
                // Spawn a PTY session on the server
                ws.send(JSON.stringify({
                    type: 'terminal-create',
                    workspaceId: params.workspaceId,
                    cols: params.cols,
                    rows: params.rows,
                }));
            }
            pingIntervalRef.current = setInterval(() => {
                if (ws.readyState === WebSocket.OPEN) {
                    ws.send(JSON.stringify({ type: 'ping' }));
                }
            }, 30000);
            onConnectRef.current?.();
        };

        ws.onmessage = (event) => {
            try {
                const msg = JSON.parse(event.data);
                if (msg.type === 'terminal-created' && msg.session?.id) {
                    sessionIdRef.current = msg.session.id;
                    // Adopt the session the server just spawned, so a dropped socket reattaches to it rather than
                    // creating a second PTY behind the same tab.
                    if (params.mode === 'create') {
                        params.mode = 'attach';
                        params.sessionId = msg.session.id;
                        adoptedRef.current = true;
                    }
                }
                if (
                    msg.type === 'terminal-error'
                    && adoptedRef.current
                    && params.mode === 'attach'
                    && msg.sessionId === params.sessionId
                ) {
                    // The adopted PTY is genuinely gone (server restart, kill from elsewhere). Fall back to a fresh
                    // shell on the same socket and tell the user why, instead of leaving the tab showing a bare
                    // error.
                    adoptedRef.current = false;
                    params.mode = 'create';
                    params.sessionId = undefined;
                    sessionIdRef.current = null;
                    onMessageRef.current({
                        type: 'terminal-notice',
                        sessionId: null,
                        message: tr('terminal.previousTerminalSessionIsGoneStarted'),
                    });
                    if (ws.readyState === WebSocket.OPEN) {
                        ws.send(JSON.stringify({
                            type: 'terminal-create',
                            workspaceId: params.workspaceId,
                            cols: params.cols,
                            rows: params.rows,
                        }));
                    }
                    return;
                }
                onMessageRef.current(msg);
            } catch { /* ignore parse errors */ }
        };

        ws.onclose = () => {
            if (pingIntervalRef.current) {
                clearInterval(pingIntervalRef.current);
                pingIntervalRef.current = null;
            }
            setStatus('closed');
            if (!hasConnectedRef.current) setInitialConnectionFailed(true);
            onDisconnectRef.current?.();
            if (!manualCloseRef.current) {
                reconnectTimerRef.current = setTimeout(() => {
                    reconnectDelayRef.current = Math.min(reconnectDelayRef.current * 2, 30000);
                    doConnect();
                }, reconnectDelayRef.current);
            }
        };

        ws.onerror = () => { /* handled by onclose */ };
    }, [cleanup, routingRef]);

    const connect = useCallback((workspaceId: string, cols: number, rows: number, options?: TerminalConnectOptions) => {
        manualCloseRef.current = false;
        adoptedRef.current = false;
        connectParamsRef.current = options?.mode === 'attach'
            ? { workspaceId, cols, rows, mode: 'attach', sessionId: options.sessionId }
            : { workspaceId, cols, rows, mode: 'create' };
        doConnect();
    }, [doConnect]);

    /**
     * Detach from the terminal without ending it. Unmounting the panel, navigating away, or losing the tab closes the
     * socket only — the PTY keeps running on the server and can be reattached later.
     */
    const disconnect = useCallback(() => {
        manualCloseRef.current = true;
        cleanup();
        if (wsRef.current) {
            wsRef.current.close();
            wsRef.current = null;
        }
        sessionIdRef.current = null;
        adoptedRef.current = false;
        setStatus('closed');
    }, [cleanup]);

    /**
     * End the server-side session. This is the only client path that kills a PTY, and it must be driven by an
     * explicit user action (the tab's close control), never by a lifecycle or network event.
     */
    const killSession = useCallback(() => {
        if (wsRef.current?.readyState === WebSocket.OPEN && sessionIdRef.current) {
            wsRef.current.send(JSON.stringify({ type: 'terminal-close', sessionId: sessionIdRef.current }));
        }
        disconnect();
    }, [disconnect]);

    const sendInput = useCallback((data: string) => {
        if (wsRef.current?.readyState === WebSocket.OPEN && sessionIdRef.current) {
            wsRef.current.send(JSON.stringify({ type: 'terminal-input', sessionId: sessionIdRef.current, data }));
        }
    }, []);

    const sendResize = useCallback((cols: number, rows: number) => {
        if (wsRef.current?.readyState === WebSocket.OPEN && sessionIdRef.current) {
            wsRef.current.send(JSON.stringify({ type: 'terminal-resize', sessionId: sessionIdRef.current, cols, rows }));
        }
    }, []);

    useEffect(() => {
        return () => {
            manualCloseRef.current = true;
            cleanup();
            if (wsRef.current) {
                wsRef.current.close();
                wsRef.current = null;
            }
        };
    }, [cleanup]);

    return { status, hasConnected, initialConnectionFailed, connect, disconnect, killSession, sendInput, sendResize };
}
