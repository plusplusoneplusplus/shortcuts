import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import {
    DeviceSchema, PairingMode, PairingPayloadSchema, SshPairingSchema, TailscalePairingSchema, TunnelPairingSchema, encodePairingQr, type Device, type PairingPayload, type ServerService,
} from '@plusplusoneplusplus/coc-api';
import { defaultCliRunner, findDevtunnelCli, findHostedTunnel, type FindHostedTunnelDeps } from './hosted-tunnel';

/** A Dev Tunnel connect token for this server's tunnel. */
export interface TunnelAccess {
    url: string;
    token: string;
    expiresAt: Date;
}

export interface DeviceServiceDeps {
    dataDir: string;
    /** Port `coc serve` listens on; SSH phones may only forward to 127.0.0.1:<port>. */
    getPort: () => number;
    getServer: () => { name: string; identity: string };
    /** Default `~/.ssh/authorized_keys`. */
    authorizedKeysPath?: string;
    /** Folder holding `ssh_host_*_key.pub`. Default `/etc/ssh` (`%ProgramData%\ssh` on Windows). */
    hostKeyDir?: string;
    /** Mint a connect token for this server's Dev Tunnel. Default: the `devtunnel` CLI this machine is signed in with. */
    mintTunnelAccess?: () => Promise<TunnelAccess>;
    /** Starts listening on this machine's Tailscale address and returns it (see tailnet-listener.ts). */
    tailnet?: { ensureListening(): Promise<{ address: string; port: number }> };
    /** Runs the expiry sweep every minute, so a window's one-time key goes even when nobody calls. */
    scheduler?: { register(job: { id: string; when: { every: number }; enabled: () => boolean; run: () => Promise<void> | void }): unknown };
    /** How long a pairing window stays open, ms. Default 10 minutes. */
    pairingWindowMs?: number;
    now?: () => Date;
}

interface StoredDevice {
    id: string;
    name: string;
    mode: 'ssh' | 'tunnel' | 'tailscale';
    pairedAt: string;
    lastSeenAt: string;
    /** sha256 of the device secret. */
    secretHash: string;
}

interface Pairing {
    id: string;
    mode: PairingMode;
    secret: string;
    expiresAt: Date;
}

const DEVICES_FILE = 'devices.json';
const BOOTSTRAP_TAG = 'coc-pairing-';
const DEVICE_TAG = 'coc-device-';
const PHONE_KEY_TYPES = new Set(['ecdsa-sha2-nistp256', 'ssh-ed25519']);

const STORED_MODES = { ssh: PairingMode.SSH, tunnel: PairingMode.DEV_TUNNEL, tailscale: PairingMode.TAILSCALE } as const;
const MODE_NAMES = { [PairingMode.SSH]: 'ssh', [PairingMode.DEV_TUNNEL]: 'tunnel', [PairingMode.TAILSCALE]: 'tailscale' } as const;

const sha256 = (text: string) => crypto.createHash('sha256').update(text).digest('hex');
const randomId = (prefix: string) => `${prefix}${crypto.randomBytes(6).toString('hex')}`;

function sameSecret(a: string, b: string): boolean {
    const x = Buffer.from(sha256(a));
    const y = Buffer.from(sha256(b));
    return crypto.timingSafeEqual(x, y);
}

function sshString(value: Buffer): Buffer {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(value.length);
    return Buffer.concat([len, value]);
}

/** A fresh Ed25519 key: the 32-byte seed (base64) and its `ssh-ed25519 …` public line. */
export function generateBootstrapKey(): { seed: string; publicKey: string } {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
    const jwkPrivate = privateKey.export({ format: 'jwk' }) as { d: string };
    const jwkPublic = publicKey.export({ format: 'jwk' }) as { x: string };
    const blob = Buffer.concat([sshString(Buffer.from('ssh-ed25519')), sshString(Buffer.from(jwkPublic.x, 'base64url'))]);
    return { seed: Buffer.from(jwkPrivate.d, 'base64url').toString('base64'), publicKey: `ssh-ed25519 ${blob.toString('base64')}` };
}

/** Check a phone's public key line and return its `type base64` part, without any comment. */
export function parsePhoneKey(line: string): string {
    const [type, data] = line.trim().split(/\s+/);
    if (!type || !data || !PHONE_KEY_TYPES.has(type)) {
        throw new ConnectError('public_key must be an ecdsa-sha2-nistp256 or ssh-ed25519 key', Code.InvalidArgument);
    }
    const blob = Buffer.from(data, 'base64');
    const inner = blob.length >= 4 ? blob.subarray(4, 4 + blob.readUInt32BE(0)).toString() : '';
    if (inner !== type) {throw new ConnectError('public_key is malformed', Code.InvalidArgument);}
    return `${type} ${data}`;
}

/** OpenSSH-style fingerprints (`SHA256:…`) of the host keys in `dir`. */
export function readHostKeyFingerprints(dir: string): string[] {
    let names: string[];
    try {
        names = fs.readdirSync(dir).filter(n => /^ssh_host_.*_key\.pub$/.test(n)).sort();
    } catch {
        return [];
    }
    return names.flatMap(name => {
        try {
            const data = fs.readFileSync(path.join(dir, name), 'utf8').trim().split(/\s+/)[1];
            return data ? [`SHA256:${crypto.createHash('sha256').update(Buffer.from(data, 'base64')).digest('base64').replace(/=+$/, '')}`] : [];
        } catch {
            return [];
        }
    });
}

/** authorized_keys line that may only forward to CoC's port. */
export function restrictedKeyLine(key: string, port: number, tag: string): string {
    return `restrict,port-forwarding,permitopen="127.0.0.1:${port}" ${key} ${tag}`;
}

function editAuthorizedKeys(file: string, edit: (lines: string[]) => string[]): void {
    let lines: string[] = [];
    try {
        lines = fs.readFileSync(file, 'utf8').split('\n').filter(l => l.length > 0);
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {throw err;}
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    }
    const next = edit(lines);
    const tmp = `${file}.coc-tmp`;
    fs.writeFileSync(tmp, next.length > 0 ? `${next.join('\n')}\n` : '', { mode: 0o600 });
    fs.renameSync(tmp, file);
}

const withoutTag = (tag: string) => (lines: string[]) => lines.filter(l => !l.trim().endsWith(` ${tag}`));

function jwtExpiry(token: string): Date | undefined {
    try {
        const claims = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()) as { exp?: number };
        return typeof claims.exp === 'number' ? new Date(claims.exp * 1000) : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Default token minting: find the Dev Tunnel exposing this server (desktop app,
 * `COC_DEVTUNNEL_ID`, or a running `devtunnel host <id>`; see hosted-tunnel.ts)
 * and run `devtunnel token <id> --scopes connect` with the CLI's own sign-in on
 * this machine.
 */
export function cliTunnelAccess(dataDir: string, getPort: () => number, overrides: Partial<FindHostedTunnelDeps> = {}): () => Promise<TunnelAccess> {
    return async () => {
        const cli = 'cli' in overrides ? overrides.cli : findDevtunnelCli();
        const tunnel = await findHostedTunnel({ dataDir, port: getPort(), cli, ...overrides });
        if (!tunnel) {
            throw new ConnectError(
                'No Dev Tunnel is sharing this server. Host one with `coc-serve-loop --tunnel-id <id>`, `devtunnel host <id>`, or the desktop app\'s Dev Tunnel menu, then try again.',
                Code.FailedPrecondition,
            );
        }
        if (!cli) {throw new ConnectError('the devtunnel CLI is not installed on this server', Code.FailedPrecondition);}
        const result = await (overrides.run ?? defaultCliRunner)(cli, ['token', tunnel.tunnelId, '--scopes', 'connect']);
        if (!result.ok) {throw new ConnectError(`devtunnel token failed: ${result.output.trim()}`, Code.Unavailable);}
        const token = result.output.match(/[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/)?.[0];
        if (!token) {throw new ConnectError('devtunnel token printed no token', Code.Unavailable);}
        return { url: tunnel.url, token, expiresAt: jwtExpiry(token) ?? new Date(Date.now() + 3_600_000) };
    };
}

type DeviceMethods = Pick<ServiceImpl<typeof ServerService>,
    'createPairing' | 'deletePairing' | 'createDevice' | 'renewTunnelAccess' | 'listDevices' | 'deleteDevice'>;

/**
 * ServerService's device methods: pair phones by QR code (see device.proto).
 * SSH phones get a one-time bootstrap key in authorized_keys, swapped for
 * their own key on CreateDevice; Dev Tunnel phones get connect tokens minted
 * here. `dispose` ends open pairing windows.
 */
export function createDeviceMethods(deps: DeviceServiceDeps): { methods: DeviceMethods; dispose(): void } {
    const now = deps.now ?? (() => new Date());
    const windowMs = deps.pairingWindowMs ?? 10 * 60_000;
    const authorizedKeys = deps.authorizedKeysPath ?? path.join(os.homedir(), '.ssh', 'authorized_keys');
    const hostKeyDir = deps.hostKeyDir ?? (process.platform === 'win32' ? path.join(process.env.ProgramData ?? 'C:\\ProgramData', 'ssh') : '/etc/ssh');
    const mintTunnelAccess = deps.mintTunnelAccess ?? cliTunnelAccess(deps.dataDir, deps.getPort);
    const devicesFile = path.join(deps.dataDir, DEVICES_FILE);
    const pairings = new Map<string, Pairing>();

    // One-time keys from a previous run can't be registered any more.
    try {
        if (fs.existsSync(authorizedKeys)) {
            editAuthorizedKeys(authorizedKeys, lines => lines.filter(l => !l.includes(` ${BOOTSTRAP_TAG}`)));
        }
    } catch { /* not ours to fix */ }

    function readDevices(): StoredDevice[] {
        try {
            const parsed = JSON.parse(fs.readFileSync(devicesFile, 'utf8')) as { devices?: StoredDevice[] };
            return Array.isArray(parsed.devices) ? parsed.devices : [];
        } catch {
            return [];
        }
    }

    function writeDevices(devices: StoredDevice[]): void {
        fs.mkdirSync(deps.dataDir, { recursive: true });
        const tmp = `${devicesFile}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ devices }, null, 2), { mode: 0o600 });
        fs.renameSync(tmp, devicesFile);
    }

    const toDevice = (d: StoredDevice): Device => create(DeviceSchema, {
        id: d.id, name: d.name, mode: STORED_MODES[d.mode],
        pairedAt: timestampFromDate(new Date(d.pairedAt)), lastSeenAt: timestampFromDate(new Date(d.lastSeenAt)),
    });

    function endPairing(pairing: Pairing): void {
        pairings.delete(pairing.id);
        if (pairing.mode === PairingMode.SSH) {
            try { editAuthorizedKeys(authorizedKeys, withoutTag(BOOTSTRAP_TAG + pairing.id)); } catch { /* best effort */ }
        }
    }

    /** End windows that have run out, removing their one-time SSH keys. */
    function sweep(): void {
        for (const pairing of [...pairings.values()]) {
            if (pairing.expiresAt.getTime() <= now().getTime()) {endPairing(pairing);}
        }
    }

    function openPairing(secret: string): Pairing {
        sweep();
        const pairing = [...pairings.values()].find(p => sameSecret(p.secret, secret));
        if (!pairing || pairing.expiresAt.getTime() <= now().getTime()) {
            throw new ConnectError('pairing code is unknown or expired', Code.PermissionDenied);
        }
        return pairing;
    }

    const methods: DeviceMethods = {
        async createPairing(req) {
            if (!(req.mode in MODE_NAMES)) {throw new ConnectError('mode is required', Code.InvalidArgument);}
            if (req.mode === PairingMode.SSH && !req.sshHost.trim()) {throw new ConnectError('ssh_host is required', Code.InvalidArgument);}
            const id = randomId('pair-');
            const secret = crypto.randomBytes(24).toString('base64url');
            const expiresAt = new Date(now().getTime() + windowMs);
            const server = deps.getServer();
            sweep();
            let connection: PairingPayload['connection'];
            if (req.mode === PairingMode.SSH) {
                const key = generateBootstrapKey();
                editAuthorizedKeys(authorizedKeys, lines => [...lines, restrictedKeyLine(key.publicKey, deps.getPort(), BOOTSTRAP_TAG + id)]);
                connection = { case: 'ssh', value: create(SshPairingSchema, {
                    host: req.sshHost.trim(), port: req.sshPort || 22, user: req.sshUser.trim() || os.userInfo().username,
                    hostKeyFingerprints: readHostKeyFingerprints(hostKeyDir), bootstrapKey: key.seed, remotePort: deps.getPort(),
                }) };
            } else if (req.mode === PairingMode.TAILSCALE) {
                if (!deps.tailnet) {throw new ConnectError('Tailscale pairing is not available on this server', Code.FailedPrecondition);}
                let endpoint: { address: string; port: number };
                try {
                    endpoint = await deps.tailnet.ensureListening();
                } catch (err) {
                    throw new ConnectError(`${err instanceof Error ? err.message : String(err)}. Install Tailscale on this machine, sign in to the same tailnet as the phone, and try again.`, Code.FailedPrecondition);
                }
                connection = { case: 'tailscale', value: create(TailscalePairingSchema, { url: `http://${endpoint.address.includes(':') ? `[${endpoint.address}]` : endpoint.address}:${endpoint.port}` }) };
            } else {
                const access = await mintTunnelAccess();
                connection = { case: 'tunnel', value: create(TunnelPairingSchema, { url: access.url, token: access.token, tokenExpiresAt: timestampFromDate(access.expiresAt) }) };
            }
            pairings.set(id, { id, mode: req.mode, secret, expiresAt });
            const payload = create(PairingPayloadSchema, {
                version: 1, serverName: server.name, serverIdentity: server.identity, pairingSecret: secret,
                expiresAt: timestampFromDate(expiresAt), connection,
            });
            return { pairingId: id, qrText: encodePairingQr(payload), expiresAt: timestampFromDate(expiresAt) };
        },

        deletePairing(req) {
            const pairing = pairings.get(req.pairingId);
            if (pairing) {endPairing(pairing);}
            return {};
        },

        async createDevice(req) {
            const pairing = openPairing(req.pairingSecret);
            const ssh = pairing.mode === PairingMode.SSH;
            const phoneKey = ssh ? parsePhoneKey(req.publicKey) : undefined;
            const access = pairing.mode === PairingMode.DEV_TUNNEL ? await mintTunnelAccess() : undefined;
            const at = now().toISOString();
            const stored: StoredDevice = {
                id: randomId('dev-'), name: req.name.trim().slice(0, 80) || 'Phone', mode: MODE_NAMES[pairing.mode as keyof typeof MODE_NAMES],
                pairedAt: at, lastSeenAt: at, secretHash: '',
            };
            const deviceSecret = crypto.randomBytes(24).toString('base64url');
            stored.secretHash = sha256(deviceSecret);
            if (phoneKey) {
                editAuthorizedKeys(authorizedKeys, lines => [
                    ...withoutTag(BOOTSTRAP_TAG + pairing.id)(lines),
                    restrictedKeyLine(phoneKey, deps.getPort(), DEVICE_TAG + stored.id),
                ]);
            }
            writeDevices([...readDevices(), stored]);
            endPairing(pairing);
            return {
                device: toDevice(stored), deviceSecret,
                tunnelToken: access?.token ?? '',
                tunnelTokenExpiresAt: access ? timestampFromDate(access.expiresAt) : undefined,
            };
        },

        async renewTunnelAccess(req) {
            const devices = readDevices();
            const found = devices.find(d => d.id === req.deviceId && d.mode === 'tunnel');
            if (!found || !crypto.timingSafeEqual(Buffer.from(found.secretHash), Buffer.from(sha256(req.deviceSecret)))) {
                throw new ConnectError('unknown device', Code.PermissionDenied);
            }
            const access = await mintTunnelAccess();
            found.lastSeenAt = now().toISOString();
            writeDevices(devices);
            return { token: access.token, expiresAt: timestampFromDate(access.expiresAt) };
        },

        listDevices() {
            return { devices: readDevices().map(toDevice) };
        },

        deleteDevice(req) {
            const devices = readDevices();
            const found = devices.find(d => d.id === req.id);
            if (!found) {throw new ConnectError(`device ${req.id} not found`, Code.NotFound);}
            if (found.mode === 'ssh') {editAuthorizedKeys(authorizedKeys, withoutTag(DEVICE_TAG + found.id));}
            writeDevices(devices.filter(d => d.id !== req.id));
            return {};
        },
    };
    deps.scheduler?.register({ id: 'devices:pairing-sweep', when: { every: 60_000 }, enabled: () => pairings.size > 0, run: sweep });
    return { methods, dispose: () => { for (const p of [...pairings.values()]) {endPairing(p);} } };
}
