/**
 * `ssh -N <host>` tunnels for SSH remote servers. The Rust core
 * (`createSshConnectorCore`) owns state, generations, retry backoff, error
 * texts and log lines; this shell spawns ssh, polls health, and runs the
 * timers and promises the core asks for.
 */
import {
    createSshConnectorCore,
    type RemoteConnectorEffect,
    type SshConnectorCore,
    type SshServerRef,
} from '@plusplusoneplusplus/coc-native';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import { spawn } from 'child_process';
import type { ChildProcess } from 'child_process';
import type { RemoteServer, SshRemoteServer, SshConnectionState, ManagedChildProcess, ProcessStarter, HealthChecker } from './remote-server-types';
import { defaultHealthChecker, waitForHealth } from './connector-health';

export type {
    SshConnectionState,
    ManagedChildProcess as SshChildProcess,
    ProcessStarter as SshProcessStarter,
    HealthChecker as SshHealthChecker,
} from './remote-server-types';

export interface SshConnectorOptions {
    processStarter?: ProcessStarter;
    healthChecker?: HealthChecker;
    readinessTimeoutMs?: number;
    readinessPollMs?: number;
    /** First automatic retry delay after a transient failure (default 2 s). */
    initialReconnectBackoffMs?: number;
    /** Cap for the doubling retry delay (default 30 min). */
    maxReconnectBackoffMs?: number;
    /** Each retry delay is spread by ±this fraction so remotes don't retry in lockstep (default 0.2). */
    reconnectJitterRatio?: number;
    /** Random source for the jitter, in [0, 1). Tests pin it. */
    random?: () => number;
}

/** ssh output that no retry can fix without the user changing keys, known_hosts or ssh config. */
class PermanentSshError extends Error {}

// Pipe stderr so auth and config failures can be told apart from transient ones.
function startSshProcess(command: string, args: string[]): ManagedChildProcess {
    return spawn(command, args, {
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
    }) as ChildProcess as ManagedChildProcess;
}

/**
 * Every ssh child still running, across connectors. They are killed when this
 * process exits, so a forward never outlives the server that started it (a
 * leftover would keep holding the forwarded port for the next server).
 */
const liveSshChildren = new Set<ManagedChildProcess>();
let killOnExitInstalled = false;

/** Kill every ssh child still running; runs when this process exits. */
export function killLiveSshChildren(): void {
    for (const live of liveSshChildren) {
        try {
            live.kill();
        } catch {
            // Already gone.
        }
    }
    liveSshChildren.clear();
}

function trackSshChild(child: ManagedChildProcess): void {
    liveSshChildren.add(child);
    const forget = () => liveSshChildren.delete(child);
    child.once('exit', forget);
    child.once('error', forget);
    if (!killOnExitInstalled) {
        killOnExitInstalled = true;
        process.once('exit', killLiveSshChildren);
    }
}

function serverRef(server: SshRemoteServer): SshServerRef {
    return { id: server.id, host: server.host, localPort: server.localPort };
}

function plainError(error: unknown): Error {
    return new Error(error instanceof Error ? error.message : String(error));
}

export class SshConnector {
    private readonly createCore: () => SshConnectorCore;
    private nativeCore?: SshConnectorCore;
    /** dispose() ran before the core was ever needed. */
    private disposedEarly = false;
    private readonly processStarter: ProcessStarter;
    private readonly healthChecker: HealthChecker;
    private readonly readinessTimeoutMs: number;
    private readonly readinessPollMs: number;
    private readonly random: () => number;
    private readonly children = new Map<number, ManagedChildProcess>();
    private readonly timers = new Map<number, ReturnType<typeof setTimeout>>();
    private readonly pending = new Map<string, Promise<SshConnectionState>>();
    /** Aborts the health wait of the attempt in progress (ssh exited or failed to spawn). */
    private readonly attemptAborts = new Map<string, AbortController>();

    constructor(options: SshConnectorOptions = {}) {
        // Loaded on first use, so constructing the server needs no addon.
        this.createCore = () => createSshConnectorCore({
            initialReconnectBackoffMs: options.initialReconnectBackoffMs,
            maxReconnectBackoffMs: options.maxReconnectBackoffMs,
            reconnectJitterRatio: options.reconnectJitterRatio,
        });
        this.processStarter = options.processStarter ?? startSshProcess;
        this.healthChecker = options.healthChecker ?? defaultHealthChecker;
        this.readinessTimeoutMs = options.readinessTimeoutMs ?? 15_000;
        this.readinessPollMs = options.readinessPollMs ?? 500;
        this.random = options.random ?? Math.random;
    }

    private get core(): SshConnectorCore {
        if (!this.nativeCore) {
            this.nativeCore = this.createCore();
            if (this.disposedEarly) {
                this.nativeCore.dispose(Date.now());
            }
        }
        return this.nativeCore;
    }

    getState(serverId: string): SshConnectionState | undefined {
        return (this.nativeCore?.state(serverId) ?? undefined) as SshConnectionState | undefined;
    }

    getStates(): SshConnectionState[] {
        return (this.nativeCore?.states() ?? []) as SshConnectionState[];
    }

    /**
     * Start the tunnel, or join the attempt in progress. A transient failure
     * rejects but keeps retrying in the background with capped, jittered
     * exponential backoff until it succeeds, the server is disconnected or
     * removed, the connector is disposed, or ssh reports an auth/config error.
     * An explicit connect starts over with a fresh backoff.
     */
    async connect(server: SshRemoteServer): Promise<SshConnectionState> {
        let step;
        try {
            step = this.core.connect(serverRef(server), this.pending.has(server.id), Date.now());
        } catch (error) {
            throw plainError(error);
        }
        if (step.action === 'join') {
            return this.pending.get(server.id)!;
        }
        if (step.action === 'ready') {
            return step.state as SshConnectionState;
        }
        this.apply(step.effects);
        return this.startAttempt(server.id, step.generation, false);
    }

    async connectConfigured(servers: RemoteServer[]): Promise<SshConnectionState[]> {
        const sshServers = servers.filter((s): s is SshRemoteServer => s.kind === 'ssh');
        return Promise.all(
            sshServers.map(s =>
                this.connect(s).catch(() => this.core.configuredState(serverRef(s)) as SshConnectionState),
            ),
        );
    }

    /** Tear down any tunnel or attempt and connect again now, with a fresh backoff. */
    async reconnect(server: SshRemoteServer): Promise<SshConnectionState> {
        let step;
        try {
            step = this.core.reconnect(serverRef(server), Date.now());
        } catch (error) {
            throw plainError(error);
        }
        this.pending.delete(server.id);
        this.apply(step.effects);
        return this.startAttempt(server.id, step.generation, false);
    }

    disconnect(serverId: string): SshConnectionState {
        const outcome = this.core.disconnect(serverId, Date.now());
        this.pending.delete(serverId);
        this.apply(outcome.effects);
        return outcome.state as SshConnectionState;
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

    private startAttempt(serverId: string, generation: number, background: boolean): Promise<SshConnectionState> {
        const pending: Promise<SshConnectionState> = this.connectInternal(serverId, generation, background).finally(() => {
            if (this.pending.get(serverId) === pending) {
                this.pending.delete(serverId);
            }
        });
        this.pending.set(serverId, pending);
        return pending;
    }

    private async connectInternal(serverId: string, generation: number, background: boolean): Promise<SshConnectionState> {
        const attempt = this.core.beginAttempt(serverId, background, Date.now());
        const abort = new AbortController();
        this.attemptAborts.set(serverId, abort);

        try {
            if (attempt.child !== null && attempt.child !== undefined) {
                this.spawnChild(serverId, attempt.child, attempt.command, attempt.args);
            }

            await this.waitForTunnel(attempt.effectiveUrl, abort.signal);
            const outcome = this.core.attemptSucceeded(serverId, generation, Date.now());
            if (!outcome.current) {
                throw new Error('SSH connection attempt cancelled');
            }
            this.releaseAbort(serverId, abort);
            this.apply(outcome.effects);
            return outcome.state as SshConnectionState;
        } catch (error) {
            const reason = abort.signal.aborted ? abort.signal.reason : error;
            const message = reason instanceof Error ? reason.message : String(reason);
            const outcome = this.core.attemptFailed(serverId, generation, message, reason instanceof PermanentSshError, Date.now());
            if (!outcome.current) {
                // Disconnect/reconnect/dispose replaced this attempt and owns the state.
                throw error instanceof Error ? error : new Error(String(error));
            }
            this.releaseAbort(serverId, abort);
            this.apply(outcome.effects);
            throw new Error(message);
        }
    }

    private releaseAbort(serverId: string, abort: AbortController): void {
        if (this.attemptAborts.get(serverId) === abort) {
            this.attemptAborts.delete(serverId);
        }
    }

    /** Wait for health, failing early when the attempt is aborted (ssh exited). */
    private async waitForTunnel(url: string, signal: AbortSignal): Promise<void> {
        if (signal.aborted) {
            throw signal.reason;
        }
        let onAbort: (() => void) | undefined;
        const aborted = new Promise<never>((_, reject) => {
            onAbort = () => reject(signal.reason);
            signal.addEventListener('abort', onAbort, { once: true });
        });
        try {
            await Promise.race([
                waitForHealth(url, this.healthChecker, this.readinessTimeoutMs, this.readinessPollMs, 'SSH tunnel', undefined, signal),
                aborted,
            ]);
        } finally {
            if (onAbort) {
                signal.removeEventListener('abort', onAbort);
            }
            aborted.catch(() => { /* settled by the race */ });
        }
    }

    private spawnChild(serverId: string, token: number, command: string, args: string[]): void {
        let child: ManagedChildProcess;
        try {
            child = this.processStarter(command, args);
        } catch (error) {
            this.core.spawnFailed(serverId, token);
            throw error;
        }
        this.children.set(token, child);
        trackSshChild(child);

        child.stderr?.on('data', (chunk: Buffer | string) => {
            this.core.childStderr(serverId, token, chunk.toString());
        });
        child.once('exit', (code, signal) => {
            this.children.delete(token);
            this.apply(this.core.childExit(serverId, token, code, signal, Date.now()));
        });
        child.once('error', (error) => {
            this.children.delete(token);
            const code = (error as NodeJS.ErrnoException).code;
            this.apply(this.core.childError(serverId, token, error.message, typeof code === 'string' ? code : undefined, Date.now()));
        });
    }

    private onRetryTimer(serverId: string, token: number, generation: number): void {
        this.timers.delete(token);
        // An attempt already in flight reschedules itself if it fails.
        if (!this.core.retryDue(serverId, token, generation, this.pending.has(serverId))) {
            return;
        }
        // The failure was already recorded, logged and rescheduled by the attempt.
        void this.startAttempt(serverId, generation, true).catch(() => undefined);
    }

    private apply(effects: RemoteConnectorEffect[]): void {
        for (const effect of effects) {
            switch (effect.kind) {
                case 'setTimer': {
                    const { id, token, generation } = effect as Required<RemoteConnectorEffect>;
                    const timer = setTimeout(() => this.onRetryTimer(id, token, generation), effect.delayMs!);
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
                case 'abort': {
                    const abort = this.attemptAborts.get(effect.id!);
                    if (effect.message === undefined || effect.message === null) {
                        // Disconnect/reconnect/dispose cancels the attempt.
                        this.attemptAborts.delete(effect.id!);
                        abort?.abort();
                    } else {
                        abort?.abort(effect.permanent ? new PermanentSshError(effect.message) : new Error(effect.message));
                    }
                    break;
                }
                case 'retry':
                    this.apply(this.core.scheduleRetry(effect.id!, this.random(), Date.now()));
                    break;
                case 'log':
                    getLogger()[effect.level as 'debug' | 'info' | 'warn'](LogCategory.GENERAL, effect.message!);
                    break;
                default:
                    throw new Error(`Unknown SSH connector effect: ${effect.kind}`);
            }
        }
    }
}
