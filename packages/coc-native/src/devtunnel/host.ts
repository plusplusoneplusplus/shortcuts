/**
 * Node I/O bridge for the Rust HostManager. Rust owns run intent, generations,
 * state, URL readiness, deadlines, recovery and timer decisions. This bridge
 * only executes effects with injectable process, timer and observer seams.
 */
import {
    type DevTunnelCliRunner, type DevTunnelConfigureResult, type DevTunnelErrorCategory,
    defaultDevTunnelMessage, ensureDevTunnelHttpBinding, defaultDevTunnelCliRunner,
    resolveCliTimeoutMs, resolveDevTunnelCliPath,
} from './cli';
import { native } from './native';
import type {
    DevTunnelHostInput, DevTunnelHostEffect, DevTunnelHostState as NativeHostState,
} from '../native-bindings';

export const DEVTUNNEL_URL_TIMEOUT_DEFAULT_SEC = 30;
export const DEVTUNNEL_BACKOFF_BASE_MS = 2_000;
export const DEVTUNNEL_BACKOFF_CAP_MS = 120_000;
export const DEVTUNNEL_BACKOFF_JITTER = 0.2;
export const DEVTUNNEL_LIVENESS_INTERVAL_DEFAULT_MS = 60_000;
export const DEVTUNNEL_LIVENESS_MISS_THRESHOLD = 2;
export const DEVTUNNEL_RESTART_INTERVAL_DEFAULT_MS = 6 * 60 * 60 * 1_000;

export type DevTunnelHostStatus = 'off' | 'starting' | 'online' | 'failed';
export interface DevTunnelHostErrorInfo {
    category: DevTunnelErrorCategory;
    message: string;
    detail?: string;
}
export interface DevTunnelHostState {
    status: DevTunnelHostStatus;
    publicUrl?: string;
    error?: DevTunnelHostErrorInfo;
}

export function resolveUrlTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
    return native().resolveDevTunnelDurationMs('url-timeout', env.COC_DEVTUNNEL_URL_TIMEOUT);
}
export function resolveRestartIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
    return native().resolveDevTunnelDurationMs('restart-interval', env.COC_DEVTUNNEL_RESTART_INTERVAL_HOURS);
}
export function resolveLivenessIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
    return native().resolveDevTunnelDurationMs('liveness-interval', env.COC_DEVTUNNEL_LIVENESS_INTERVAL_SEC);
}
export function computeBackoffMs(index: number, random = 0.5): number {
    return native().computeDevTunnelBackoffMs(index, random);
}
export function parseDevTunnelHostConnections(output: string): number | undefined {
    return native().parseDevTunnelHostConnections(output ?? '') ?? undefined;
}
export async function probeDevTunnelHostConnections(
    cliPath: string, tunnelId: string, runner: DevTunnelCliRunner = defaultDevTunnelCliRunner,
): Promise<number | undefined> {
    try {
        const result = await runner(cliPath, ['show', tunnelId]);
        return result.exitCode !== 0 || result.spawnError
            ? undefined : parseDevTunnelHostConnections(`${result.stdout}\n${result.stderr}`);
    } catch {
        process.stderr.write('[devtunnel] host connection lookup failed; connection count is unknown\n');
        return undefined;
    }
}
export function devTunnelUrlMatchesPort(url: string, port: number): boolean {
    return native().devTunnelUrlMatchesPort(url, port);
}
export function selectDevTunnelUrl(text: string, port: number): string | undefined {
    return text ? native().selectDevTunnelUrl(text, port) ?? undefined : undefined;
}
export interface DevTunnelPublicUrlParts {
    code: string;
    port: number;
    cluster: string;
}
export function parseDevTunnelPublicUrl(url: string): DevTunnelPublicUrlParts | undefined {
    return native().parseDevTunnelPublicUrl(url ?? '') ?? undefined;
}
export function formatDevTunnelPublicUrl(parts: DevTunnelPublicUrlParts): string {
    return `https://${parts.code}-${parts.port}.${parts.cluster}.devtunnels.ms`;
}
export function canonicalDevTunnelPublicUrl(url: string): string | undefined {
    return native().canonicalDevTunnelPublicUrl(url ?? '') ?? undefined;
}
export function deriveDevTunnelPublicUrl(params: { knownUrl?: string; port?: number }): string | undefined {
    return native().deriveDevTunnelPublicUrl(params.knownUrl, params.port) ?? undefined;
}
export async function readDevTunnelPublicUrl(options: {
    tunnelId: string; port: number; cliPath?: string; runner?: DevTunnelCliRunner;
}): Promise<string | undefined> {
    const cliPath = options.cliPath ?? resolveDevTunnelCliPath();
    if (!cliPath) return undefined;
    try {
        const result = await (options.runner ?? defaultDevTunnelCliRunner)(cliPath, ['port', 'list', options.tunnelId]);
        return result.exitCode !== 0 || result.spawnError
            ? undefined : native().devTunnelPortListUrl(`${result.stdout}\n${result.stderr}`, options.port) ?? undefined;
    } catch {
        process.stderr.write('[devtunnel] public URL lookup failed; URL is unavailable\n');
        return undefined;
    }
}

export interface DevTunnelHostProcess {
    readonly pid: number | undefined;
    onOutput(listener: (chunk: string) => void): void;
    onExit(listener: (code: number | null, signal: string | null) => void): void;
    kill(): void;
}
export type DevTunnelHostSpawner = (cliPath: string, tunnelId: string) => DevTunnelHostProcess;

/** Hold early native events until the bridge registers its listeners. */
export function defaultDevTunnelHostSpawner(cliPath: string, tunnelId: string): DevTunnelHostProcess {
    const outputListeners: Array<(chunk: string) => void> = [];
    let exitListener: ((code: number | null, signal: string | null) => void) | undefined;
    const pendingOutput: string[] = [];
    let pendingExit: [number | null, string | null] | undefined;
    const host = new (native().NativeDevTunnelHost)(cliPath, ['host', tunnelId], event => {
        if (event.kind === 'output') {
            const chunk = event.data ?? '';
            if (outputListeners.length === 0) pendingOutput.push(chunk);
            for (const listener of outputListeners) listener(chunk);
        } else if (event.kind === 'exit') {
            const exit: [number | null, string | null] = [event.code ?? null, event.signal ?? null];
            if (exitListener) {
                const listener = exitListener;
                exitListener = undefined;
                listener(...exit);
            } else {
                pendingExit = exit;
            }
        }
    });
    return {
        get pid() { return host.pid; },
        onOutput(listener) {
            outputListeners.push(listener);
            for (const chunk of pendingOutput.splice(0)) listener(chunk);
        },
        onExit(listener) {
            if (pendingExit) {
                const exit = pendingExit;
                pendingExit = undefined;
                listener(...exit);
            } else {
                exitListener = listener;
            }
        },
        kill() { host.kill(); },
    };
}

export interface DevTunnelHostManagerDeps {
    ensureBinding?: (opts: { tunnelId: string; port: number }) => Promise<DevTunnelConfigureResult>;
    resolveCliPath?: () => string | undefined;
    spawn?: DevTunnelHostSpawner;
    onStateChange?: (state: DevTunnelHostState) => void;
    onFailureNotification?: (error: DevTunnelHostErrorInfo) => void;
    urlTimeoutMs?: number;
    restartIntervalMs?: number;
    probeHostConnections?: (opts: { cliPath: string; tunnelId: string }) => Promise<number | undefined>;
    livenessIntervalMs?: number;
    probeTimeoutMs?: number;
    bindingTimeoutMs?: number;
    random?: () => number;
    env?: NodeJS.ProcessEnv;
    setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
    clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
    log?: (message: string) => void;
}

function hostState(state: NativeHostState): DevTunnelHostState {
    const { status, publicUrl, error } = state;
    if (status !== 'off' && status !== 'starting' && status !== 'online' && status !== 'failed') {
        throw new Error(`Invalid native Dev Tunnel status: ${status}`);
    }
    // Rust emits the closed taxonomy shared with the CLI reconciler.
    return { status, publicUrl, error: error ? { ...error, category: error.category as DevTunnelErrorCategory } : undefined };
}

export class DevTunnelHostManager {
    private readonly core;
    private readonly setTimer;
    private readonly clearTimer;
    private readonly log;
    private readonly timers = new Map<string, { generation: number; handle: ReturnType<typeof setTimeout> }>();
    private readonly waiters = new Map<number, Array<(state: DevTunnelHostState) => void>>();
    private readonly effects: DevTunnelHostEffect[] = [];
    private draining = false;
    private child?: { generation: number; process: DevTunnelHostProcess; cliPath: string };

    constructor(private readonly deps: DevTunnelHostManagerDeps = {}) {
        this.core = new (native().NativeDevTunnelHostManager)({
            urlTimeoutMs: deps.urlTimeoutMs ?? resolveUrlTimeoutMs(deps.env),
            restartIntervalMs: deps.restartIntervalMs ?? resolveRestartIntervalMs(deps.env),
            livenessIntervalMs: deps.livenessIntervalMs ?? resolveLivenessIntervalMs(deps.env),
            probeTimeoutMs: deps.probeTimeoutMs ?? resolveCliTimeoutMs(deps.env),
            bindingTimeoutMs: deps.bindingTimeoutMs ?? 4 * resolveCliTimeoutMs(deps.env),
            probeEnabled: deps.probeHostConnections !== undefined,
        });
        this.setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
        this.clearTimer = deps.clearTimer ?? ((timer: ReturnType<typeof setTimeout>) => clearTimeout(timer));
        this.log = deps.log ?? ((message: string) => { process.stderr.write(`${message}\n`); });
    }

    get state(): DevTunnelHostState { return hostState(this.core.state); }

    start(params: { tunnelId: string; port: number }, opts: { trigger?: 'manual' | 'launch' } = {}): Promise<DevTunnelHostState> {
        return this.command({ kind: 'start', ...params, trigger: opts.trigger });
    }
    retry(): Promise<DevTunnelHostState> { return this.command({ kind: 'retry' }); }
    reconfigure(params: { tunnelId: string; port?: number }): Promise<DevTunnelHostState> {
        return this.command({ kind: 'reconfigure', ...params });
    }
    stop(): Promise<DevTunnelHostState> { return this.command({ kind: 'stop' }); }
    dispose(): void { this.send({ kind: 'dispose' }); }
    nudge(reason: string): void { this.send({ kind: 'nudge', text: reason }); }

    private command(input: DevTunnelHostInput): Promise<DevTunnelHostState> {
        const transition = this.core.dispatch({ ...input, random: this.deps.random?.() ?? Math.random() });
        const pending = transition.effects.some(effect => effect.kind === 'binding');
        const result = pending ? new Promise<DevTunnelHostState>(resolve => {
            const waiters = this.waiters.get(transition.generation) ?? [];
            waiters.push(resolve);
            this.waiters.set(transition.generation, waiters);
        }) : Promise.resolve(hostState(transition.state));
        this.enqueue(transition.effects);
        return result;
    }

    private send(input: DevTunnelHostInput): void {
        this.enqueue(this.core.dispatch({ ...input, random: this.deps.random?.() ?? Math.random() }).effects);
    }

    /** Observer callbacks can reenter. Queue effects and revoke stale I/O first. */
    private enqueue(effects: DevTunnelHostEffect[]): void {
        this.effects.push(...effects);
        if (this.draining) return;
        this.draining = true;
        try {
            while (this.effects.length) this.apply(this.effects.shift()!);
        } finally {
            this.draining = false;
        }
    }

    private apply(effect: DevTunnelHostEffect): void {
        const generation = effect.generation;
        switch (effect.kind) {
            case 'cancel': {
                const timer = this.timers.get(effect.timer!);
                if (timer?.generation === generation) {
                    this.clearTimer(timer.handle);
                    this.timers.delete(effect.timer!);
                }
                return;
            }
            case 'kill':
            case 'release': {
                if (this.child?.generation !== generation) return;
                const child = this.child;
                this.child = undefined;
                if (effect.kind === 'kill') {
                    try { child.process.kill(); }
                    catch (error) { this.log(`[devtunnel] host kill failed: ${String(error)}`); }
                }
                return;
            }
            case 'settle': {
                const waiters = this.waiters.get(generation);
                this.waiters.delete(generation);
                for (const resolve of waiters ?? []) resolve(hostState(effect.state!));
                return;
            }
            case 'log':
                this.log(effect.message!);
                return;
        }
        if (generation !== this.core.generation) return;
        switch (effect.kind) {
            case 'state':
            case 'notify':
                try {
                    const state = hostState(effect.state!);
                    if (effect.kind === 'state') this.deps.onStateChange?.(state);
                    else this.deps.onFailureNotification?.(state.error!);
                } catch (error) {
                    this.log(`[devtunnel] ${effect.kind === 'state' ? 'state-change' : 'failure-notification'} handler threw: ${error instanceof Error ? error.message : String(error)}`);
                }
                break;
            case 'arm': {
                const timer = effect.timer!;
                const old = this.timers.get(timer);
                if (old) this.clearTimer(old.handle);
                const handle = this.setTimer(() => {
                    if (this.timers.get(timer)?.handle !== handle) return;
                    this.timers.delete(timer);
                    this.send({
                        kind: timer === 'url' || timer === 'binding' || timer === 'probe' ? `${timer}-timeout` : timer,
                        generation, operation: effect.operation,
                    });
                }, effect.delayMs!);
                this.timers.set(timer, { generation, handle });
                break;
            }
            case 'binding':
                void Promise.resolve().then(() => generation === this.core.generation
                    ? (this.deps.ensureBinding ?? ensureDevTunnelHttpBinding)({ tunnelId: effect.tunnelId!, port: effect.port! })
                    : undefined,
                ).then(binding => {
                    if (!binding) return;
                    this.send(binding.ok ? { kind: 'binding', generation, port: binding.port }
                        : { kind: 'failed', generation, error: binding });
                }, error => {
                    this.log(`[devtunnel] binding failed: ${String(error)}`);
                    this.send({ kind: 'failed', generation, error: {
                        category: 'reconcile-failed', message: defaultDevTunnelMessage('reconcile-failed'),
                    } });
                });
                break;
            case 'spawn':
                this.spawn(effect);
                break;
            case 'probe': {
                const cliPath = this.child?.cliPath;
                void Promise.resolve().then(() => generation === this.core.generation
                    ? this.deps.probeHostConnections!({ cliPath: cliPath!, tunnelId: effect.tunnelId! }) : undefined)
                    .then(hosts => this.send({ kind: 'probe', generation, operation: effect.operation, hosts }), error => {
                        this.log(`[devtunnel] liveness probe failed: ${String(error)}`);
                        this.send({ kind: 'probe', generation, operation: effect.operation });
                    });
                break;
            }
            default:
                throw new Error(`Invalid native Dev Tunnel effect: ${effect.kind}`);
        }
    }

    private spawn(effect: DevTunnelHostEffect): void {
        const generation = effect.generation;
        try {
            const cliPath = (this.deps.resolveCliPath ?? resolveDevTunnelCliPath)();
            if (!cliPath) {
                this.send({ kind: 'failed', generation, error: {
                    category: 'cli-missing', message: defaultDevTunnelMessage('cli-missing'),
                } });
                return;
            }
            const child = (this.deps.spawn ?? defaultDevTunnelHostSpawner)(cliPath, effect.tunnelId!);
            this.child = { generation, process: child, cliPath };
            this.send({ kind: 'spawned', generation });
            child.onOutput(text => this.send({ kind: 'output', generation, text }));
            child.onExit((code, signal) => this.send({
                kind: 'exit', generation, text: `code=${code ?? 'null'} signal=${signal ?? 'null'}`,
            }));
        } catch (error) {
            this.log(`[devtunnel] host spawn failed: ${String(error)}`);
            this.send({ kind: 'failed', generation, error: {
                category: 'unexpected-exit', message: defaultDevTunnelMessage('unexpected-exit'),
                detail: error instanceof Error ? error.message : String(error),
            } });
        }
    }
}

export function createDevTunnelHostManager(deps: DevTunnelHostManagerDeps = {}): DevTunnelHostManager {
    return new DevTunnelHostManager(deps);
}
