import * as http from 'http';
import type { Duplex } from 'stream';
import { isLoopbackOrigin } from '../shared/cors';
import { InvalidRequestAddress, parseRequestPath, respondToUpgradeError } from '../shared/request-boundary';

interface UpgradeHandler {
    handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void;
}

/**
 * Route incoming WebSocket upgrades after applying the WebSocket-only origin
 * policy. Every path passes this check before it is sent to its handler.
 */
export function attachWebSocketUpgradeHandler(
    server: http.Server,
    processWs: UpgradeHandler,
    terminalWs?: UpgradeHandler,
    languageServerWs?: UpgradeHandler,
    rpcWs?: UpgradeHandler,
    browserWs?: UpgradeHandler,
    allowedOrigins: () => readonly string[] = () => [],
): void {
    server.on('upgrade', (req, socket: Duplex, head: Buffer) => {
        try {
            parseRequestPath(req.url);
            if (!isWebSocketOriginAllowed(req.headers['origin'], req.headers.host, allowedOrigins())) {
                socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
                socket.destroy();
                return;
            }
            let url: URL;
            try {
                url = new URL(req.url!, `http://${req.headers.host}`);
            } catch (error) {
                if (error instanceof TypeError) {
                    throw new InvalidRequestAddress();
                }
                throw error;
            }
            if (url.pathname === '/ws') {
                processWs.handleUpgrade(req, socket, head);
            } else if (url.pathname === '/ws/terminal' && terminalWs) {
                terminalWs.handleUpgrade(req, socket, head);
            } else if (url.pathname === '/ws/language-server' && languageServerWs) {
                languageServerWs.handleUpgrade(req, socket, head);
            } else if (url.pathname === '/ws/rpc' && rpcWs) {
                rpcWs.handleUpgrade(req, socket, head);
            } else if (url.pathname === '/ws/browser' && browserWs) {
                browserWs.handleUpgrade(req, socket, head);
            } else {
                socket.destroy();
            }
        } catch (error) {
            respondToUpgradeError(req, socket, error);
        }
    });
}

/**
 * Decide whether a WebSocket upgrade may proceed. This policy is separate from
 * REST CORS and accepts listed origins only when the request Host matches.
 */
export function isWebSocketOriginAllowed(
    origin: string | string[] | undefined,
    host?: string,
    allowedOrigins: readonly string[] = [],
): boolean {
    if (origin === undefined) {
        return true;
    }
    if (Array.isArray(origin)) {
        return false;
    }
    if (isLoopbackOrigin(origin)) {
        return true;
    }
    let requested: URL;
    try {
        requested = new URL(origin);
    } catch {
        return false;
    }
    if (origin !== requested.origin || requested.username || requested.password
        || (requested.protocol !== 'http:' && requested.protocol !== 'https:')) {
        return false;
    }
    const listed = allowedOrigins.some(value => {
        try {
            const configured = new URL(value);
            return configured.origin === requested.origin
                && !configured.username && !configured.password
                && configured.pathname === '/' && !configured.search && !configured.hash;
        } catch {
            return false;
        }
    });
    if (!listed || !host || host.trim() !== host || /[\s\\/?#@]/.test(host)) {
        return false;
    }
    try {
        const requestHost = new URL(`${requested.protocol}//${host}`);
        const originPort = requested.port || (requested.protocol === 'https:' ? '443' : '80');
        const hostPort = requestHost.port || (requested.protocol === 'https:' ? '443' : '80');
        return !requestHost.username && !requestHost.password
            && requestHost.hostname === requested.hostname && hostPort === originPort;
    } catch {
        return false;
    }
}
