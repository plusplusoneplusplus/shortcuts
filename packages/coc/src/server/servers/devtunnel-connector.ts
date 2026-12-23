/**
 * `devtunnel connect <id>` tunnels for Dev Tunnel remote servers. The Rust
 * core (`createDevTunnelConnectorCore`) owns state, generations, port-list
 * parsing, forwarded-port detection, error texts, the six-hour renewal and the
 * retries after a failure; this shell runs the CLI, polls health and owns
 * timers and promises.
 */
import {
    createDevTunnelConnectorCore,
    type DevTunnelConnectorCore,
    type RemoteConnectorEffect,
} from '@plusplusoneplusplus/coc-native';
import { execFile, spawn } from 'child_process';
import type { ChildProcess } from 'child_process';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import type { DevTunnelConnectionState, RemoteServer, ManagedChildProcess, ProcessStarter, HealthChecker } from './remote-server-types';
import { defaultHealthChecker, waitForHealth } from './connector-health';

export type {
    ManagedChildProcess as DevTunnelChildProcess,
    ProcessStarter as DevTunnelProcessStarter,
    HealthChecker as DevTunnelHealthChecker,
} from './remote-server-types';

export type DevTunnelCommandRunner = (command: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;

export interface DevTunnelConnectorOptions {
    commandRunner?: DevTunnelCommandRunner;
    processStarter?: ProcessStarter;
    healthChecker?: HealthChecker;
    readinessTimeoutMs?: number;
    readinessPollMs?: number;
    forwardReadyTimeoutMs?: number;
    healthRequestTimeoutMs?: number;
}

const CANCELLED = 'DevTunnel connection attempt cancelled';

function runCommand(command: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
        execFile(command, args, { windowsHide: true }, (error, stdout, stderr) => {
            if (error) {
                reject(Object.assign(error, { stdout, stderr }));
                return;
            }
            resolve({ stdout: stdout.toString(), stderr: stderr.toString() });
        });
    });
}

// `devtunnel connect` prints the forwarded local port to stdout, so pipe it.
function startDevTunnelProcess(command: string, args: string[]): ManagedChildProcess {
    return spawn(command, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
    }) as ChildProcess as ManagedChildProcess;
}

function plainError(error: unknown): Error {
    return new Error(error instanceof Error ? error.message : String(error));
}

function text(value: unknown): string {
    return value === undefined || value === null ? '' : String(value);
}

export class DevTunnelConnector {
    private readonly createCore: () => DevTunnelConnectorCore;
    private nativeCore?: DevTunnelConnectorCore;
    /** dispose() ran before the core was ever needed. */
    private disposedEarly = false;
    private readonly commandRunner: DevTunnelCommandRunner;
    private readonly processStarter: ProcessStarter;
    private readonly healthChecker: HealthChecker;
    private readonly readinessTimeoutMs: number;
    private readonly readinessPollMs: number;
    private readonly forwardReadyTimeoutMs: number;
    private readonly healthRequestTimeoutMs: number;
    private readonly children = new Map<number, ManagedChildProcess>();
    private readonly timers = new Map<number, ReturnType<typeof setTimeout>>();
    private readonly pending = new Map<string, Promise<DevTunnelConnectionState>>();

    constructor(options: DevTunnelConnectorOptions = {}) {
        // Loaded on first use, so constructing the server needs no addon.
        this.createCore = () => createDevTunnelConnectorCore();
        this.commandRunner = options.commandRunner ?? runCommand;
        this.processStarter = options.processStarter ?? startDevTunnelProcess;
        this.healthChecker = options.healthChecker ?? defaultHealthChecker;
        this.readinessTimeoutMs = options.readinessTimeoutMs ?? 20_000;
        this.readinessPollMs = options.readinessPollMs ?? 500;
        this.forwardReadyTimeoutMs = options.forwardReadyTimeoutMs ?? 10_000;
        this.healthRequestTimeoutMs = options.healthRequestTimeoutMs ?? 5_000;
    }

    private get core(): DevTunnelConnectorCore {
        if (!this.nativeCore) {
            this.nativeCore = this.createCore();
            if (this.disposedEarly) {
                this.nativeCore.dispose(Date.now());
            }
        }
        return this.nativeCore;
    }

    getState(tunnelId: string): DevTunnelConnectionState {
        try {
            return this.core.state(tunnelId) as DevTunnelConnectionState;
        } catch (error) {
            throw plainError(error);
        }
    }

    getStates(): DevTunnelConnectionState[] {
        return (this.nativeCore?.states() ?? []) as DevTunnelConnectionState[];
    }

    async connect(tunnelId: string): Promise<DevTunnelConnectionState> {
        let step;
        try {
            step = this.core.connect(tunnelId, this.pending.has(tunnelId));
        } catch (error) {
            throw plainError(error);
        }
        if (step.action === 'join') {
            return this.pending.get(tunnelId)!;
        }
        if (step.action === 'ready') {
            return step.state as DevTunnelConnectionState;
        }
        const pending = this.connectInternal(tunnelId, step.generation).finally(() => {
            if (this.pending.get(tunnelId) === pending) {
                this.pending.delete(tunnelId);
            }
        });
        this.pending.set(tunnelId, pending);
        return pending;
    }

    async connectConfigured(servers: RemoteServer[]): Promise<DevTunnelConnectionState[]> {
        const tunnelIds = Array.from(new Set(servers.filter((s): s is RemoteServer & { kind: 'devtunnel'; tunnelId: string } => s.kind === 'devtunnel').map(s => s.tunnelId)));
        return Promise.all(tunnelIds.map(tunnelId => this.connect(tunnelId).catch(() => {
            // Shutdown can revoke a startup attempt and remove its entry.
            return (this.core.peekState(tunnelId) ?? { tunnelId, status: 'idle' as const }) as DevTunnelConnectionState;
        })));
    }

    async reconnect(tunnelId: string): Promise<DevTunnelConnectionState> {
        this.getState(tunnelId);
        // Manual requests and scheduled renewal share any attempt already in progress.
        const pending = this.pending.get(tunnelId);
        if (pending) {
            return pending;
        }
        this.disconnect(tunnelId);
        return this.connect(tunnelId);
    }

    disconnect(tunnelId: string): DevTunnelConnectionState {
        let outcome;
        try {
            outcome = this.core.disconnect(tunnelId, Date.now());
        } catch (error) {
            throw plainError(error);
        }
        this.pending.delete(tunnelId);
        this.apply(outcome.effects);
        return outcome.state as DevTunnelConnectionState;
    }

    dispose(): void {
        if (!this.nativeCore) {
            this.disposedEarly = true;
            return;
        }
        const effects = this.core.dispose(Date.now());
        this.pending.clear();
        this.apply(effects);
    }

    private async connectInternal(tunnelId: string, generation: number): Promise<DevTunnelConnectionState> {
        this.core.beginAttempt(tunnelId, Date.now());
        let portListError: string | undefined;
        try {
            const { stdout, stderr } = await this.commandRunner('devtunnel', ['port', 'list', tunnelId]);
            const list = this.core.portList(tunnelId, generation, text(stdout), text(stderr));
            if (!list.current) {
                throw new Error(CANCELLED);
            }
            if (list.error !== undefined && list.error !== null) {
                portListError = list.error;
                throw new Error(list.error);
            }
            const port = list.port!;
            if (list.child !== undefined && list.child !== null) {
                this.spawnChild(tunnelId, list.child, list.command, list.args, port);
            }

            // `devtunnel connect` forwards the remote HTTP port to a possibly-different local port,
            // so health-check the actual forwarded local port (falling back to the configured port).
            const localPort = await this.resolveForwardedPort(tunnelId, port);
            if (!this.core.isCurrent(tunnelId, generation)) {
                throw new Error(CANCELLED);
            }
            const effectiveUrl = `http://127.0.0.1:${localPort}`;

            await waitForHealth(effectiveUrl, this.healthChecker, this.readinessTimeoutMs, this.readinessPollMs, 'DevTunnel', this.healthRequestTimeoutMs);
            const outcome = this.core.attemptSucceeded(tunnelId, generation, localPort, list.publicUrl ?? undefined, Date.now());
            if (!outcome.current) {
                throw new Error(CANCELLED);
            }
            this.apply(outcome.effects);
            return outcome.state as DevTunnelConnectionState;
        } catch (error) {
            const err = error as { code?: unknown; message?: unknown; stdout?: unknown; stderr?: unknown } | null | undefined;
            const outcome = this.core.attemptFailed(tunnelId, generation, {
                portListError,
                code: typeof err?.code === 'string' ? err.code : undefined,
                message: text(err?.message),
                stdout: text(err?.stdout),
                stderr: text(err?.stderr),
            }, Date.now());
            if (!outcome.current) {
                throw new Error(CANCELLED);
            }
            this.apply(outcome.effects);
            throw new Error(outcome.state!.lastError ?? undefined);
        }
    }

    private spawnChild(tunnelId: string, token: number, command: string, args: string[], hostPort: number): void {
        let child: ManagedChildProcess;
        try {
            child = this.processStarter(command, args);
        } catch (error) {
            this.core.spawnFailed(tunnelId, token);
            throw error;
        }
        this.children.set(token, child);
        const onData = (chunk: Buffer | string): void => {
            this.core.childOutput(tunnelId, token, chunk.toString(), hostPort);
        };
        child.stdout?.on('data', onData);
        child.stderr?.on('data', onData);
        child.once('exit', (code, signal) => {
            this.children.delete(token);
            this.apply(this.core.childExit(tunnelId, token, code, signal, Date.now()));
        });
        child.once('error', (error) => {
            this.children.delete(token);
            this.apply(this.core.childError(tunnelId, token, error.message, Date.now()));
        });
    }

    private async resolveForwardedPort(tunnelId: string, configuredPort: number): Promise<number> {
        const token = this.core.child(tunnelId) ?? undefined;
        const child = token === undefined ? undefined : this.children.get(token);
        if (!child || (!child.stdout && !child.stderr)) {
            return this.core.forward(tunnelId, token).port ?? configuredPort;
        }
        const deadline = Date.now() + this.forwardReadyTimeoutMs;
        while (this.core.forward(tunnelId, token).waiting && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, this.readinessPollMs));
        }
        return this.core.forward(tunnelId, token).port ?? configuredPort;
    }

    private onTimer(tunnelId: string, token: number, generation: number): void {
        this.timers.delete(token);
        const due = this.core.timerDue(tunnelId, token, generation, this.pending.has(tunnelId));
        // connectInternal publishes failures, and the core arms the next retry.
        if (due === 'renew') {void this.reconnect(tunnelId).catch(() => {});}
        if (due === 'retry') {void this.connect(tunnelId).catch(() => {});}
    }

    private apply(effects: RemoteConnectorEffect[]): void {
        for (const effect of effects) {
            switch (effect.kind) {
                case 'setTimer': {
                    const { id, token, generation } = effect as Required<RemoteConnectorEffect>;
                    const timer = setTimeout(() => this.onTimer(id, token, generation), effect.delayMs!);
                    timer.unref?.();
                    this.timers.set(token, timer);
                    break;
                }
                case 'clearTimer':
                    clearTimeout(this.timers.get(effect.token!));
                    this.timers.delete(effect.token!);
                    break;
                case 'kill': {
                    const child = this.children.get(effect.token!);
                    this.children.delete(effect.token!);
                    child?.kill();
                    break;
                }
                case 'log':
                    getLogger()[effect.level as 'debug' | 'info' | 'warn'](LogCategory.GENERAL, effect.message!);
                    break;
                default:
                    throw new Error(`Unknown DevTunnel connector effect: ${effect.kind}`);
            }
        }
    }
}
