import * as http from 'http';
import * as url from 'url';
import type { Duplex } from 'stream';
import { getServerLogger } from '../logging/server-logger';

const guardedUpgradeSockets = new WeakSet<Duplex>();

export class InvalidRequestAddress extends Error {
    constructor() {
        super('Invalid request address');
    }
}

/** Parse before dispatch, while preserving the encoded path for route matching. */
export function parseRequestPath(address: string | undefined): { rawPathname: string; pathname: string } {
    try {
        const rawPathname = url.parse(address || '/').pathname || '/';
        const pathname = decodeURIComponent(rawPathname);
        if (pathname.includes('\0')) {throw new InvalidRequestAddress();}
        return { rawPathname, pathname };
    } catch (error) {
        if (error instanceof URIError || error instanceof TypeError || error instanceof InvalidRequestAddress) {
            throw new InvalidRequestAddress();
        }
        throw error;
    }
}

export function respondToRequestError(req: http.IncomingMessage, res: http.ServerResponse, error: unknown): void {
    const invalid = error instanceof InvalidRequestAddress || error instanceof URIError;
    getServerLogger().error({ method: req.method, url: req.url?.split('?')[0], err: error }, 'Request handler error');
    if (res.headersSent || res.destroyed) {
        if (!res.destroyed) {res.destroy();}
        return;
    }
    const body = JSON.stringify({ error: invalid ? 'Invalid request address' : 'Internal Server Error' });
    res.writeHead(invalid ? 400 : 500, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
}

export function protectRequest(
    handler: (req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>,
): (req: http.IncomingMessage, res: http.ServerResponse) => void {
    return (req, res) => {
        try {
            Promise.resolve(handler(req, res)).catch(error => respondToRequestError(req, res, error));
        } catch (error) {
            respondToRequestError(req, res, error);
        }
    };
}

export function respondToUpgradeError(req: http.IncomingMessage, socket: Duplex, error: unknown): void {
    const invalid = error instanceof InvalidRequestAddress || error instanceof URIError;
    getServerLogger().error({ method: req.method, url: req.url?.split('?')[0], err: error }, 'Upgrade handler error');
    if (!socket.destroyed) {
        socket.end(`HTTP/1.1 ${invalid ? '400 Bad Request' : '500 Internal Server Error'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    }
}

/** Wrap dispatch outside the phone gate and proxy, including upgrade requests. */
export function installRequestBoundary(server: http.Server): void {
    const emit = server.emit.bind(server) as (event: string | symbol, ...args: unknown[]) => boolean;
    server.emit = ((event: string | symbol, ...args: unknown[]) => {
        if (event !== 'request' && event !== 'upgrade') {return emit(event, ...args);}
        const req = args[0] as http.IncomingMessage;
        if (event === 'upgrade') {
            const socket = args[1] as Duplex;
            if (!guardedUpgradeSockets.has(socket)) {
                guardedUpgradeSockets.add(socket);
                // Node removes its socket error listener before handing off an upgrade.
                socket.on('error', err => {
                    getServerLogger().warn({ method: req.method, url: req.url?.split('?')[0], err }, 'Upgrade socket error');
                    socket.destroy();
                });
            }
        }
        try {
            parseRequestPath(req.url);
            return emit(event, ...args);
        } catch (error) {
            if (event === 'request') {
                respondToRequestError(req, args[1] as http.ServerResponse, error);
            } else {
                respondToUpgradeError(req, args[1] as Duplex, error);
            }
            return true;
        }
    }) as typeof server.emit;
}
