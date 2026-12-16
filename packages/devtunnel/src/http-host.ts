import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Pairings } from '@plusplusoneplusplus/coc-native';
import { createDevTunnelRuntime, type DevTunnelRuntime } from './runtime';
import { selectDevTunnelProfile } from './profile-loader';
import type { DevTunnelHostManager } from './host';
import { createDevTunnelCliRunner, resolveDevTunnelCliPath } from './cli';
import { proxyHttpRequest, validateHttpTarget, validateHttpUpstream } from './http-proxy';

export class HttpHostStartError extends Error {
    constructor(readonly category: string) { super('Shortcuts HTTP host could not start'); }
}

export interface HttpHostOptions {
    profileFile: string;
    stateDir: string;
    upstream: string;
    port: number;
    adminPort: number;
    tunnelId: string;
    /** Explicit acknowledgment that this host manages the tunnel's HTTP binding. */
    claimTunnel: boolean;
}

export interface HttpHostDeps {
    createRuntime?: typeof createDevTunnelRuntime;
}

export interface HttpProfileHost {
    status(): { port: number; adminPort: number; tunnelId: string; tunnelStatus: string; upstream: string };
    close(): Promise<void>;
}

function singleHeader(req: http.IncomingMessage, name: string): string | undefined {
    const values = req.headersDistinct[name];
    return values?.length === 1 ? values[0] : undefined;
}
function reply(res: http.ServerResponse, code: number, value: unknown): void {
    res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    res.end(JSON.stringify(value));
}
async function body(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    if (singleHeader(req, 'content-type')?.split(';')[0] !== 'application/json' || req.headers['content-encoding']) { throw new Error('Invalid JSON request'); }
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
        size += chunk.length;
        if (size > 16_384) { throw new Error('Request too large'); }
        chunks.push(Buffer.from(chunk));
    }
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) { throw new Error('Invalid JSON request'); }
    return value as Record<string, unknown>;
}
function field(value: unknown, max = 256): string {
    if (typeof value !== 'string' || !value || value.length > max || /[\r\n\x00]/.test(value)) { throw new Error('Invalid field'); }
    return value;
}
async function privateValue(file: string, value: string): Promise<string> {
    try { await fs.writeFile(file, value, { flag: 'wx', mode: 0o600 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') { throw error; } }
    return (await fs.readFile(file, 'utf8')).trim();
}
async function listen(server: http.Server, port: number): Promise<number> {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
    });
}
async function closeServer(server: http.Server): Promise<void> {
    return new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()); });
}

/** Actual opt-in HTTP host. Pairing grants the selected instance, not a synthetic API subset. */
export async function startHttpProfileHost(options: HttpHostOptions, deps: HttpHostDeps = {}): Promise<HttpProfileHost> {
    const profile = selectDevTunnelProfile({ profileFile: options.profileFile });
    const upstream = validateHttpUpstream(options.upstream);
    if (profile.pairing.capability !== 'teapot' || !options.claimTunnel
        || !/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,127}$/.test(options.tunnelId)
        || ![options.port, options.adminPort].every(p => Number.isInteger(p) && p >= 0 && p <= 65535)
        || (options.port !== 0 && options.port === options.adminPort)
        || [options.port, options.adminPort].includes(Number(new URL(upstream).port || 80))) {
        throw new Error('Invalid HTTP host settings or missing --claim-tunnel acknowledgment');
    }
    await fs.mkdir(options.stateDir, { recursive: true, mode: 0o700 });
    // Exclusive startup claim: never silently run two hosts over one device/config store.
    const lockFile = path.join(options.stateDir, 'http-host.lock');
    const lock = await fs.open(lockFile, 'wx', 0o600);
    try { await lock.writeFile(JSON.stringify({ pid: process.pid })); }
    catch (error) { await lock.close(); await fs.rm(lockFile, { force: true }); throw error; }
    let manager: DevTunnelHostManager | undefined;
    let runtime: DevTunnelRuntime;
    let pairings: Pairings | undefined;
    let stopping = false;
    let currentPort = 0;
    const active = new Map<string, Set<AbortController>>();
    const known = new Set<string>();
    let tokenBusy = false;
    let attemptWindow = 0;
    let attempts = 0;
    let sweep: ReturnType<typeof setInterval> | undefined;
    let adminSecret = '';
    let identity = '';
    const publicServer = http.createServer((req, res) => {
        void handlePublic(req, res).catch(() => {
            if (!res.headersSent) { reply(res, 400, { code: 'invalid_argument' }); } else { res.destroy(); }
        });
    });
    const adminServer = http.createServer((req, res) => {
        void handleAdmin(req, res).catch(() => {
            if (!res.headersSent) { reply(res, 400, { error: 'Invalid local administration request' }); } else { res.destroy(); }
        });
    });
    for (const server of [publicServer, adminServer]) {
        server.headersTimeout = 15_000;
        server.requestTimeout = 30_000;
        server.on('upgrade', (_req, socket) => socket.destroy());
        server.on('connect', (_req, socket) => socket.destroy());
    }
    async function close(): Promise<void> {
        if (stopping) { return; }
        stopping = true;
        clearInterval(sweep);
        for (const set of active.values()) { for (const request of set) { request.abort(); } }
        pairings?.closeAll();
        try { await manager?.stop(); } finally {
            await Promise.all([closeServer(publicServer), closeServer(adminServer)]);
            await lock.close();
            await fs.rm(lockFile, { force: true });
        }
    }
    async function mint() {
        if (stopping || manager?.state.status !== 'online') { throw new Error('Tunnel not online'); }
        const access = await runtime.mintTunnelAccess();
        if (stopping || manager?.state.status !== 'online') { throw new Error('Tunnel stopped'); }
        return access;
    }
    function permitMint(): boolean {
        if (Date.now() - attemptWindow >= 60_000) { attemptWindow = Date.now(); attempts = 0; }
        if (tokenBusy || ++attempts > 30) { return false; }
        tokenBusy = true;
        return true;
    }
    function authenticate(req: http.IncomingMessage) {
        const parts = /^(\S+) (\S+)$/.exec(singleHeader(req, 'x-coc-device') ?? '');
        if (!parts || !known.has(parts[1])) { return undefined; }
        try { return pairings!.authenticate(parts[1], parts[2], 'tunnel'); } catch { return undefined; }
    }
    async function handlePublic(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        if (stopping || req.headers.origin || req.headers.cookie) { reply(res, 403, { code: 'permission_denied' }); return; }
        const target = validateHttpTarget(req.url ?? '');
        if (req.method === 'POST' && target === '/rpc/coc.v1.ServerService/CreateDevice') {
            let secret: string;
            let name: string;
            try {
                const input = await body(req);
                secret = field(input.pairingSecret);
                name = field(input.name, 128);
                if (pairings!.peek(secret) !== 'tunnel') { throw new Error('Invalid pairing'); }
            } catch { reply(res, 403, { code: 'permission_denied' }); return; }
            if (!permitMint()) { reply(res, 429, { code: 'resource_exhausted' }); return; }
            try {
                const access = await mint();
                // claim rechecks expiry/closure after the async token operation.
                const result = pairings!.claim(secret, name, undefined, currentPort);
                known.add(result.device.id);
                reply(res, 200, { device: { ...result.device, mode: 'PAIRING_MODE_DEV_TUNNEL' }, deviceSecret: result.deviceSecret,
                    tunnelToken: access.token, tunnelTokenExpiresAt: access.expiresAt.toISOString() });
            } catch { reply(res, 403, { code: 'permission_denied' }); } finally { tokenBusy = false; }
            return;
        }
        const device = authenticate(req);
        if (!device) { reply(res, 401, { code: 'unauthenticated' }); return; }
        if (req.method === 'POST' && target === '/rpc/coc.v1.ServerService/RenewTunnelAccess') {
            if (!permitMint()) { reply(res, 429, { code: 'resource_exhausted' }); return; }
            try {
                const input = await body(req);
                const parts = singleHeader(req, 'x-coc-device')!.split(' ');
                if (input.deviceId !== parts[0] || input.deviceSecret !== parts[1]) { throw new Error('Invalid device'); }
                const access = await mint();
                if (!authenticate(req)) { throw new Error('Revoked device'); }
                reply(res, 200, { token: access.token, expiresAt: access.expiresAt.toISOString(), url: access.url });
            } catch { reply(res, 403, { code: 'permission_denied' }); } finally { tokenBusy = false; }
            return;
        }
        if (target.startsWith('/shortcuts/')) {
            reply(res, 403, { code: 'permission_denied' }); return;
        }
        const abort = new AbortController();
        const requests = active.get(device.id) ?? new Set<AbortController>();
        requests.add(abort); active.set(device.id, requests);
        try { await proxyHttpRequest(req, res, { upstream, path: target, signal: abort.signal }); }
        finally { requests.delete(abort); if (!requests.size) { active.delete(device.id); } }
    }
    async function handleAdmin(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const token = Buffer.from(singleHeader(req, 'x-shortcuts-admin') ?? '');
        const expected = Buffer.from(adminSecret);
        if (stopping || req.headers.origin || req.headers.cookie || token.length !== expected.length || !timingSafeEqual(token, expected)) {
            reply(res, 401, { error: 'Local administrator credential required' }); return;
        }
        const target = validateHttpTarget(req.url ?? '');
        if (req.method === 'GET' && target === '/shortcuts/status') { reply(res, 200, host.status()); return; }
        if (req.method === 'POST' && target === '/shortcuts/stop') {
            reply(res, 200, { stopped: true });
            setImmediate(() => { void close().catch(() => undefined); }); return;
        }
        if (req.method === 'GET' && target === '/shortcuts/devices') {
            reply(res, 200, { devices: pairings!.list().filter(d => known.has(d.id)).map(({ id, name, pairedAt, lastSeenAt }) => ({ id, name, pairedAt, lastSeenAt })) }); return;
        }
        if (req.method === 'POST' && target === '/shortcuts/pair') {
            if (!permitMint()) { reply(res, 429, { error: 'Try again later' }); return; }
            try {
                const access = await mint();
                pairings!.closeAll();
                const window = pairings!.open('tunnel', currentPort);
                const payload = { version: 1, serverName: 'Teapot', serverIdentity: identity, pairingSecret: window.secret,
                    expiresAt: new Date(window.expiresAtMs).toISOString(),
                    tunnel: { url: access.url, token: access.token, tokenExpiresAt: access.expiresAt.toISOString() } };
                reply(res, 200, { qrText: `coc-pair:${Buffer.from(JSON.stringify(payload)).toString('base64url')}`, expiresAt: payload.expiresAt });
            } finally { tokenBusy = false; }
            return;
        }
        const revoke = /^\/shortcuts\/devices\/([A-Za-z0-9_-]+)$/.exec(target);
        if (req.method === 'DELETE' && revoke) {
            known.delete(revoke[1]);
            for (const request of active.get(revoke[1]) ?? []) { request.abort(); }
            pairings!.remove(revoke[1]);
            reply(res, 200, {}); return;
        }
        reply(res, 404, { error: 'Unknown local administration route' });
    }
    let adminPort = 0;
    const host: HttpProfileHost = {
        status: () => ({ port: currentPort, adminPort, tunnelId: options.tunnelId, tunnelStatus: manager?.state.status ?? 'off', upstream }),
        close,
    };
    try {
        const bindingFile = path.join(options.stateDir, 'host-binding.json');
        const binding = { version: 1, upstream, tunnelId: options.tunnelId, profileId: profile.id };
        let saved: unknown;
        try { saved = JSON.parse(await fs.readFile(bindingFile, 'utf8')); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { throw error; } }
        if (saved !== undefined && JSON.stringify(saved) !== JSON.stringify(binding)) {
            throw new Error('Host state belongs to another instance or tunnel; use a separate state directory');
        }
        if (saved === undefined) { await fs.writeFile(bindingFile, JSON.stringify(binding), { flag: 'wx', mode: 0o600 }); }
        runtime = (deps.createRuntime ?? createDevTunnelRuntime)({
            profile, dataDir: options.stateDir, getPort: () => currentPort,
            getHostedTunnel: () => manager?.state.status === 'online' && manager.state.publicUrl
                ? { tunnelId: options.tunnelId, url: manager.state.publicUrl, port: currentPort } : undefined,
        });
        adminSecret = await privateValue(path.join(options.stateDir, 'admin-token'), randomBytes(32).toString('base64url'));
        identity = await privateValue(path.join(options.stateDir, 'host-identity'), randomUUID());
        if (!/^[A-Za-z0-9_-]{43}$/.test(adminSecret) || !/^[a-f0-9-]{36}$/.test(identity)) { throw new Error('Invalid host credentials'); }
        pairings = runtime.createPairings({ authorizedKeysPath: path.join(options.stateDir, 'authorized_keys'), hostKeyDir: path.join(options.stateDir, 'ssh'), windowMs: 180_000 });
        for (const device of pairings.list()) { if (device.mode === 'tunnel') { known.add(device.id); } }
        currentPort = await listen(publicServer, options.port);
        adminPort = await listen(adminServer, options.adminPort);
        if ([currentPort, adminPort].includes(Number(new URL(upstream).port || 80))) { throw new Error('Upstream conflicts with host listener'); }
        runtime.setTunnelId(options.tunnelId);
        const cliEnv = { ...process.env, COC_DEVTUNNEL_CLI_TIMEOUT_SEC: process.env[profile.environment.cliTimeout] };
        const runner = createDevTunnelCliRunner(cliEnv);
        const resolve = () => resolveDevTunnelCliPath({ fallbackDirectory: profile.cliFallbackDirectory });
        manager = runtime.createHostManager({
            async ensureBinding(binding) {
                const cliPath = resolve();
                if (!cliPath) { return { ok: false, category: 'cli-missing', message: 'Dev Tunnel CLI is unavailable' }; }
                const listed = await runner(cliPath, ['port', 'list', binding.tunnelId, '--json']);
                if (listed.exitCode !== 0 || listed.spawnError) { return { ok: false, category: 'reconcile-failed', message: 'Cannot verify dedicated tunnel ports' }; }
                let ports: { portNumber: number; protocol: string }[];
                try {
                    const parsed = JSON.parse(listed.stdout) as { ports?: { portNumber: number; protocol: string }[]; warning?: string };
                    if (Array.isArray(parsed.ports)) { ports = parsed.ports; }
                    else if (typeof parsed.warning === 'string' && /(?:no|0)\s+(?:tunnel\s+)?ports/i.test(parsed.warning)) { ports = []; }
                    else { throw new Error('Unknown port metadata'); }
                } catch { return { ok: false, category: 'reconcile-failed', message: 'Cannot verify dedicated tunnel ports' }; }
                if (ports.length > 1 || ports.some(p => p.protocol !== 'http' || p.portNumber !== binding.port)) {
                    return { ok: false, category: 'multiple-http-ports', message: 'Use a dedicated tunnel containing only this host HTTP port' };
                }
                // A successful explicit port listing proves this dedicated tunnel
                // exists and is accessible. Do not issue another create request.
                if (ports.length === 0) {
                    const added = await runner(cliPath, ['port', 'create', binding.tunnelId, '-p', String(binding.port), '--protocol', 'http']);
                    if (added.exitCode !== 0 || added.spawnError) { return { ok: false, category: 'reconcile-failed', message: 'Cannot configure dedicated tunnel port' }; }
                }
                return { ok: true, port: binding.port };
            },
            onStateChange(state) { if (state.status === 'online' && state.publicUrl) { runtime.setPublicUrl(state.publicUrl); } },
            log: () => undefined,
        });
        const started = await manager.start({ tunnelId: options.tunnelId, port: currentPort });
        if (started.status !== 'online') { throw new HttpHostStartError(started.error?.category ?? 'tunnel-not-ready'); }
        runtime.setEnabled(true);
        sweep = setInterval(() => pairings!.sweep(), 60_000); sweep.unref();
        const temp = path.join(options.stateDir, 'host-status.json.tmp');
        await fs.writeFile(temp, JSON.stringify(host.status()), { mode: 0o600 });
        await fs.rename(temp, path.join(options.stateDir, 'host-status.json'));
        return host;
    } catch (error) { await close(); throw error; }
}
