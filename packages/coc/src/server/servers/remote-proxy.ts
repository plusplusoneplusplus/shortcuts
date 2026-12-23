import * as http from 'http';
import * as https from 'https';
import type { Duplex } from 'stream';
import { parseRemoteProxyPath, REMOTE_PROXY_PREFIX } from '@plusplusoneplusplus/coc-native';
import { getServerLogger } from '../logging/server-logger';
import { DEVICE_HEADER, RELAYED_PHONE_HEADER } from '../phone-gate';

type RemoteSource = () => ReadonlyArray<{ effectiveUrl?: string }>;
const REQUEST_HEADERS = new Set([
    'content-type', 'accept', 'connect-protocol-version', 'connect-timeout-ms',
    'connect-accept-encoding', 'connect-content-encoding',
    'upgrade', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol',
]);
const OMIT_RESPONSE_HEADERS = new Set([
    'connection', 'keep-alive', 'transfer-encoding', 'set-cookie', 'access-control-allow-origin',
    'access-control-allow-credentials', 'proxy-authenticate', 'proxy-authorization',
]);

/** Runs inside the phone gate, before local HTTP and WebSocket handlers. */
export function installRemoteProxy(server: http.Server, remotes: RemoteSource): void {
    // Node emits upgrades only when a listener exists, even though dispatch is intercepted below.
    server.on('upgrade', () => {});
    const emit = server.emit.bind(server) as (event: string | symbol, ...args: unknown[]) => boolean;
    server.emit = ((event: string | symbol, ...args: unknown[]) => {
        if (event !== 'request' && event !== 'upgrade') {return emit(event, ...args);}
        const req = args[0] as http.IncomingMessage;
        if (!(req.url ?? '').startsWith(REMOTE_PROXY_PREFIX)) {return emit(event, ...args);}
        const res = event === 'request' ? args[1] as http.ServerResponse : undefined;
        const socket = event === 'upgrade' ? args[1] as Duplex : undefined;
        const fail = (status: number, message: string) => {
            if (res) {
                if (res.headersSent) { res.destroy(); return; }
                res.writeHead(status, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ error: message }));
            } else {socket!.end(`HTTP/1.1 ${status} Error\r\nConnection: close\r\n\r\n`);}
        };
        const route = parseRemoteProxyPath(req.url ?? '');
        if (!route) { fail(400, 'Invalid remote route'); return true; }
        // A web page can use only its own server's relay, not turn it into a CORS bypass.
        if (req.headers.origin) {
            const protocol = 'encrypted' in req.socket ? 'https:' : 'http:';
            if (req.headers.origin !== `${protocol}//${req.headers.host}`) {
                fail(403, 'Cross-origin remote relay is forbidden'); return true;
            }
        }
        if (!remotes().some(remote => remote.effectiveUrl?.replace(/\/+$/, '') === route.endpoint)) {
            fail(404, 'Remote endpoint is not registered or connected'); return true;
        }
        const target = new URL(`${route.endpoint}${route.path}`);
        const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => REQUEST_HEADERS.has(name)));
        // The phone's credential stays here; the remote still has to know a phone is asking.
        if (req.headers[DEVICE_HEADER] !== undefined || req.headers[RELAYED_PHONE_HEADER] !== undefined) {headers[RELAYED_PHONE_HEADER] = '1';}
        if (socket) {headers.connection = 'Upgrade';}
        const upstream = (target.protocol === 'https:' ? https : http).request(target, {
            method: req.method, headers, timeout: 120_000,
        });
        const close = () => upstream.destroy();
        const failed = (error: Error) => {
            if (req.aborted || res?.destroyed || socket?.destroyed) {return;}
            getServerLogger().warn({ code: (error as NodeJS.ErrnoException).code }, 'remote relay failed');
            fail(502, 'Remote server could not be reached');
        };
        upstream.on('error', failed);
        upstream.on('timeout', () => upstream.destroy(new Error('Remote relay timed out')));
        upstream.on('response', response => {
            if (!res) { response.resume(); fail(502, 'Remote WebSocket upgrade refused'); return; }
            const responseHeaders = Object.fromEntries(Object.entries(response.headers)
                .filter(([name]) => !OMIT_RESPONSE_HEADERS.has(name)));
            res.writeHead(response.statusCode ?? 502, responseHeaders);
            response.on('error', () => res.destroy());
            response.pipe(res);
        });
        upstream.on('upgrade', (response, remoteSocket, head) => {
            if (!socket) { remoteSocket.destroy(); fail(502, 'Unexpected remote upgrade'); return; }
            const responseHeaders = Object.entries(response.headers)
                .filter(([name]) => !OMIT_RESPONSE_HEADERS.has(name))
                .map(([name, value]) => `${name}: ${value}`).join('\r\n');
            socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\n${responseHeaders}\r\n\r\n`);
            if (head.length) {socket.write(head);}
            const clientHead = args[2] as Buffer;
            if (clientHead.length) {remoteSocket.write(clientHead);}
            socket.on('error', () => remoteSocket.destroy());
            remoteSocket.on('error', () => socket.destroy());
            socket.once('close', () => remoteSocket.destroy());
            remoteSocket.once('close', () => socket.destroy());
            remoteSocket.pipe(socket).pipe(remoteSocket);
        });
        if (res) {res.once('close', close);}
        else {socket!.once('close', close);}
        req.once('aborted', close);
        req.pipe(upstream);
        return true;
    }) as typeof server.emit;
}
