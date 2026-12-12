/**
 * DevTunnel host lifecycle (AC-03).
 *
 * Ports the host lifecycle of `scripts/coc-serve-loop.ps1` (`Start-DevTunnel`,
 * `Select-DevTunnelUrl`, `Stop-DevTunnel`/`Stop-ProcessTree`) into an
 * Electron-free TypeScript module so Vitest can drive the state machine under
 * plain Node. Once the active CoC server is healthy and the HTTP binding is
 * reconciled (AC-02), the {@link DevTunnelHostManager}:
 *
 *   1. Starts exactly one managed `devtunnel host <id>` child — asynchronously,
 *      so it never delays or replaces the local SPA.
 *   2. Captures stdout/stderr and waits up to `COC_DEVTUNNEL_URL_TIMEOUT` seconds
 *      (default 30s) for the public `*.devtunnels.ms` URL that maps to the
 *      configured HTTP port, then goes Online and exposes the URL.
 *   3. Serializes Start / Stop / Retry / reconnect transitions so a second host
 *      child can never exist.
 *   4. While enabled, any failure — an unexpected exit, a failed auto-start, a
 *      failed re-host, or a failed manual Start/Retry — reconnects with
 *      exponential backoff starting at 2s and capped at 2 minutes, with ±20%
 *      jitter, resetting the backoff after a successful Online transition, so a
 *      machine that was offline recovers on its own once the network is back.
 *      Retry cancels a pending backoff and attempts now; {@link
 *      DevTunnelHostManager.nudge} (wake from sleep, unlock) does the same, or
 *      probes liveness right away when Online. The binding step and the liveness
 *      probe are time-boxed so a hung `devtunnel` call can never stall the state
 *      machine. Stop and app quit cancel timers and terminate/reap the whole
 *      tunnel process tree. Every transition is logged.
 *   5. While Online, re-hosts the tunnel on a fixed interval (default 6 hours,
 *      overridable with `COC_DEVTUNNEL_RESTART_INTERVAL_HOURS`). Dev Tunnel host
 *      connections expire after long uptime — the child stays alive but stops
 *      serving — so this mirrors the shell serve-loop, which re-hosts the tunnel
 *      on every iteration. The restart is silent: no failure notification, just
 *      `online → starting → online`.
 *   6. While Online, when a liveness probe is supplied, asks the Dev Tunnels
 *      service every minute (default; `COC_DEVTUNNEL_LIVENESS_INTERVAL_SEC`
 *      overrides) how many hosts are connected. Two consecutive probes that
 *      report zero host connections mean the host silently dropped: the child is
 *      killed and the reconnect episode in (4) takes over. A probe that errors or
 *      cannot be parsed counts as unknown, never as a miss, so a flaky CLI call
 *      cannot tear down a working tunnel.
 *
 * The manager only ever owns the `devtunnel host` child — it holds no reference
 * to the CoC server handle, so stopping the tunnel or quitting Desktop can never
 * terminate an attached CoC server. This module imports nothing from `electron`.
 */

import { spawn, ChildProcess } from 'child_process';
import {
    DevTunnelCliRunner,
    DevTunnelConfigureResult,
    DevTunnelErrorCategory,
    defaultDevTunnelMessage,
    ensureDevTunnelHttpBinding,
    defaultDevTunnelCliRunner,
    resolveCliTimeoutMs,
    resolveDevTunnelCliPath,
} from './cli';

/** Default readiness timeout (seconds) matching `coc-serve-loop.ps1`. */
export const DEVTUNNEL_URL_TIMEOUT_DEFAULT_SEC = 30;
/** Exponential-backoff floor for reconnects (2s), per AC-03. */
export const DEVTUNNEL_BACKOFF_BASE_MS = 2_000;
/** Exponential-backoff ceiling for reconnects (2 minutes). */
export const DEVTUNNEL_BACKOFF_CAP_MS = 120_000;
/** Jitter applied to each backoff delay: ±20%. */
export const DEVTUNNEL_BACKOFF_JITTER = 0.2;
/** Default liveness-probe interval while Online: 60 seconds. */
export const DEVTUNNEL_LIVENESS_INTERVAL_DEFAULT_MS = 60_000;
/** Consecutive zero-host-connection probes that declare the host dropped. */
export const DEVTUNNEL_LIVENESS_MISS_THRESHOLD = 2;
/** Default periodic re-host interval while Online: 6 hours. */
export const DEVTUNNEL_RESTART_INTERVAL_DEFAULT_MS = 6 * 60 * 60 * 1_000;
/** Cap on captured host output kept in memory / surfaced as bounded detail. */
const MAX_OUTPUT_CHARS = 64 * 1024;
/** Cap on user-facing / persisted detail so nothing unbounded leaks (AC-04). */
const MAX_DETAIL_CHARS = 2_000;

/** The four externally observable tunnel states (mirrors the AC-01 menu row). */
export type DevTunnelHostStatus = 'off' | 'starting' | 'online' | 'failed';

/** A normalized, secret-free failure surfaced to the menu / notification (AC-04). */
export interface DevTunnelHostErrorInfo {
    category: DevTunnelErrorCategory;
    message: string;
    /** Bounded diagnostic text (never credentials/tokens/unbounded output). */
    detail?: string;
}

/** The immutable snapshot the caller renders in the Dev Tunnel menu. */
export interface DevTunnelHostState {
    status: DevTunnelHostStatus;
    /** Present only when `status === 'online'`. */
    publicUrl?: string;
    /** Present only when `status === 'failed'`. */
    error?: DevTunnelHostErrorInfo;
}

/**
 * Resolve the URL-readiness timeout in milliseconds. Reuses
 * `COC_DEVTUNNEL_URL_TIMEOUT` as a positive-integer seconds override (matching
 * the serve-loop), falling back to 30s for anything missing or malformed.
 */
export function resolveUrlTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
    const raw = env.COC_DEVTUNNEL_URL_TIMEOUT?.trim();
    if (raw && /^[1-9][0-9]*$/.test(raw)) {
        return Number(raw) * 1_000;
    }
    return DEVTUNNEL_URL_TIMEOUT_DEFAULT_SEC * 1_000;
}

/**
 * Resolve the periodic re-host interval in milliseconds.
 * `COC_DEVTUNNEL_RESTART_INTERVAL_HOURS` overrides it with a positive integer
 * number of hours; anything else — including `0` — falls back to the 6-hour
 * default. There is deliberately no off switch: a host left up indefinitely is
 * the failure mode this exists to prevent.
 */
export function resolveRestartIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
    const raw = env.COC_DEVTUNNEL_RESTART_INTERVAL_HOURS?.trim();
    if (raw && /^[1-9][0-9]*$/.test(raw)) {
        return Number(raw) * 60 * 60 * 1_000;
    }
    return DEVTUNNEL_RESTART_INTERVAL_DEFAULT_MS;
}

/**
 * Resolve the liveness-probe interval in milliseconds.
 * `COC_DEVTUNNEL_LIVENESS_INTERVAL_SEC` overrides it with a positive integer
 * number of seconds; anything else falls back to the 60-second default.
 */
export function resolveLivenessIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
    const raw = env.COC_DEVTUNNEL_LIVENESS_INTERVAL_SEC?.trim();
    if (raw && /^[1-9][0-9]*$/.test(raw)) {
        return Number(raw) * 1_000;
    }
    return DEVTUNNEL_LIVENESS_INTERVAL_DEFAULT_MS;
}

/**
 * The backoff delay (ms) for reconnect attempt `index` (0-based): 2s, 4s, 8s,
 * … doubling up to the 2-minute cap. `random` (a `[0, 1)` sample) applies ±20%
 * jitter so many machines recovering from one outage do not retry in lockstep;
 * `0.5` yields the exact un-jittered delay. The result never exceeds the cap.
 */
export function computeBackoffMs(index: number, random = 0.5): number {
    const safe = Number.isFinite(index) && index > 0 ? Math.min(Math.floor(index), 30) : 0;
    const raw = Math.min(DEVTUNNEL_BACKOFF_BASE_MS * 2 ** safe, DEVTUNNEL_BACKOFF_CAP_MS);
    const r = Number.isFinite(random) ? Math.min(Math.max(random, 0), 1) : 0.5;
    const jittered = raw * (1 - DEVTUNNEL_BACKOFF_JITTER + 2 * DEVTUNNEL_BACKOFF_JITTER * r);
    return Math.min(Math.round(jittered), DEVTUNNEL_BACKOFF_CAP_MS);
}

/**
 * Parse the number of connected hosts from `devtunnel show <id>` output — the
 * `Host connections : N` row, or a `"hostConnections"`/`"hostConnectionCount"`
 * JSON field. Returns `undefined` when no count is present.
 */
export function parseDevTunnelHostConnections(output: string): number | undefined {
    const match =
        /host\s*connections?\s*:\s*(\d+)/i.exec(output ?? '') ??
        /"hostConnections?(?:Count)?"\s*:\s*(\d+)/i.exec(output ?? '');
    return match ? Number(match[1]) : undefined;
}

/**
 * Default liveness probe: run `devtunnel show <id>` and return the connected
 * host count, or `undefined` when the CLI fails or the count is not reported.
 */
export async function probeDevTunnelHostConnections(
    cliPath: string,
    tunnelId: string,
    runner: DevTunnelCliRunner = defaultDevTunnelCliRunner,
): Promise<number | undefined> {
    try {
        const result = await runner(cliPath, ['show', tunnelId]);
        if (result.exitCode !== 0 || result.spawnError) {
            return undefined;
        }
        return parseDevTunnelHostConnections(`${result.stdout}\n${result.stderr}`);
    } catch {
        return undefined;
    }
}

/**
 * True when `url`'s port (or a host label like `…-4000-…`) matches `port`.
 * Ports `Test-DevTunnelUrlMatchesPort` from `coc-serve-loop.ps1`.
 */
export function devTunnelUrlMatchesPort(url: string, port: number): boolean {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return false;
    }
    if (parsed.port && Number(parsed.port) === port) {
        return true;
    }
    // devtunnel encodes the port into the host label, e.g. `myid-4000.devtunnels.ms`.
    return new RegExp(`(^|[-.])${port}([-.]|$)`).test(parsed.hostname);
}

/**
 * Extract the public tunnel URL for `port` from captured host output. Prefers a
 * `*.devtunnels.ms` URL whose port/label matches the active CoC port, falling
 * back to the first such URL. Returns `undefined` when none is present yet.
 * Ports `Select-DevTunnelUrl` from `coc-serve-loop.ps1`.
 *
 * `devtunnel host` prints the same address in two shapes —
 * `https://<code>.<cluster>.devtunnels.ms:<port>` and
 * `https://<code>-<port>.<cluster>.devtunnels.ms` — plus an `-inspect` variant.
 * The result is always the canonical `<code>-<port>` form (see
 * {@link canonicalDevTunnelPublicUrl}), so the copied URL never flips between
 * shapes from one run to the next.
 */
export function selectDevTunnelUrl(text: string, port: number): string | undefined {
    if (!text) {
        return undefined;
    }
    const matches = text.match(/https:\/\/[^\s,]+devtunnels\.ms[^\s,]*/g);
    if (!matches || matches.length === 0) {
        return undefined;
    }
    const urls = matches.map((raw) => raw.replace(/[.;)\]]+$/, ''));
    const parsed = urls.map((raw) => ({ raw, parts: parseDevTunnelPublicUrl(raw) }));
    const forPort = parsed.find((c) => c.parts?.port === port);
    if (forPort?.parts) {
        return formatDevTunnelPublicUrl(forPort.parts);
    }
    return urls.find((candidate) => devTunnelUrlMatchesPort(candidate, port)) ?? urls[0];
}

/**
 * The DevTunnels host suffix every public URL ends with. The label before it is
 * the service-assigned cluster (region), e.g. `usw2` in
 * `k0n84s8w-4000.usw2.devtunnels.ms`.
 */
const DEVTUNNELS_HOST_SUFFIX = '.devtunnels.ms';
/** A single DNS label: the shape a cluster (region) id is allowed to take. */
const CLUSTER_LABEL_RE = /^[a-z0-9]([a-z0-9-]{0,20}[a-z0-9])?$/;
/** The service-assigned tunnel code label — as long as a DNS label may be. */
const TUNNEL_CODE_LABEL_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * The parts of a persistent tunnel's public web-forwarding URL.
 *
 * Microsoft Dev Tunnels never puts the tunnel ID you choose (`devtunnel create
 * <id>`) into the URL: the host label is a service-assigned code, e.g.
 * `devtunnel create box-coc` → `https://k0n84s8w-4000.usw2.devtunnels.ms`. The
 * code belongs to the persistent tunnel, so the URL stays the same for as long
 * as the tunnel exists and the port does not change. That is why the URL is
 * cached once it has been seen, instead of rebuilt from the tunnel ID.
 */
export interface DevTunnelPublicUrlParts {
    /** Service-assigned tunnel code (the host label before `-<port>`). */
    code: string;
    /** The forwarded HTTP port. */
    port: number;
    /** Service-assigned cluster (region), e.g. `usw2`. */
    cluster: string;
}

function isValidPort(port: unknown): port is number {
    return Number.isInteger(port) && (port as number) > 0 && (port as number) <= 65535;
}

/**
 * Parse a Dev Tunnels web-forwarding URL in either shape the CLI prints —
 * `https://<code>-<port>.<cluster>.devtunnels.ms[/…]` or
 * `https://<code>.<cluster>.devtunnels.ms:<port>` — into its parts. Returns
 * `undefined` for anything else, including the `-inspect` URL, a clusterless
 * host, or a non-devtunnels URL.
 */
export function parseDevTunnelPublicUrl(url: string): DevTunnelPublicUrlParts | undefined {
    let parsed: URL;
    try {
        parsed = new URL((url ?? '').trim());
    } catch {
        return undefined;
    }
    if (parsed.protocol !== 'https:') {
        return undefined;
    }
    const hostname = parsed.hostname.toLowerCase();
    if (!hostname.endsWith(DEVTUNNELS_HOST_SUFFIX)) {
        return undefined;
    }
    const labels = hostname.slice(0, -DEVTUNNELS_HOST_SUFFIX.length).split('.');
    if (labels.length !== 2) {
        return undefined;
    }
    const [label, cluster] = labels;
    if (!CLUSTER_LABEL_RE.test(cluster)) {
        return undefined;
    }
    const labelled = /^(.+)-(\d{1,5})$/.exec(label);
    if (labelled) {
        const port = Number(labelled[2]);
        if (!TUNNEL_CODE_LABEL_RE.test(labelled[1]) || !isValidPort(port)) {
            return undefined;
        }
        return { code: labelled[1], port, cluster };
    }
    const port = parsed.port ? Number(parsed.port) : NaN;
    if (!TUNNEL_CODE_LABEL_RE.test(label) || /-inspect$/.test(label) || !isValidPort(port)) {
        return undefined;
    }
    return { code: label, port, cluster };
}

/** Format parts as the canonical `https://<code>-<port>.<cluster>.devtunnels.ms`. */
export function formatDevTunnelPublicUrl(parts: DevTunnelPublicUrlParts): string {
    return `https://${parts.code}-${parts.port}.${parts.cluster}${DEVTUNNELS_HOST_SUFFIX}`;
}

/**
 * Normalize a Dev Tunnels URL to the canonical `<code>-<port>` form, or return
 * `undefined` when it is not a recognizable web-forwarding URL.
 */
export function canonicalDevTunnelPublicUrl(url: string): string | undefined {
    const parts = parseDevTunnelPublicUrl(url);
    return parts ? formatDevTunnelPublicUrl(parts) : undefined;
}

/**
 * The stable public URL for the persistent tunnel on `port`, from a URL the
 * tunnel reported earlier (cached in `desktop-devtunnel.json`). The tunnel code
 * and cluster come from the cached URL; only the port is swapped, because a
 * Dev Tunnels URL is `<code>-<port>`. Returns `undefined` when nothing usable is
 * cached, so a caller never shows a half-formed address. When `port` is omitted
 * the cached URL's own port is kept.
 */
export function deriveDevTunnelPublicUrl(params: {
    knownUrl?: string;
    port?: number;
}): string | undefined {
    const parts = params.knownUrl ? parseDevTunnelPublicUrl(params.knownUrl) : undefined;
    if (!parts) {
        return undefined;
    }
    if (params.port === undefined) {
        return formatDevTunnelPublicUrl(parts);
    }
    if (!isValidPort(params.port)) {
        return undefined;
    }
    return formatDevTunnelPublicUrl({ ...parts, port: params.port });
}

/**
 * Ask the Dev Tunnels service for the persistent tunnel's public URL on `port`
 * without hosting anything: `devtunnel port list <id>` reports each port's URI.
 * Lets Copy Public URL work before the tunnel has ever been seen Online on this
 * machine. Returns the canonical URL, or `undefined` when the CLI fails or the
 * output carries no URL for that port.
 */
export async function readDevTunnelPublicUrl(options: {
    tunnelId: string;
    port: number;
    cliPath?: string;
    runner?: DevTunnelCliRunner;
}): Promise<string | undefined> {
    const cliPath = options.cliPath ?? resolveDevTunnelCliPath();
    if (!cliPath) {
        return undefined;
    }
    try {
        const result = await (options.runner ?? defaultDevTunnelCliRunner)(cliPath, ['port', 'list', options.tunnelId]);
        if (result.exitCode !== 0 || result.spawnError) {
            return undefined;
        }
        const urls = `${result.stdout}\n${result.stderr}`.match(/https:\/\/[^\s,"]+devtunnels\.ms[^\s,"]*/g) ?? [];
        for (const raw of urls) {
            const parts = parseDevTunnelPublicUrl(raw.replace(/[.;)\]]+$/, ''));
            if (parts && parts.port === options.port) {
                return formatDevTunnelPublicUrl(parts);
            }
        }
        return undefined;
    } catch {
        return undefined;
    }
}

function boundedDetail(text: string): string | undefined {
    const trimmed = (text ?? '').trim();
    if (!trimmed) {
        return undefined;
    }
    return trimmed.length > MAX_DETAIL_CHARS ? `${trimmed.slice(0, MAX_DETAIL_CHARS)}…` : trimmed;
}

/**
 * A spawned `devtunnel host` process, abstracted so tests can drive it without a
 * real CLI. The default ({@link defaultDevTunnelHostSpawner}) wraps
 * `child_process.spawn`; tests inject a fake they can emit output/exit on.
 */
export interface DevTunnelHostProcess {
    /** OS pid (for tree-kill); `undefined` when the spawn produced no process. */
    readonly pid: number | undefined;
    /** Register a listener for merged stdout+stderr text chunks. */
    onOutput(listener: (chunk: string) => void): void;
    /** Register the (fire-once) exit listener. */
    onExit(listener: (code: number | null, signal: string | null) => void): void;
    /** Best-effort terminate the process and its whole tree. */
    kill(): void;
}

/** Spawns a managed `devtunnel host <id>` child. */
export type DevTunnelHostSpawner = (cliPath: string, tunnelId: string) => DevTunnelHostProcess;

/**
 * Kill a child and its whole process tree. On Windows the only supported host
 * platform this shells `taskkill /T /F` (the equivalent of `Stop-ProcessTree`'s
 * CIM walk); elsewhere it falls back to `SIGKILL` so tests off Windows still reap
 * the fake.
 */
export function killProcessTree(
    target: { pid?: number; kill: (signal?: NodeJS.Signals) => void },
    deps: { platform?: NodeJS.Platform; spawn?: typeof spawn } = {},
): void {
    const platform = deps.platform ?? process.platform;
    if (platform === 'win32' && target.pid) {
        const spawnFn = deps.spawn ?? spawn;
        try {
            const killer = spawnFn('taskkill', ['/pid', String(target.pid), '/T', '/F'], { windowsHide: true });
            killer.on?.('error', () => { /* best-effort */ });
        } catch {
            /* best-effort */
        }
        return;
    }
    try {
        target.kill('SIGKILL');
    } catch {
        /* best-effort */
    }
}

/** Default spawner: `devtunnel host <id>` with merged output and tree-kill. */
export function defaultDevTunnelHostSpawner(cliPath: string, tunnelId: string): DevTunnelHostProcess {
    const child: ChildProcess = spawn(cliPath, ['host', tunnelId], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    return {
        get pid() {
            return child.pid;
        },
        onOutput(listener) {
            child.stdout?.on('data', (d: Buffer) => listener(d.toString()));
            child.stderr?.on('data', (d: Buffer) => listener(d.toString()));
        },
        onExit(listener) {
            child.once('exit', (code, signal) => listener(code, signal));
        },
        kill() {
            killProcessTree(child);
        },
    };
}

/** The reason an attempt was initiated — governs notification vs. modal UX (AC-04). */
type AttemptTrigger = 'manual' | 'launch' | 'reconnect' | 'restart';

/** Injectable seams for {@link DevTunnelHostManager}. */
export interface DevTunnelHostManagerDeps {
    /** AC-02 gate: reconcile the HTTP binding and return `{ ok, port }`. */
    ensureBinding?: (opts: { tunnelId: string; port: number }) => Promise<DevTunnelConfigureResult>;
    /** Resolve the `devtunnel` executable used to host. */
    resolveCliPath?: () => string | undefined;
    /** Spawn the managed `devtunnel host` child. */
    spawn?: DevTunnelHostSpawner;
    /** Fired on every observable state transition (menu/status wiring). */
    onStateChange?: (state: DevTunnelHostState) => void;
    /** Fired once per auto-failure episode (single Windows notification, AC-04). */
    onFailureNotification?: (error: DevTunnelHostErrorInfo) => void;
    /** Override the URL-readiness timeout (else `resolveUrlTimeoutMs(env)`). */
    urlTimeoutMs?: number;
    /** Override the periodic re-host interval (else `resolveRestartIntervalMs(env)`). */
    restartIntervalMs?: number;
    /**
     * Liveness probe: the number of hosts the service sees connected to the
     * tunnel, or `undefined` when unknown. Omitted → no liveness checks.
     */
    probeHostConnections?: (opts: { cliPath: string; tunnelId: string }) => Promise<number | undefined>;
    /** Override the liveness-probe interval (else `resolveLivenessIntervalMs(env)`). */
    livenessIntervalMs?: number;
    /** Time box for one liveness probe (else `resolveCliTimeoutMs(env)`). */
    probeTimeoutMs?: number;
    /** Time box for the binding reconcile (else 4 × `resolveCliTimeoutMs(env)`). */
    bindingTimeoutMs?: number;
    /** `[0, 1)` sampler for backoff jitter (defaults to `Math.random`). */
    random?: () => number;
    env?: NodeJS.ProcessEnv;
    setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
    clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
    /** Bounded diagnostic sink (defaults to the desktop process stderr). */
    log?: (message: string) => void;
}

type Timer = ReturnType<typeof setTimeout>;

function statesEqual(a: DevTunnelHostState, b: DevTunnelHostState): boolean {
    return (
        a.status === b.status &&
        a.publicUrl === b.publicUrl &&
        a.error?.category === b.error?.category &&
        a.error?.message === b.error?.message &&
        a.error?.detail === b.error?.detail
    );
}

/**
 * Owns the single managed `devtunnel host` child and its state machine. All
 * transitions funnel through the `_phase` guard so a duplicate host process can
 * never exist; the manager never references the CoC server, so stopping/quitting
 * cannot terminate an attached server.
 */
export class DevTunnelHostManager {
    private readonly _ensureBinding: NonNullable<DevTunnelHostManagerDeps['ensureBinding']>;
    private readonly _resolveCliPath: () => string | undefined;
    private readonly _spawn: DevTunnelHostSpawner;
    private readonly _onStateChange?: (state: DevTunnelHostState) => void;
    private readonly _onFailureNotification?: (error: DevTunnelHostErrorInfo) => void;
    private readonly _urlTimeoutMs: number;
    private readonly _restartIntervalMs: number;
    private readonly _probeHostConnections?: NonNullable<DevTunnelHostManagerDeps['probeHostConnections']>;
    private readonly _livenessIntervalMs: number;
    private readonly _probeTimeoutMs: number;
    private readonly _bindingTimeoutMs: number;
    private readonly _random: () => number;
    private readonly _setTimer: (fn: () => void, ms: number) => Timer;
    private readonly _clearTimer: (timer: Timer) => void;
    private readonly _log: (message: string) => void;

    /** Whether we intend a host to be running. Stop/quit set this to `stopped`. */
    private _desired: 'running' | 'stopped' = 'stopped';
    private _phase: 'idle' | 'starting' | 'awaiting-url' | 'online' = 'idle';
    private _state: DevTunnelHostState = { status: 'off' };
    private _tunnelId = '';
    private _port = 0;

    private _child: DevTunnelHostProcess | undefined;
    private _outputBuffer = '';
    private _attemptTrigger: AttemptTrigger = 'manual';
    private _attemptPort = 0;
    private _urlTimer: Timer | undefined;
    private _backoffTimer: Timer | undefined;
    private _restartTimer: Timer | undefined;
    private _livenessTimer: Timer | undefined;
    private _livenessMisses = 0;
    private _probeInFlight = false;
    /** Bumped whenever an in-flight attempt must be abandoned (stop/reconfigure/timeout). */
    private _attemptSeq = 0;
    private _cliPath = '';
    private _settleResolve: ((state: DevTunnelHostState) => void) | undefined;

    /** True while inside an auto-reconnect episode (post-online unexpected exit). */
    private _episodeActive = false;
    private _reconnectAttempts = 0;

    constructor(deps: DevTunnelHostManagerDeps = {}) {
        this._ensureBinding = deps.ensureBinding ?? ((opts) => ensureDevTunnelHttpBinding(opts));
        this._resolveCliPath = deps.resolveCliPath ?? (() => resolveDevTunnelCliPath());
        this._spawn = deps.spawn ?? defaultDevTunnelHostSpawner;
        this._onStateChange = deps.onStateChange;
        this._onFailureNotification = deps.onFailureNotification;
        this._urlTimeoutMs = deps.urlTimeoutMs ?? resolveUrlTimeoutMs(deps.env);
        this._restartIntervalMs = deps.restartIntervalMs ?? resolveRestartIntervalMs(deps.env);
        this._probeHostConnections = deps.probeHostConnections;
        this._livenessIntervalMs = deps.livenessIntervalMs ?? resolveLivenessIntervalMs(deps.env);
        this._probeTimeoutMs = deps.probeTimeoutMs ?? resolveCliTimeoutMs(deps.env);
        this._bindingTimeoutMs = deps.bindingTimeoutMs ?? 4 * resolveCliTimeoutMs(deps.env);
        this._random = deps.random ?? Math.random;
        this._setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
        this._clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t));
        this._log = deps.log ?? ((message) => process.stderr.write(`${message}\n`));
    }

    /** The current observable state (menu renders from this). */
    get state(): DevTunnelHostState {
        return { ...this._state, error: this._state.error ? { ...this._state.error } : undefined };
    }

    /**
     * Start (or replace) the managed tunnel for `tunnelId` on the active CoC
     * `port`. `trigger: 'launch'` marks an app-initiated auto-start (failure →
     * one notification); the default `'manual'` marks a user Start (failure → the
     * caller shows a modal from the returned state). A fresh Start ends any prior
     * reconnect episode and resets the backoff.
     */
    async start(
        params: { tunnelId: string; port: number },
        opts: { trigger?: 'manual' | 'launch' } = {},
    ): Promise<DevTunnelHostState> {
        this._tunnelId = params.tunnelId;
        this._port = params.port;
        this._desired = 'running';
        this._endEpisode();
        this._clearBackoffTimer();
        // `_beginAttempt` clears `_restartTimer` — but only when it really starts an
        // attempt, so a duplicate Start while Online keeps its pending restart.
        return this._beginAttempt(opts.trigger ?? 'manual');
    }

    /**
     * Retry now: cancel any pending backoff and attempt immediately. Does not
     * change the enabled state. If a reconnect episode is active the escalating
     * backoff resumes on the next failure; otherwise it behaves as a manual retry.
     */
    async retry(): Promise<DevTunnelHostState> {
        this._clearBackoffTimer();
        this._desired = 'running';
        // `_beginAttempt` clears `_restartTimer` when it starts an attempt.
        return this._beginAttempt('manual');
    }

    /**
     * Saving a different tunnel ID while enabled stops the old host and starts the
     * newly configured tunnel (AC-01). When disabled it just records the new id.
     */
    async reconfigure(params: { tunnelId: string; port?: number }): Promise<DevTunnelHostState> {
        const wasRunning = this._desired === 'running';
        this._attemptSeq += 1;
        this._teardownChild();
        this._clearBackoffTimer();
        this._clearRestartTimer();
        this._endEpisode();
        this._reconnectAttempts = 0;
        this._tunnelId = params.tunnelId;
        if (params.port !== undefined) {
            this._port = params.port;
        }
        // Release any caller awaiting the torn-down attempt before starting fresh.
        this._resolveSettle();
        if (wasRunning) {
            return this._beginAttempt('manual');
        }
        this._emitOff();
        return this.state;
    }

    /**
     * Stop the managed tunnel and persist the intent to stay off: cancel timers,
     * end any reconnect episode, and terminate/reap the whole host process tree.
     * The CoC server is never touched (the manager holds no server reference).
     */
    async stop(): Promise<DevTunnelHostState> {
        this._desired = 'stopped';
        this._attemptSeq += 1;
        this._endEpisode();
        this._clearBackoffTimer();
        this._clearRestartTimer();
        this._teardownChild();
        this._reconnectAttempts = 0;
        this._emitOff();
        this._resolveSettle();
        return this.state;
    }

    /**
     * Quit cleanup: identical teardown to {@link stop} but the caller does not
     * persist `enabled: false`, so the next launch can auto-start. Cancels timers
     * and reaps the host process tree; never touches the CoC server.
     */
    dispose(): void {
        this._desired = 'stopped';
        this._attemptSeq += 1;
        this._endEpisode();
        this._clearBackoffTimer();
        this._clearRestartTimer();
        this._teardownChild();
        this._reconnectAttempts = 0;
        this._phase = 'idle';
        this._resolveSettle();
    }

    /**
     * Something suggests the connection may have changed (wake from sleep,
     * screen unlock). While enabled: when Online, probe liveness now; when
     * failed or waiting on a backoff, attempt now with a fresh backoff. An
     * attempt already in flight is left alone. Never notifies.
     */
    nudge(reason: string): void {
        if (!this._wantsRunning()) {
            return;
        }
        if (this._phase === 'online') {
            this._log(`[devtunnel] ${reason}: checking the host connection now`);
            this._clearLivenessTimer();
            void this._onLivenessDue();
            return;
        }
        if (this._phase !== 'idle') {
            return;
        }
        this._log(`[devtunnel] ${reason}: reconnecting now`);
        this._clearBackoffTimer();
        this._episodeActive = true;
        this._reconnectAttempts = 0;
        void this._beginAttempt('reconnect');
    }

    // ── Internal state machine ──────────────────────────────────────────────

    private _beginAttempt(trigger: AttemptTrigger): Promise<DevTunnelHostState> {
        // Duplicate-start prevention: only ever one attempt / host child in flight.
        // Guarding the clear on `idle` matters: a duplicate Start while Online is a
        // no-op and must not silently drop the pending periodic restart.
        if (this._phase !== 'idle') {
            return Promise.resolve(this.state);
        }
        this._clearRestartTimer();
        return this._attempt(trigger);
    }

    private async _attempt(trigger: AttemptTrigger): Promise<DevTunnelHostState> {
        const seq = ++this._attemptSeq;
        this._phase = 'starting';
        this._attemptTrigger = trigger;
        this._log(`[devtunnel] ${trigger} attempt for "${this._tunnelId}" on port ${this._port}`);
        this._emitStarting();

        // 1) Reconcile the HTTP binding (AC-02), time-boxed so a hung CLI call can
        //    never leave the attempt stuck in Starting. A failed/ambiguous binding
        //    never starts `devtunnel host`.
        const binding = await this._withTimeout<DevTunnelConfigureResult>(
            this._ensureBinding({ tunnelId: this._tunnelId, port: this._port }),
            this._bindingTimeoutMs,
            {
                ok: false,
                category: 'reconcile-failed',
                message: `Configuring the dev tunnel timed out after ${Math.round(this._bindingTimeoutMs / 1_000)}s.`,
            },
        );
        if (seq !== this._attemptSeq) {
            // Stop / reconfigure / a newer attempt took over while we waited.
            return this.state;
        }
        if (this._desired === 'stopped') {
            return this._abortToOff();
        }
        if (!binding.ok) {
            return this._failAttempt({ category: binding.category, message: binding.message, detail: binding.detail });
        }

        // 2) Resolve the CLI used to host (folds into cli-missing if it vanished).
        //    Synchronous, so the stop check after the binding await still holds.
        const cliPath = this._resolveCliPath();
        if (!cliPath) {
            return this._failAttempt({ category: 'cli-missing', message: defaultDevTunnelMessage('cli-missing') });
        }

        // 3) Spawn exactly one managed host child.
        let child: DevTunnelHostProcess;
        try {
            child = this._spawn(cliPath, this._tunnelId);
        } catch (err) {
            return this._failAttempt({
                category: 'unexpected-exit',
                message: defaultDevTunnelMessage('unexpected-exit'),
                detail: boundedDetail(String((err as Error)?.message ?? err)),
            });
        }

        this._child = child;
        this._cliPath = cliPath;
        this._attemptPort = binding.port;
        this._outputBuffer = '';
        this._phase = 'awaiting-url';
        const settled = new Promise<DevTunnelHostState>((resolve) => {
            this._settleResolve = resolve;
        });
        child.onOutput((chunk) => this._onOutput(child, chunk));
        child.onExit((code, signal) => this._onExit(child, code, signal));
        // 4) Bounded wait for the public URL, then Online.
        this._urlTimer = this._setTimer(() => this._onUrlTimeout(child), this._urlTimeoutMs);
        return settled;
    }

    private _onOutput(child: DevTunnelHostProcess, chunk: string): void {
        if (child !== this._child) {
            return;
        }
        this._outputBuffer = (this._outputBuffer + chunk).slice(-MAX_OUTPUT_CHARS);
        if (this._phase !== 'awaiting-url') {
            return;
        }
        const url = selectDevTunnelUrl(this._outputBuffer, this._attemptPort);
        if (url) {
            this._onUrlReady(url);
        }
    }

    private _onUrlReady(url: string): void {
        this._clearUrlTimer();
        this._phase = 'online';
        this._reconnectAttempts = 0;
        this._endEpisode();
        this._scheduleRestart();
        this._livenessMisses = 0;
        this._scheduleLiveness();
        this._emit({ status: 'online', publicUrl: url });
        this._resolveSettle();
    }

    private _onUrlTimeout(child: DevTunnelHostProcess): void {
        if (child !== this._child || this._phase !== 'awaiting-url') {
            return;
        }
        this._clearUrlTimer();
        const detail = boundedDetail(this._outputBuffer);
        // Kill the unproductive host child; detaching first makes its exit stale.
        this._teardownChild();
        this._failAttempt({ category: 'url-timeout', message: defaultDevTunnelMessage('url-timeout'), detail });
    }

    private _onExit(child: DevTunnelHostProcess, code: number | null, signal: string | null): void {
        if (child !== this._child) {
            // Stale exit from a child we already detached/killed.
            return;
        }
        this._log(`[devtunnel] host process exited (code=${code ?? 'null'} signal=${signal ?? 'null'})`);
        this._child = undefined;
        this._clearUrlTimer();
        this._clearRestartTimer();
        this._clearLivenessTimer();

        if (this._desired === 'stopped') {
            // Expected stop/quit — status was already set to off.
            this._phase = 'idle';
            return;
        }

        const detail = boundedDetail(this._outputBuffer || `exit code=${code ?? 'null'} signal=${signal ?? 'null'}`);
        if (this._phase === 'awaiting-url') {
            // Died before publishing a URL → this attempt failed.
            this._phase = 'idle';
            this._failAttempt({ category: 'unexpected-exit', message: defaultDevTunnelMessage('unexpected-exit'), detail });
            return;
        }
        if (this._phase === 'online') {
            // Established, then died → begin/continue the auto-reconnect episode.
            this._phase = 'idle';
            this._beginEpisodeReconnect({ category: 'unexpected-exit', message: defaultDevTunnelMessage('unexpected-exit'), detail });
            return;
        }
        this._phase = 'idle';
    }

    /** Settle a failed attempt, then decide notification vs. escalation. */
    private _failAttempt(error: DevTunnelHostErrorInfo): DevTunnelHostState {
        this._phase = 'idle';
        this._emit({ status: 'failed', error });
        const result = this.state;
        if (this._episodeActive) {
            // Within an ongoing auto-reconnect episode → keep escalating quietly.
            this._scheduleReconnect();
        } else if (this._attemptTrigger === 'restart') {
            // A periodic re-host that fails is the same "was working, now isn't"
            // case as a post-online exit: notify once, then keep retrying with
            // backoff rather than leaving a previously-Online tunnel stuck failed.
            this._openEpisode(error);
            this._scheduleReconnect();
        } else if (this._attemptTrigger === 'launch') {
            // App-initiated auto-start failure: notify once, then keep retrying with
            // backoff so a machine that launched offline recovers on its own.
            this._openEpisode(error);
            this._scheduleReconnect();
        } else {
            // Manual Start/Retry failure: the caller shows the error (modal) from
            // the returned state, so no notification — but the tunnel is still
            // enabled, so keep retrying quietly until it comes up or is stopped.
            this._episodeActive = true;
            this._reconnectAttempts = 0;
            this._scheduleReconnect();
        }
        this._resolveSettle();
        return result;
    }

    /** A post-online unexpected exit opens (or continues) the reconnect episode. */
    private _beginEpisodeReconnect(error: DevTunnelHostErrorInfo): void {
        this._emit({ status: 'failed', error });
        if (!this._episodeActive) {
            this._openEpisode(error);
        }
        this._scheduleReconnect();
    }

    /** Open a reconnect episode: reset the backoff and notify exactly once. */
    private _openEpisode(error: DevTunnelHostErrorInfo): void {
        this._episodeActive = true;
        this._reconnectAttempts = 0;
        this._fireFailureNotification(error);
    }

    /** Read the current run intent without control-flow narrowing (it mutates). */
    private _wantsRunning(): boolean {
        return this._desired === 'running';
    }

    private _scheduleReconnect(): void {
        if (!this._wantsRunning() || this._backoffTimer) {
            return;
        }
        const delay = computeBackoffMs(this._reconnectAttempts, this._random());
        this._reconnectAttempts += 1;
        this._log(`[devtunnel] reconnect attempt ${this._reconnectAttempts} in ${Math.round(delay / 1_000)}s`);
        this._backoffTimer = this._setTimer(() => {
            this._backoffTimer = undefined;
            if (!this._wantsRunning()) {
                return;
            }
            void this._beginAttempt('reconnect');
        }, delay);
    }

    /**
     * (Re)arm the periodic re-host clock. Called on every Online transition, so
     * the interval is measured from the moment the tunnel actually came up.
     */
    private _scheduleRestart(): void {
        this._clearRestartTimer();
        this._restartTimer = this._setTimer(() => {
            this._restartTimer = undefined;
            this._onRestartDue();
        }, this._restartIntervalMs);
    }

    /**
     * Tear the aged host down and re-host from scratch — including the AC-02
     * binding reconcile, so a drifted port binding self-heals. Silent by design:
     * the observable sequence is `online → starting → online`. If we are no
     * longer Online the reconnect-backoff path already owns the situation, so we
     * skip without rescheduling.
     */
    private _onRestartDue(): void {
        if (this._phase !== 'online' || !this._wantsRunning()) {
            return;
        }
        // Detach-then-kill: the resulting exit is stale, so it opens no episode.
        this._teardownChild();
        void this._beginAttempt('restart');
    }

    /** Arm the next liveness probe (only while Online, with a probe configured). */
    private _scheduleLiveness(): void {
        this._clearLivenessTimer();
        if (!this._probeHostConnections || this._phase !== 'online') {
            return;
        }
        this._livenessTimer = this._setTimer(() => {
            this._livenessTimer = undefined;
            void this._onLivenessDue();
        }, this._livenessIntervalMs);
    }

    /**
     * Ask the service whether a host is still connected. Two consecutive
     * zero-host answers mean the host silently dropped: kill it and hand off to
     * the reconnect episode. Unknown answers neither count nor reset.
     */
    private async _onLivenessDue(): Promise<void> {
        const child = this._child;
        if (!child || this._phase !== 'online' || !this._probeHostConnections || this._probeInFlight) {
            return;
        }
        let hosts: number | undefined;
        this._probeInFlight = true;
        try {
            // Time-boxed: a hung probe counts as unknown instead of ending the checks.
            hosts = await this._withTimeout(
                this._probeHostConnections({ cliPath: this._cliPath, tunnelId: this._tunnelId }),
                this._probeTimeoutMs,
                undefined,
            );
        } catch {
            hosts = undefined;
        } finally {
            this._probeInFlight = false;
        }
        // The world may have moved on while the probe ran (stop, exit, restart).
        if (child !== this._child || this._phase !== 'online' || !this._wantsRunning()) {
            return;
        }
        if (hosts === 0) {
            this._livenessMisses += 1;
        } else if (hosts !== undefined) {
            this._livenessMisses = 0;
        }
        if (this._livenessMisses < DEVTUNNEL_LIVENESS_MISS_THRESHOLD) {
            this._scheduleLiveness();
            return;
        }
        this._log(`[devtunnel] host for "${this._tunnelId}" shows no service connection; reconnecting`);
        this._livenessMisses = 0;
        this._clearRestartTimer();
        // Detach-then-kill: the resulting exit is stale and opens no second episode.
        this._teardownChild();
        this._beginEpisodeReconnect({
            category: 'host-disconnected',
            message: defaultDevTunnelMessage('host-disconnected'),
        });
    }

    /** Resolve with `promise`, or with `fallback` once `ms` elapses first. */
    private _withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            let done = false;
            const timer = this._setTimer(() => {
                if (!done) {
                    done = true;
                    this._log(`[devtunnel] devtunnel call timed out after ${Math.round(ms / 1_000)}s`);
                    resolve(fallback);
                }
            }, ms);
            promise.then(
                (value) => {
                    if (!done) {
                        done = true;
                        this._clearTimer(timer);
                        resolve(value);
                    }
                },
                (err) => {
                    if (!done) {
                        done = true;
                        this._clearTimer(timer);
                        reject(err);
                    }
                },
            );
        });
    }

    private _fireFailureNotification(error: DevTunnelHostErrorInfo): void {
        try {
            this._onFailureNotification?.(error);
        } catch (err) {
            this._log(`[devtunnel] failure-notification handler threw: ${(err as Error)?.message ?? err}`);
        }
    }

    private _abortToOff(): DevTunnelHostState {
        this._teardownChild();
        this._emitOff();
        this._resolveSettle();
        return this.state;
    }

    private _teardownChild(): void {
        this._clearUrlTimer();
        this._clearLivenessTimer();
        const child = this._child;
        this._child = undefined;
        this._phase = 'idle';
        if (child) {
            try {
                child.kill();
            } catch {
                /* best-effort */
            }
        }
    }

    private _endEpisode(): void {
        this._episodeActive = false;
    }

    private _clearUrlTimer(): void {
        if (this._urlTimer) {
            this._clearTimer(this._urlTimer);
            this._urlTimer = undefined;
        }
    }

    private _clearBackoffTimer(): void {
        if (this._backoffTimer) {
            this._clearTimer(this._backoffTimer);
            this._backoffTimer = undefined;
        }
    }

    private _clearLivenessTimer(): void {
        if (this._livenessTimer) {
            this._clearTimer(this._livenessTimer);
            this._livenessTimer = undefined;
        }
    }

    private _clearRestartTimer(): void {
        if (this._restartTimer) {
            this._clearTimer(this._restartTimer);
            this._restartTimer = undefined;
        }
    }

    private _resolveSettle(): void {
        const resolve = this._settleResolve;
        this._settleResolve = undefined;
        resolve?.(this.state);
    }

    private _emitStarting(): void {
        this._emit({ status: 'starting' });
    }

    private _emitOff(): void {
        this._emit({ status: 'off' });
    }

    private _emit(next: DevTunnelHostState): void {
        const normalized: DevTunnelHostState = {
            status: next.status,
            publicUrl: next.status === 'online' ? next.publicUrl : undefined,
            error: next.status === 'failed' ? next.error : undefined,
        };
        if (statesEqual(this._state, normalized)) {
            return;
        }
        this._state = normalized;
        this._log(
            `[devtunnel] state: ${normalized.status}` +
            (normalized.publicUrl ? ` ${normalized.publicUrl}` : '') +
            (normalized.error ? ` (${normalized.error.category}: ${normalized.error.message})` : ''),
        );
        try {
            this._onStateChange?.(this.state);
        } catch (err) {
            this._log(`[devtunnel] state-change handler threw: ${(err as Error)?.message ?? err}`);
        }
    }
}

/** Convenience factory mirroring the other desktop modules' construction style. */
export function createDevTunnelHostManager(deps: DevTunnelHostManagerDeps = {}): DevTunnelHostManager {
    return new DevTunnelHostManager(deps);
}
