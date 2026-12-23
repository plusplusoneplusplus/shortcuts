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
 * - Tunnel door: a loopback port that Dev Tunnel phones reach through a tunnel
 *   port of its own, with a token the relay accepts only there. Paired Dev
 *   Tunnel phones need `X-Coc-Device`; CreateDevice and RenewTunnelAccess are
 *   open; device-admin RPCs are refused.
 *
 * A server whose SDK addon has no gate refuses every phone-door request.
 */
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import type { AddressInfo } from 'net';
import type { Duplex } from 'stream';
import { createPhoneGate, hasPairedDevices, isTailnetAddress, type PhoneDoor, type PhoneGateVerdict } from '@plusplusoneplusplus/coc-native';
import { parseRemoteProxyPath, REMOTE_PROXY_PREFIX } from '@plusplusoneplusplus/coc-native';
import { clientAddress } from './front';
import { installRequestBoundary } from './shared/request-boundary';

export const DEVICE_HEADER = 'x-coc-device';
/**
 * Marks a request that another CoC server relays for a phone (see
 * servers/remote-proxy.ts), whose own credential stays behind. It only takes
 * rights away, so nothing is gained by sending it.
 */
export const RELAYED_PHONE_HEADER = 'x-coc-phone';

/**
 * True when a phone made this call. The gate reads only a request's path, so a
 * method phones may never call checks this too, however the call reached it.
 */
export function fromPhone(headers: Headers): boolean {
    return headers.has(DEVICE_HEADER) || headers.has(RELAYED_PHONE_HEADER);
}

export type PhoneGateCheck = (door: PhoneDoor, req: http.IncomingMessage) => PhoneGateVerdict;

/** auth-sdk's gate for `dataDir`, loaded on first use; without it every phone request is forbidden. */
export function createPhoneGateCheck(dataDir: string): PhoneGateCheck {
    let gate: ReturnType<typeof createPhoneGate> | undefined;
    return (door, req) => {
        try {
            gate ??= createPhoneGate(dataDir);
            const url = req.url ?? '/';
            const credential = req.headers[DEVICE_HEADER] as string | undefined;
            const verdict = gate(door, url, credential);
            if (verdict !== 'allow' || !url.startsWith(REMOTE_PROXY_PREFIX)) return verdict;
            const route = parseRemoteProxyPath(url);
            if (!route || /\/(?:CreateDevice|RenewTunnelAccess)(?:\?|$)/i.test(route.path)) return 'forbidden';
            return gate(door, route.path, credential);
        } catch {
            return 'forbidden';
        }
    };
}

/** True when the request's client (see front.ts) is on the tailnet. Unknown peers are not. */
export function fromTailnet(req: http.IncomingMessage, isTailnet: (address: string) => boolean = safeIsTailnet): boolean {
    const address = clientAddress(req);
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
                installRequestBoundary(next);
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

/**
 * Listen on `port` of `address`; false when another program has it or the
 * system keeps it for itself (Windows reserves blocks of ports, for Hyper-V
 * for example, and answers EACCES for them).
 */
export function tryListen(server: http.Server, port: number, address: string): Promise<boolean> {
    return new Promise((resolve, reject) => {
        const onError = (err: NodeJS.ErrnoException) => {
            server.off('listening', onListening);
            if (err.code === 'EADDRINUSE' || err.code === 'EACCES') {resolve(false);} else {reject(err);}
        };
        const onListening = () => { server.off('error', onError); resolve(true); };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, address);
    });
}

export interface TunnelPhonePort {
    /** Listen (once) on the loopback phone port and return it. */
    ensure(): Promise<number>;
    close(): Promise<void>;
    listening(): boolean;
}

const TUNNEL_PHONE_FILE = 'tunnel-phone.json';
const TUNNEL_PHONE_FALLBACKS = 10;
export const MAX_PORT = 65535;

/**
 * The loopback port Dev Tunnel phones reach, through a tunnel port of its own
 * whose token the relay accepts nowhere else. Requests pass the `tunnel` door
 * (paired Dev Tunnel phones only; CreateDevice and RenewTunnelAccess open) and
 * then go to `main`. The port stays the same across restarts
 * (`<dataDir>/tunnel-phone.json`): it is part of the phones' saved URL.
 */
export function createTunnelPhonePort(main: http.Server, check: PhoneGateCheck, dataDir: string, getMainPort: () => number): TunnelPhonePort {
    let server: http.Server | undefined;
    let starting: Promise<number> | undefined;
    const file = path.join(dataDir, TUNNEL_PHONE_FILE);
    const saved = (): number | undefined => {
        try {
            const port = (JSON.parse(fs.readFileSync(file, 'utf8')) as { port?: unknown }).port;
            return typeof port === 'number' && Number.isInteger(port) && port > 0 && port <= MAX_PORT ? port : undefined;
        } catch {
            return undefined;
        }
    };
    async function start(): Promise<number> {
        const next = http.createServer((req, res) => {
            const verdict = check('tunnel', req);
            if (verdict === 'allow') {main.emit('request', req, res); return;}
            refuse(res, verdict);
        });
        next.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
            const verdict = check('tunnel', req);
            if (verdict === 'allow') {main.emit('upgrade', req, socket, head); return;}
            refuseUpgrade(socket, verdict);
        });
        installRequestBoundary(next);
        const mainPort = getMainPort();
        const previous = saved();
        const nearby = Array.from({ length: TUNNEL_PHONE_FALLBACKS }, (_, i) => mainPort + 1 + i).filter(port => port <= MAX_PORT);
        // Last, any free port (0): Windows can reserve all the nearby ones.
        for (const candidate of new Set([...(previous ? [previous] : []), ...nearby, 0])) {
            if (await tryListen(next, candidate, '127.0.0.1')) {
                const { port } = next.address() as AddressInfo;
                if (port !== previous) {
                    try { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(file, JSON.stringify({ port })); } catch { /* best effort */ }
                }
                server = next;
                return port;
            }
        }
        throw new Error('no free port on 127.0.0.1 for Dev Tunnel phones');
    }
    return {
        ensure() {
            if (server) {return Promise.resolve((server.address() as AddressInfo).port);}
            starting ??= start().finally(() => { starting = undefined; });
            return starting;
        },
        async close() {
            const old = server;
            server = undefined;
            if (old) {
                old.closeAllConnections();
                await new Promise<void>(resolve => old.close(() => resolve()));
            }
        },
        listening: () => !!server,
    };
}

/** True when a Dev Tunnel phone is paired, so the phone port should be up from startup. */
export function hasTunnelPhones(dataDir: string): boolean {
    try {
        return hasPairedDevices(dataDir, 'tunnel');
    } catch {
        return false;
    }
}
