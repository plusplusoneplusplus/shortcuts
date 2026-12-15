/**
 * The phone gate: requests that reach CoC through a phone-facing door are
 * checked by auth-sdk's phone gate before any handler sees them.
 *
 * - Tailnet door: every request on the main server (and the tailnet listener,
 *   which hands its requests to the main server) whose peer is a Tailscale
 *   address. This covers a wildcard bind, where tailnet peers reach the main
 *   port directly. Paired Tailscale phones need `X-Coc-Device`; CreateDevice
 *   is open; device-admin RPCs are refused.
 * - Pairing door: a loopback port that SSH one-time keys may forward to while
 *   a window is open. It serves CreateDevice and nothing else, so a leaked SSH
 *   QR can register one phone at most and reach nothing else.
 *
 * A server whose SDK addon has no gate refuses every phone-door request.
 */
import * as http from 'http';
import type { AddressInfo } from 'net';
import type { Duplex } from 'stream';
import { createPhoneGate, isTailnetAddress, type PhoneDoor, type PhoneGateVerdict } from '@plusplusoneplusplus/coc-native';

export const DEVICE_HEADER = 'x-coc-device';

export type PhoneGateCheck = (door: PhoneDoor, req: http.IncomingMessage) => PhoneGateVerdict;

/** auth-sdk's gate for `dataDir`, loaded on first use; without it every phone request is forbidden. */
export function createPhoneGateCheck(dataDir: string): PhoneGateCheck {
    let gate: ReturnType<typeof createPhoneGate> | undefined;
    return (door, req) => {
        try {
            gate ??= createPhoneGate(dataDir);
            return gate(door, req.url ?? '/', req.headers[DEVICE_HEADER] as string | undefined);
        } catch {
            return 'forbidden';
        }
    };
}

/** True when the request's peer is on the tailnet. Unknown peers are not. */
export function fromTailnet(req: http.IncomingMessage, isTailnet: (address: string) => boolean = safeIsTailnet): boolean {
    const address = req.socket?.remoteAddress;
    return !!address && isTailnet(address);
}

function safeIsTailnet(address: string): boolean {
    try {
        return isTailnetAddress(address);
    } catch {
        // No addon: fall back to the IPv4 range so the gate still applies.
        const v4 = address.replace(/^::ffff:/i, '');
        const [a, b] = v4.split('.').map(Number);
        return a === 100 && b >= 64 && b <= 127 || /^fd7a:115c:a1e0:/i.test(address);
    }
}

export function refuse(res: http.ServerResponse, verdict: PhoneGateVerdict): void {
    const status = verdict === 'unauthenticated' ? 401 : 403;
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(verdict === 'unauthenticated'
        ? { code: 'unauthenticated', message: 'pair this phone with CoC first' }
        : { code: 'permission_denied', message: 'phones cannot call this' }));
}

export function refuseUpgrade(socket: Duplex, verdict: PhoneGateVerdict): void {
    socket.end(verdict === 'unauthenticated'
        ? 'HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'
        : 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
}

/**
 * Gate tailnet peers on `server`, ahead of every `request`/`upgrade` listener,
 * including ones added later (WebSockets, terminals).
 */
export function installTailnetGate(server: http.Server, check: PhoneGateCheck, isTailnet?: (address: string) => boolean): void {
    const emit = server.emit.bind(server) as (event: string | symbol, ...args: unknown[]) => boolean;
    server.emit = ((event: string | symbol, ...args: unknown[]) => {
        if (event === 'request' || event === 'upgrade') {
            const req = args[0] as http.IncomingMessage;
            if (fromTailnet(req, isTailnet)) {
                const verdict = check('tailnet', req);
                if (verdict !== 'allow') {
                    if (event === 'request') {refuse(args[1] as http.ServerResponse, verdict);} else {refuseUpgrade(args[1] as Duplex, verdict);}
                    return true;
                }
            }
        }
        return emit(event, ...args);
    }) as typeof server.emit;
}

export interface PairingPort {
    /** Listen on a free loopback port (once) and return it. */
    ensure(): Promise<number>;
    /** Stop listening (no pairing window open any more). */
    close(): Promise<void>;
    listening(): boolean;
}

/** The loopback port SSH one-time keys forward to; passes only CreateDevice to `main`. */
export function createPairingPort(main: http.Server, check: PhoneGateCheck): PairingPort {
    let server: http.Server | undefined;
    let starting: Promise<number> | undefined;
    return {
        ensure() {
            if (server) {return Promise.resolve((server.address() as AddressInfo).port);}
            starting ??= new Promise<number>((resolve, reject) => {
                const next = http.createServer((req, res) => {
                    const verdict = check('pairing', req);
                    if (verdict === 'allow') {main.emit('request', req, res); return;}
                    refuse(res, verdict);
                });
                next.on('upgrade', (_req, socket: Duplex) => refuseUpgrade(socket, 'forbidden'));
                next.once('error', err => { starting = undefined; reject(err); });
                next.listen(0, '127.0.0.1', () => {
                    server = next;
                    starting = undefined;
                    resolve((next.address() as AddressInfo).port);
                });
            });
            return starting;
        },
        async close() {
            const old = server;
            server = undefined;
            if (old) {
                // Let an in-flight CreateDevice answer (closing is triggered by it), then cut the rest.
                const force = setTimeout(() => old.closeAllConnections(), 2_000);
                force.unref();
                await new Promise<void>(resolve => { old.close(() => resolve()); old.closeIdleConnections(); });
                clearTimeout(force);
            }
        },
        listening: () => !!server,
    };
}
