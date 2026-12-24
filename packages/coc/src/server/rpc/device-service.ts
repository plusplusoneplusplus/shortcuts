import * as os from 'os';
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type HandlerContext, type ServiceImpl } from '@connectrpc/connect';
import {
    DeviceSchema, PairingMode, PairingPayloadSchema, SshPairingSchema, TailscalePairingSchema, TunnelPairingSchema, encodePairingQr, type Device, type PairingPayload, type ServerService,
} from '@plusplusoneplusplus/coc-api';
import {
    PairingError, storeOwner, type PairedDevice, type PairingErrorKind, type PairingMode as NativeMode,
} from '@plusplusoneplusplus/coc-native';
import { createDevTunnelRuntime, type DevTunnelProfile, type DevTunnelPairingAdapters, type PairingStore } from '@plusplusoneplusplus/coc-native/devtunnel';
import type { FrontRegistration } from '../front-events';
import { fromPhone } from '../phone-gate';
import { FRONT_PAIRING_ADAPTERS, isFrontPairings } from './front-pairings';

/** A Dev Tunnel connect token for this server's tunnel. */
export interface TunnelAccess {
    url: string;
    token: string;
    expiresAt: Date;
}

export interface DeviceServiceDeps {
    dataDir: string;
    /** Tunnel configuration and pairing identity. Defaults to SHORTCUTS_PROFILE, then CoC. */
    profile?: DevTunnelProfile;
    /** JSON profile path; mutually exclusive with an explicit profile object. */
    profileFile?: string;
    /** Trusted host capabilities, never loaded from profile JSON. */
    pairingAdapters?: DevTunnelPairingAdapters;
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

/** Mint through the selected profile, preserving native-to-Connect error mapping. */
export function cliTunnelAccess(dataDir: string, getPort: () => number, phonePort?: { ensure(): Promise<number> }, profile?: DevTunnelProfile, pairingAdapters?: DevTunnelPairingAdapters): () => Promise<TunnelAccess> {
    const runtime = createDevTunnelRuntime({ profile, pairingAdapters, dataDir, getPort });
    return () => rpc(() => runtime.mintTunnelAccess(phonePort));
}

/** Managing phones is for the desktop: a leaked phone must not pair more phones or hide itself. */
function refusePhones(ctx: HandlerContext): void {
    if (fromPhone(ctx.requestHeader)) {throw new ConnectError('phones cannot call this', Code.PermissionDenied);}
}

/** What a pairing QR code says about this server, and the way in that it opened for the phone. */
export interface PairingDoor {
    serverName: string;
    serverIdentity: string;
    /** The server's own port. */
    port: number;
    /** SSH: the user this server runs as. */
    user?: string;
    /** SSH: the loopback port that serves only CreateDevice; 0 without one. */
    pairingPort?: number;
    /** Dev Tunnel: the loopback port phones reach; none when they reach the server's own. */
    phonePort?: number;
    /** Tailscale: where this server listens for phones. */
    url?: string;
    /** Tailscale: why the phone has no way in. */
    error?: string;
}

type PairingDoorDeps = Pick<DeviceServiceDeps, 'getServer' | 'getPort' | 'tailnet' | 'pairingPort' | 'tunnelPhonePort'>;

/** Opens the way in for a phone that pairs with `mode`. */
export async function openPairingDoor(deps: PairingDoorDeps, mode: NativeMode): Promise<PairingDoor> {
    const { name: serverName, identity: serverIdentity } = deps.getServer();
    const door = { serverName, serverIdentity, port: deps.getPort() };
    if (mode === 'ssh') {return { ...door, user: os.userInfo().username, pairingPort: await deps.pairingPort?.ensure() ?? 0 };}
    if (mode === 'tunnel') {return { ...door, phonePort: await deps.tunnelPhonePort?.ensure() };}
    if (!deps.tailnet) {return { ...door, error: 'Tailscale pairing is not available on this server' };}
    try {
        const { address, port } = await deps.tailnet.ensureListening();
        return { ...door, url: `http://${address.includes(':') ? `[${address}]` : address}:${port}` };
    } catch (err) {
        return { ...door, error: `${err instanceof Error ? err.message : String(err)}. Install Tailscale on this machine, sign in to the same tailnet as the phone, and try again.` };
    }
}

/** What `coc-server` needs of the ways in while it owns the pairings. */
export function pairingFrontRegistration(devices: PairingDoorDeps): FrontRegistration {
    return {
        events: {
            /** No pairing window is open in the front any more. Not awaited: the port ends its last requests first. */
            'pairing-idle': { fields: [], handle: () => { void devices.pairingPort?.close(); } },
        },
        queries: {
            'pairing-door': async ({ mode }) => mode === 'ssh' || mode === 'tailscale' || mode === 'tunnel' ? openPairingDoor(devices, mode) : undefined,
        },
    };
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
    const runtime = createDevTunnelRuntime({
        profile: deps.profile, profileFile: deps.profileFile,
        pairingAdapters: deps.pairingAdapters ?? (storeOwner('pairings') === 'server' ? FRONT_PAIRING_ADAPTERS : undefined),
        dataDir: deps.dataDir, getPort: deps.getPort,
    });
    const mintTunnelAccess = deps.mintTunnelAccess ?? (() => rpc(() => runtime.mintTunnelAccess(deps.tunnelPhonePort)));
    // Loaded now, so one-time SSH keys a crashed run left behind go at startup; a server
    // whose SDK addon can't pair still starts, and pairing calls report the load error.
    let loaded: PairingStore | undefined;
    const pairings = (): PairingStore => loaded ??= runtime.createPairings({
        authorizedKeysPath: deps.authorizedKeysPath,
        hostKeyDir: deps.hostKeyDir,
        windowMs: deps.pairingWindowMs,
    });
    try { pairings(); } catch { /* reported on first pairing call */ }

    // The pairing port is up only while a window is open.
    let windowsOpen = false;
    const closeIdlePairingPort = async () => {
        windowsOpen = await loaded?.hasOpenWindows() ?? false;
        // Not awaited: the port may be waiting for the request that ends the window.
        if (!windowsOpen) {void deps.pairingPort?.close();}
    };

    const toDevice = (d: PairedDevice): Device => create(DeviceSchema, {
        id: d.id, name: d.name, mode: TO_PROTO[d.mode],
        pairedAt: timestampFromDate(new Date(d.pairedAt)), lastSeenAt: timestampFromDate(new Date(d.lastSeenAt)),
    });

    const methods: DeviceMethods = {
        createPairing: (req, ctx) => rpc(async () => {
            refusePhones(ctx);
            const mode = FROM_PROTO[req.mode];
            if (!mode) {throw new ConnectError('mode is required', Code.InvalidArgument);}
            if (mode === 'ssh' && !req.sshHost.trim()) {throw new ConnectError('ssh_host is required', Code.InvalidArgument);}
            const door = await openPairingDoor(deps, mode);
            if (door.error !== undefined) {throw new ConnectError(door.error, Code.FailedPrecondition);}
            let connection: PairingPayload['connection'] = { case: undefined };
            if (mode === 'tailscale') {
                connection = { case: 'tailscale', value: create(TailscalePairingSchema, { url: door.url }) };
            } else if (mode === 'tunnel') {
                const access = await mintTunnelAccess();
                connection = { case: 'tunnel', value: create(TunnelPairingSchema, { url: access.url, token: access.token, tokenExpiresAt: timestampFromDate(access.expiresAt) }) };
            }
            const window = await pairings().open(mode, door.pairingPort || deps.getPort());
            windowsOpen = true;
            if (window.ssh) {
                connection = { case: 'ssh', value: create(SshPairingSchema, {
                    host: req.sshHost.trim(), port: req.sshPort || 22, user: req.sshUser.trim() || door.user,
                    hostKeyFingerprints: window.ssh.hostKeyFingerprints, bootstrapKey: window.ssh.bootstrapKey, remotePort: door.port,
                    pairingPort: door.pairingPort,
                }) };
            }
            const expiresAt = new Date(window.expiresAtMs);
            const payload = create(PairingPayloadSchema, {
                version: 1, serverName: door.serverName, serverIdentity: door.serverIdentity, pairingSecret: window.secret,
                expiresAt: timestampFromDate(expiresAt), connection,
            });
            return { pairingId: window.id, qrText: encodePairingQr(payload), expiresAt: timestampFromDate(expiresAt) };
        }),

        deletePairing: (req, ctx) => rpc(async () => {
            refusePhones(ctx);
            await loaded?.close(req.pairingId);
            await closeIdlePairingPort();
            return {};
        }),

        createDevice: req => rpc(async () => {
            const store = pairings();
            if (isFrontPairings(store)) {return store.phones.createDevice(req);}
            const mode = await store.peek(req.pairingSecret);
            const access = mode === 'tunnel' ? await mintTunnelAccess() : undefined;
            const { device, deviceSecret } = await store.claim(req.pairingSecret, req.name, mode === 'ssh' ? req.publicKey : undefined, deps.getPort());
            await closeIdlePairingPort();
            return {
                device: toDevice(device), deviceSecret,
                tunnelToken: access?.token ?? '',
                tunnelTokenExpiresAt: access ? timestampFromDate(access.expiresAt) : undefined,
            };
        }),

        renewTunnelAccess: req => rpc(async () => {
            const store = pairings();
            if (isFrontPairings(store)) {return store.phones.renewTunnelAccess(req);}
            try {
                await store.authenticate(req.deviceId, req.deviceSecret, 'tunnel');
            } catch (error) {
                if (!(error instanceof PairingError)) {throw error;}
                throw new ConnectError('unknown device', Code.PermissionDenied);
            }
            const access = await mintTunnelAccess();
            return { token: access.token, expiresAt: timestampFromDate(access.expiresAt), url: access.url };
        }),

        listDevices: (_req, ctx) => rpc(async () => {
            refusePhones(ctx);
            return { devices: (await pairings().list()).map(toDevice) };
        }),

        deleteDevice: (req, ctx) => rpc(async () => {
            refusePhones(ctx);
            await pairings().remove(req.id);
            return {};
        }),
    };
    deps.scheduler?.register({
        id: 'devices:pairing-sweep', when: { every: 60_000 }, enabled: () => windowsOpen,
        run: async () => { await loaded?.sweep(); await closeIdlePairingPort(); },
    });
    return { methods, dispose: () => { void loaded?.closeAll(); void deps.pairingPort?.close(); } };
}
