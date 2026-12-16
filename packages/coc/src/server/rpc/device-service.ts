import * as os from 'os';
import * as path from 'path';
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import {
    DeviceSchema, PairingMode, PairingPayloadSchema, SshPairingSchema, TailscalePairingSchema, TunnelPairingSchema, encodePairingQr, type Device, type PairingPayload, type ServerService,
} from '@plusplusoneplusplus/coc-api';
import {
    mintPhoneTunnelAccess, mintTunnelAccess as nativeMintTunnelAccess, PairingError, Pairings, type PairedDevice, type PairingErrorKind, type PairingMode as NativeMode,
} from '@plusplusoneplusplus/coc-native';

/** A Dev Tunnel connect token for this server's tunnel. */
export interface TunnelAccess {
    url: string;
    token: string;
    expiresAt: Date;
}

export interface DeviceServiceDeps {
    dataDir: string;
    /** Port `coc serve` listens on; paired SSH phones may only forward to 127.0.0.1:<port>. */
    getPort: () => number;
    getServer: () => { name: string; identity: string };
    /** Default `~/.ssh/authorized_keys`. */
    authorizedKeysPath?: string;
    /** Folder holding `ssh_host_*_key.pub`. Default `/etc/ssh` (`%ProgramData%\ssh` on Windows). */
    hostKeyDir?: string;
    /** Mint a connect token for this server's Dev Tunnel. Default: the `devtunnel` CLI this machine is signed in with. */
    mintTunnelAccess?: () => Promise<TunnelAccess>;
    /**
     * The loopback port Dev Tunnel phones reach (phone-gate.ts). With it, phones get a token
     * the relay accepts only on that port's tunnel URL; without it, a tunnel-wide token for
     * the main port (tests, older setups).
     */
    tunnelPhonePort?: { ensure(): Promise<number> };
    /** Starts listening on this machine's Tailscale address and returns it (see tailnet-listener.ts). */
    tailnet?: { ensureListening(): Promise<{ address: string; port: number }> };
    /** Runs the expiry sweep every minute, so a window's one-time key goes even when nobody calls. */
    scheduler?: { register(job: { id: string; when: { every: number }; enabled: () => boolean; run: () => Promise<void> | void }): unknown };
    /** How long a pairing window stays open, ms. Default 3 minutes (auth-sdk). */
    pairingWindowMs?: number;
    /**
     * Loopback port serving CreateDevice only (phone-gate.ts). SSH one-time keys may
     * forward only there, so a leaked QR can't reach the rest of CoC. Without it they
     * forward to the main port (tests).
     */
    pairingPort?: { ensure(): Promise<number>; close(): Promise<void> };
}

const TO_PROTO: Record<NativeMode, PairingMode> = { ssh: PairingMode.SSH, tunnel: PairingMode.DEV_TUNNEL, tailscale: PairingMode.TAILSCALE };
const FROM_PROTO: Partial<Record<PairingMode, NativeMode>> = { [PairingMode.SSH]: 'ssh', [PairingMode.DEV_TUNNEL]: 'tunnel', [PairingMode.TAILSCALE]: 'tailscale' };
const CODES: Record<PairingErrorKind, Code> = {
    InvalidArgument: Code.InvalidArgument, PermissionDenied: Code.PermissionDenied, NotFound: Code.NotFound,
    FailedPrecondition: Code.FailedPrecondition, Unavailable: Code.Unavailable, Io: Code.Internal,
};

/** Native pairing errors as Connect errors; anything else passes through. */
function rpcError(error: unknown): never {
    if (error instanceof PairingError) {throw new ConnectError(error.message, CODES[error.kind]);}
    throw error;
}

async function rpc<T>(fn: () => T | Promise<T>): Promise<T> {
    try {
        return await fn();
    } catch (error) {
        return rpcError(error);
    }
}

/**
 * Until a live check shows the relay enforces port tokens everywhere CoC runs, a
 * phone port whose port token can't be minted gets a tunnel-wide token (logged).
 * Set to false to refuse Dev Tunnel pairing instead.
 */
const ALLOW_TUNNEL_WIDE_FALLBACK = true;

/**
 * Default token minting, in auth-sdk: find the Dev Tunnel exposing this server
 * (desktop app, `COC_DEVTUNNEL_ID`, or a running `devtunnel host <id>`) and mint
 * with the CLI's own sign-in. With a phone port: add it to the tunnel and mint a
 * connect token limited to it; otherwise `devtunnel token <id> --scopes connect`.
 */
export function cliTunnelAccess(dataDir: string, getPort: () => number, phonePort?: { ensure(): Promise<number> }): () => Promise<TunnelAccess> {
    return () => rpc(async () => {
        if (phonePort) {
            const access = await mintPhoneTunnelAccess({
                dataDir, port: getPort(), phonePort: await phonePort.ensure(), allowTunnelFallback: ALLOW_TUNNEL_WIDE_FALLBACK,
            });
            if (access.scope === 'tunnel') {
                process.stderr.write(`[devices] phone port token unavailable (${access.fallbackReason ?? 'unknown'}); handed out a tunnel-wide token\n`);
            }
            return { url: access.url, token: access.token, expiresAt: new Date(access.expiresAtMs) };
        }
        const access = await nativeMintTunnelAccess({ dataDir, port: getPort() });
        return { url: access.url, token: access.token, expiresAt: new Date(access.expiresAtMs) };
    });
}

type DeviceMethods = Pick<ServiceImpl<typeof ServerService>,
    'createPairing' | 'deletePairing' | 'createDevice' | 'renewTunnelAccess' | 'listDevices' | 'deleteDevice'>;

/**
 * ServerService's device methods: pair phones by QR code (see device.proto).
 * Windows, secrets, the device list, SSH keys and Dev Tunnel tokens are
 * handled by auth-sdk's pairing module; this file maps them onto the RPCs and
 * builds the QR payload. `dispose` ends open pairing windows.
 */
export function createDeviceMethods(deps: DeviceServiceDeps): { methods: DeviceMethods; dispose(): void } {
    const mintTunnelAccess = deps.mintTunnelAccess ?? cliTunnelAccess(deps.dataDir, deps.getPort, deps.tunnelPhonePort);
    // Loaded now, so one-time SSH keys a crashed run left behind go at startup; a server
    // whose SDK addon can't pair still starts, and pairing calls report the load error.
    let loaded: Pairings | undefined;
    const pairings = (): Pairings => loaded ??= new Pairings({
        dataDir: deps.dataDir,
        authorizedKeysPath: deps.authorizedKeysPath ?? path.join(os.homedir(), '.ssh', 'authorized_keys'),
        hostKeyDir: deps.hostKeyDir ?? (process.platform === 'win32' ? path.join(process.env.ProgramData ?? 'C:\\ProgramData', 'ssh') : '/etc/ssh'),
        windowMs: deps.pairingWindowMs,
    });
    try { pairings(); } catch { /* reported on first pairing call */ }

    // The pairing port is up only while a window is open.
    const closeIdlePairingPort = () => {
        if (!loaded?.hasOpenWindows()) {void deps.pairingPort?.close();}
    };

    const toDevice = (d: PairedDevice): Device => create(DeviceSchema, {
        id: d.id, name: d.name, mode: TO_PROTO[d.mode],
        pairedAt: timestampFromDate(new Date(d.pairedAt)), lastSeenAt: timestampFromDate(new Date(d.lastSeenAt)),
    });

    const methods: DeviceMethods = {
        createPairing: req => rpc(async () => {
            const mode = FROM_PROTO[req.mode];
            if (!mode) {throw new ConnectError('mode is required', Code.InvalidArgument);}
            if (mode === 'ssh' && !req.sshHost.trim()) {throw new ConnectError('ssh_host is required', Code.InvalidArgument);}
            const server = deps.getServer();
            let connection: PairingPayload['connection'] = { case: undefined };
            if (mode === 'tailscale') {
                if (!deps.tailnet) {throw new ConnectError('Tailscale pairing is not available on this server', Code.FailedPrecondition);}
                let endpoint: { address: string; port: number };
                try {
                    endpoint = await deps.tailnet.ensureListening();
                } catch (err) {
                    throw new ConnectError(`${err instanceof Error ? err.message : String(err)}. Install Tailscale on this machine, sign in to the same tailnet as the phone, and try again.`, Code.FailedPrecondition);
                }
                connection = { case: 'tailscale', value: create(TailscalePairingSchema, { url: `http://${endpoint.address.includes(':') ? `[${endpoint.address}]` : endpoint.address}:${endpoint.port}` }) };
            } else if (mode === 'tunnel') {
                const access = await mintTunnelAccess();
                connection = { case: 'tunnel', value: create(TunnelPairingSchema, { url: access.url, token: access.token, tokenExpiresAt: timestampFromDate(access.expiresAt) }) };
            }
            const pairingPort = mode === 'ssh' && deps.pairingPort ? await deps.pairingPort.ensure() : 0;
            const window = pairings().open(mode, pairingPort || deps.getPort());
            if (window.ssh) {
                connection = { case: 'ssh', value: create(SshPairingSchema, {
                    host: req.sshHost.trim(), port: req.sshPort || 22, user: req.sshUser.trim() || os.userInfo().username,
                    hostKeyFingerprints: window.ssh.hostKeyFingerprints, bootstrapKey: window.ssh.bootstrapKey, remotePort: deps.getPort(),
                    pairingPort,
                }) };
            }
            const expiresAt = new Date(window.expiresAtMs);
            const payload = create(PairingPayloadSchema, {
                version: 1, serverName: server.name, serverIdentity: server.identity, pairingSecret: window.secret,
                expiresAt: timestampFromDate(expiresAt), connection,
            });
            return { pairingId: window.id, qrText: encodePairingQr(payload), expiresAt: timestampFromDate(expiresAt) };
        }),

        deletePairing(req) {
            loaded?.close(req.pairingId);
            closeIdlePairingPort();
            return {};
        },

        createDevice: req => rpc(async () => {
            const mode = pairings().peek(req.pairingSecret);
            const access = mode === 'tunnel' ? await mintTunnelAccess() : undefined;
            const { device, deviceSecret } = pairings().claim(req.pairingSecret, req.name, mode === 'ssh' ? req.publicKey : undefined, deps.getPort());
            closeIdlePairingPort();
            return {
                device: toDevice(device), deviceSecret,
                tunnelToken: access?.token ?? '',
                tunnelTokenExpiresAt: access ? timestampFromDate(access.expiresAt) : undefined,
            };
        }),

        renewTunnelAccess: req => rpc(async () => {
            try {
                pairings().authenticate(req.deviceId, req.deviceSecret, 'tunnel');
            } catch {
                throw new ConnectError('unknown device', Code.PermissionDenied);
            }
            const access = await mintTunnelAccess();
            return { token: access.token, expiresAt: timestampFromDate(access.expiresAt), url: access.url };
        }),

        listDevices: () => rpc(() => ({ devices: pairings().list().map(toDevice) })),

        deleteDevice: req => rpc(() => {
            pairings().remove(req.id);
            return {};
        }),
    };
    deps.scheduler?.register({
        id: 'devices:pairing-sweep', when: { every: 60_000 }, enabled: () => loaded?.hasOpenWindows() ?? false,
        run: () => { loaded?.sweep(); closeIdlePairingPort(); },
    });
    return { methods, dispose: () => { loaded?.closeAll(); void deps.pairingPort?.close(); } };
}
