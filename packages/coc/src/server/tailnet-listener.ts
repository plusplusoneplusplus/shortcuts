/**
 * Tailscale phone access: when this machine is on a tailnet, `coc serve` also
 * listens on its Tailscale address (100.64.0.0/10), on the same port, so a
 * phone on the same tailnet can reach it with no setup. Only paired phones get
 * in there: every request carries `X-Coc-Device: <device id> <device secret>`,
 * except CreateDevice, which proves itself with the one-time pairing secret.
 * Tailscale encrypts the traffic, so the listener is plain http.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { Duplex } from 'stream';

export const DEVICE_HEADER = 'x-coc-device';
const OPEN_PATHS = new Set(['/rpc/coc.v1.ServerService/CreateDevice']);

/** This machine's Tailscale IPv4 address (CGNAT range 100.64.0.0/10), if any. */
export function findTailscaleAddress(interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()): string | undefined {
    for (const list of Object.values(interfaces)) {
        for (const info of list ?? []) {
            if (info.family !== 'IPv4' || info.internal) {continue;}
            const [a, b] = info.address.split('.').map(Number);
            if (a === 100 && b >= 64 && b <= 127) {return info.address;}
        }
    }
    return undefined;
}

interface StoredDevice { id: string; mode: string; secretHash: string }

/** Checks `X-Coc-Device` against devices.json, re-reading it only when it changes. */
export function createDeviceCheck(dataDir: string): (header: string | undefined) => boolean {
    const file = path.join(dataDir, 'devices.json');
    let cached: { mtimeMs: number; devices: StoredDevice[] } | undefined;
    const devices = (): StoredDevice[] => {
        try {
            const { mtimeMs } = fs.statSync(file);
            if (cached?.mtimeMs !== mtimeMs) {
                const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { devices?: StoredDevice[] };
                cached = { mtimeMs, devices: Array.isArray(parsed.devices) ? parsed.devices : [] };
            }
            return cached.devices;
        } catch {
            cached = undefined;
            return [];
        }
    };
    return header => {
        const [id, secret] = (header ?? '').trim().split(/\s+/);
        if (!id || !secret) {return false;}
        const found = devices().find(d => d.id === id && d.mode === 'tailscale');
        if (!found) {return false;}
        const hash = crypto.createHash('sha256').update(secret).digest('hex');
        return found.secretHash.length === hash.length && crypto.timingSafeEqual(Buffer.from(found.secretHash), Buffer.from(hash));
    };
}

/** True when any Tailscale phone is paired, so the listener should be up. */
export function hasTailscaleDevices(dataDir: string): boolean {
    try {
        const parsed = JSON.parse(fs.readFileSync(path.join(dataDir, 'devices.json'), 'utf8')) as { devices?: StoredDevice[] };
        return (parsed.devices ?? []).some(d => d.mode === 'tailscale');
    } catch {
        return false;
    }
}

export interface TailnetListenerOptions {
    /** The main server; allowed requests and upgrades are handed to it. */
    main: http.Server;
    dataDir: string;
    /** The main server's bind address. A wildcard bind already covers the tailnet. */
    host: string;
    getPort: () => number;
    findAddress?: () => string | undefined;
    /** Re-checks the address every minute while phones are paired (restarts, address changes). */
    scheduler?: { register(job: { id: string; when: { every: number }; enabled: () => boolean; run: () => Promise<void> | void }): unknown };
}

export interface TailnetListener {
    /** The Tailscale address phones dial, if this machine has one. */
    address(): string | undefined;
    /** Listen on the Tailscale address now (pairing). Throws when there is none. */
    ensureListening(): Promise<string>;
    close(): Promise<void>;
}

const WILDCARD = new Set(['0.0.0.0', '::', '']);

export function createTailnetListener(opts: TailnetListenerOptions): TailnetListener {
    const findAddress = opts.findAddress ?? (() => findTailscaleAddress());
    const allowed = createDeviceCheck(opts.dataDir);
    const pass = (req: http.IncomingMessage) =>
        OPEN_PATHS.has((req.url ?? '').split('?')[0]) || allowed(req.headers[DEVICE_HEADER] as string | undefined);

    let server: http.Server | undefined;
    let boundTo: string | undefined;
    let pending: Promise<string> | undefined;
    let closed = false;

    async function listenOn(address: string): Promise<string> {
        if (WILDCARD.has(opts.host) || opts.host === address) {return address;}
        if (server && boundTo === address) {return address;}
        await stop();
        const next = http.createServer((req, res) => {
            if (pass(req)) {opts.main.emit('request', req, res); return;}
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ code: 'unauthenticated', message: 'pair this phone with CoC first' }));
        });
        next.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
            if (pass(req)) {opts.main.emit('upgrade', req, socket, head); return;}
            socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        });
        await new Promise<void>((resolve, reject) => {
            next.once('error', reject);
            next.listen(opts.getPort(), address, () => { next.off('error', reject); resolve(); });
        });
        server = next;
        boundTo = address;
        process.stderr.write(`[tailnet] phones on your tailnet can reach CoC at http://${address}:${opts.getPort()}\n`);
        return address;
    }

    async function stop(): Promise<void> {
        const old = server;
        server = undefined;
        boundTo = undefined;
        if (old) {
            old.closeAllConnections();
            await new Promise<void>(resolve => old.close(() => resolve()));
        }
    }

    function ensureListening(): Promise<string> {
        if (closed) {return Promise.reject(new Error('server is shutting down'));}
        const address = findAddress();
        if (!address) {return Promise.reject(new Error('Tailscale is not running on this server'));}
        pending = (pending ?? Promise.resolve('')).catch(() => '').then(() => listenOn(address));
        return pending;
    }

    // Keep listening across restarts and Tailscale address changes while phones are paired.
    const recheck = () => {
        if (closed || !hasTailscaleDevices(opts.dataDir)) {return;}
        const address = findAddress();
        if (address && address !== boundTo) {
            ensureListening().catch(err => process.stderr.write(`[tailnet] listen failed: ${err instanceof Error ? err.message : String(err)}\n`));
        }
    };
    recheck();
    opts.scheduler?.register({ id: 'devices:tailnet-recheck', when: { every: 60_000 }, enabled: () => !closed, run: recheck });

    return {
        address: findAddress,
        ensureListening,
        async close() {
            closed = true;
            await stop();
        },
    };
}
