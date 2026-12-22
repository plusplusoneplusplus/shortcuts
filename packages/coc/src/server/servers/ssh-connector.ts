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
import { createConnection } from 'net';
import type { RemoteServer, SshRemoteServer, SshConnectionState, ManagedChildProcess, ProcessStarter, HealthChecker } from './remote-server-types';
import { defaultHealthChecker, waitForHealth } from './connector-health';
import { checkRemoteServerHealth } from './remote-server-health';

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
    /** Persist an identity only after our own forward has been established. */
    onIdentityObserved?: (server: SshRemoteServer, identity: string) => void;
    onStateChanged?: (serverId: string) => void;
    identityProbe?: (url: string) => Promise<string | undefined>;
    adoptedHealthIntervalMs?: number;
    /** How long a healthy unconfirmed forward must survive. */
    unconfirmedReadinessDelayMs?: number;
    /** Test seam for fake children that do not emit OpenSSH diagnostics. */
    requireForwardConfirmation?: boolean;
}

/** ssh output that no retry can fix without the user changing keys, known_hosts or ssh config. */
class PermanentSshError extends Error {}

interface ForwardStatus {
    confirmed: () => boolean;
    failed: () => boolean;
    timeoutMessage: () => string | undefined;
}

interface AdoptedForward {
    server: SshRemoteServer;
    identity: string;
    generation: number;
    timer?: ReturnType<typeof setTimeout>;
}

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
    private readonly onIdentityObserved?: SshConnectorOptions['onIdentityObserved'];
    private readonly onStateChanged?: SshConnectorOptions['onStateChanged'];
    private readonly identityProbe: NonNullable<SshConnectorOptions['identityProbe']>;
    private readonly adoptedHealthIntervalMs: number;
    private readonly unconfirmedReadinessDelayMs: number;
    private readonly requireForwardConfirmation: boolean;
    private readonly children = new Map<number, ManagedChildProcess>();
    private readonly forwards = new Map<string, ForwardStatus>();
    private readonly timers = new Map<number, ReturnType<typeof setTimeout>>();
    private readonly pending = new Map<string, Promise<SshConnectionState>>();
    /** Aborts the health wait of the attempt in progress (ssh exited or failed to spawn). */
    private readonly attemptAborts = new Map<string, AbortController>();
    private readonly servers = new Map<string, SshRemoteServer>();
    private readonly adopted = new Map<string, AdoptedForward>();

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
        this.onIdentityObserved = options.onIdentityObserved;
        this.onStateChanged = options.onStateChanged;
        this.identityProbe = options.identityProbe ?? (async url => {
            const health = await checkRemoteServerHealth({ serverId: '', kind: 'ssh', baseUrl: url });
            return health.status === 'online' ? health.serverIdentity : undefined;
        });
        this.adoptedHealthIntervalMs = options.adoptedHealthIntervalMs ?? 5_000;
        this.unconfirmedReadinessDelayMs = options.unconfirmedReadinessDelayMs ?? 3_000;
        this.requireForwardConfirmation = options.requireForwardConfirmation ?? true;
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
        const state = (this.nativeCore?.state(serverId) ?? undefined) as SshConnectionState | undefined;
        return state?.status === 'online' && this.adopted.has(serverId) ? { ...state, lastError: 'Using an existing SSH tunnel.' } : state;
    }

    getStates(): SshConnectionState[] {
        return ((this.nativeCore?.states() ?? []) as SshConnectionState[]).map(state => this.getState(state.serverId)!);
    }

    /**
     * Start the tunnel, or join the attempt in progress. A transient failure
     * rejects but keeps retrying in the background with capped, jittered
     * exponential backoff until it succeeds, the server is disconnected or
     * removed, the connector is disposed, or ssh reports an auth/config error.
     * An explicit connect starts over with a fresh backoff.
     */
    async connect(server: SshRemoteServer): Promise<SshConnectionState> {
        this.servers.set(server.id, server);
        const adopted = this.adopted.get(server.id);
        if (adopted && adopted.server.host === server.host && adopted.server.localPort === server.localPort) {
            return this.getState(server.id)!;
        }
        if (adopted) this.clearAdopted(server.id);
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
        this.clearAdopted(server.id);
        this.forwards.delete(server.id);
        this.servers.set(server.id, server);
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
        this.clearAdopted(serverId);
        this.forwards.delete(serverId);
        this.servers.delete(serverId);
        const outcome = this.core.disconnect(serverId, Date.now());
        this.pending.delete(serverId);
        this.apply(outcome.effects);
        return outcome.state as SshConnectionState;
    }

    dispose(): void {
        for (const id of this.adopted.keys()) this.clearAdopted(id);
        this.forwards.clear();
        this.servers.clear();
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
        const server = this.servers.get(serverId)!;
        let forwardFailed = () => false;
        let readinessTimeoutMessage: () => string | undefined = () => undefined;

        try {
            let forwardConfirmed = () => false;
            let forward = this.forwards.get(serverId);
            if (attempt.child !== null && attempt.child !== undefined) {
                forward = this.spawnChild(server, attempt.child, attempt.command, attempt.args);
            }
            if (forward) {
                forwardConfirmed = forward.confirmed;
                forwardFailed = forward.failed;
                readinessTimeoutMessage = forward.timeoutMessage;
            }

            await this.waitForTunnel(attempt.effectiveUrl, abort.signal, forwardConfirmed, forwardFailed, readinessTimeoutMessage);
            if (this.onIdentityObserved && forwardConfirmed() && !forwardFailed()) {
                const identity = await this.probeIdentity(attempt.effectiveUrl);
                if (abort.signal.aborted) throw abort.signal.reason;
                if (identity && forwardConfirmed() && !forwardFailed()) {
                    this.onIdentityObserved(server, identity);
                    server.expectedIdentity = identity;
                }
            }
            const outcome = this.core.attemptSucceeded(serverId, generation, Date.now());
            if (!outcome.current) {
                throw new Error('SSH connection attempt cancelled');
            }
            this.releaseAbort(serverId, abort);
            this.apply(outcome.effects);
            this.onStateChanged?.(serverId);
            return outcome.state as SshConnectionState;
        } catch (error) {
            const reason = abort.signal.aborted ? abort.signal.reason : error;
            let message = reason instanceof Error ? reason.message : String(reason);
            if (forwardFailed() || /could not request local forwarding|address already in use|cannot listen to port/i.test(message)) {
                const identity = await this.probeIdentity(attempt.effectiveUrl);
                if (identity && server.expectedIdentity && identity === server.expectedIdentity) {
                    const outcome = this.core.attemptSucceeded(serverId, generation, Date.now());
                    if (!outcome.current) throw new Error('SSH connection attempt cancelled');
                    this.releaseAbort(serverId, abort);
                    this.apply(outcome.effects);
                    this.startAdoptedHealth(server, identity, generation);
                    this.onStateChanged?.(serverId);
                    return this.getState(serverId)!;
                }
                const detail = !server.expectedIdentity ? 'no server identity is saved'
                    : identity ? 'the server identity does not match' : 'it did not answer as a CoC server';
                message = `Local port ${server.localPort} is in use and ${detail}. Free the port or choose another local port.`;
            }
            const forward = this.forwards.get(serverId);
            const outcome = !abort.signal.aborted && forward?.confirmed() && !forward.failed()
                ? this.core.forwardUnhealthy(serverId, generation, message, Date.now())
                : this.core.attemptFailed(serverId, generation, message, reason instanceof PermanentSshError, Date.now());
            if (!outcome.current) {
                // Disconnect/reconnect/dispose replaced this attempt and owns the state.
                throw error instanceof Error ? error : new Error(String(error));
            }
            this.releaseAbort(serverId, abort);
            this.apply(outcome.effects);
            this.onStateChanged?.(serverId);
            throw new Error(message);
        }
    }

    private releaseAbort(serverId: string, abort: AbortController): void {
        if (this.attemptAborts.get(serverId) === abort) {
            this.attemptAborts.delete(serverId);
        }
    }

    /** Wait for health, failing early when the attempt is aborted (ssh exited). */
    private async waitForTunnel(
        url: string,
        signal: AbortSignal,
        forwardConfirmed: () => boolean,
        forwardFailed: () => boolean,
        timeoutMessage: () => string | undefined,
    ): Promise<void> {
        if (signal.aborted) {
            throw signal.reason;
        }
        let onAbort: (() => void) | undefined;
        const aborted = new Promise<never>((_, reject) => {
            onAbort = () => reject(signal.reason);
            signal.addEventListener('abort', onAbort, { once: true });
        });
        let healthySince: number | undefined;
        try {
            await Promise.race([
                waitForHealth(url, async (endpoint, requestSignal) => {
                    if (forwardFailed()) return false;
                    let healthy: boolean;
                    try {
                        healthy = await this.healthChecker(endpoint, requestSignal);
                    } catch (error) {
                        healthySince = undefined;
                        throw error;
                    }
                    if (!healthy || forwardFailed() || signal.aborted) {
                        healthySince = undefined;
                        return false;
                    }
                    healthySince ??= Date.now();
                    return forwardConfirmed() || !this.requireForwardConfirmation
                        || Date.now() - healthySince >= this.unconfirmedReadinessDelayMs;
                },
                    this.readinessTimeoutMs, this.readinessPollMs, 'SSH tunnel', undefined, signal, timeoutMessage),
                aborted,
            ]);
        } finally {
            if (onAbort) {
                signal.removeEventListener('abort', onAbort);
            }
            aborted.catch(() => { /* settled by the race */ });
        }
    }

    private spawnChild(
        server: SshRemoteServer,
        token: number,
        command: string,
        args: string[],
    ): ForwardStatus {
        const serverId = server.id;
        let child: ManagedChildProcess;
        try {
            child = this.processStarter(command, ['-v', ...args]);
        } catch (error) {
            this.core.spawnFailed(serverId, token);
            throw error;
        }
        this.children.set(token, child);
        trackSshChild(child);

        let stderr = '';
        let listening = false;
        let session = false;
        let connectingDirectly = false;
        let connected = false;
        let failed = false;
        const listenLine = new RegExp(`Local forwarding listening on (?:127\\.0\\.0\\.1|0\\.0\\.0\\.0|::) port ${server.localPort}\\.`);
        const processLine = (line: string) => {
            if (/^debug[123]:/.test(line)) {
                if (/^debug[123]: Connecting to\b/.test(line)) connectingDirectly = true;
                if (/Connection established\.|Remote protocol version\b|Authenticating to\b/.test(line)) {
                    connected = true;
                }
            }
            if (listenLine.test(line)) listening = true;
            if (line.includes('Entering interactive session.')) session = true;
            if (/could not request local forwarding|address already in use|cannot listen to port/i.test(line)) failed = true;
            if (!/^debug[123]:/.test(line)) this.core.childStderr(serverId, token, `${line}\n`);
        };
        child.stderr?.on('data', (chunk: Buffer | string) => {
            stderr += chunk.toString();
            const lines = stderr.split('\n');
            stderr = (lines.pop() ?? '').slice(-4096);
            for (const line of lines) processLine(line);
        });
        child.once('exit', (code, signal) => {
            if (stderr) processLine(stderr);
            this.children.delete(token);
            if (this.forwards.get(serverId) === forward) this.forwards.delete(serverId);
            this.apply(this.core.childExit(serverId, token, code, signal, Date.now()));
        });
        child.once('error', (error) => {
            if (stderr) processLine(stderr);
            this.children.delete(token);
            if (this.forwards.get(serverId) === forward) this.forwards.delete(serverId);
            const code = (error as NodeJS.ErrnoException).code;
            this.apply(this.core.childError(serverId, token, error.message, typeof code === 'string' ? code : undefined, Date.now()));
        });
        const confirmed = () => listening && session;
        const forward: ForwardStatus = {
            confirmed,
            failed: () => failed,
            timeoutMessage: () => {
                if (confirmed()) {
                    return `Connected to ${server.label}, but CoC isn't answering there.`;
                }
                if (connected) {
                    return `Connected to ${server.label}, but SSH sign-in didn't finish.`;
                }
                if (connectingDirectly) {
                    return `${server.label} doesn't answer over SSH. It may be off, asleep or not on the network.`;
                }
                return undefined;
            },
        };
        this.forwards.set(serverId, forward);
        return forward;
    }

    private clearAdopted(serverId: string): void {
        const adopted = this.adopted.get(serverId);
        if (adopted?.timer) clearTimeout(adopted.timer);
        this.adopted.delete(serverId);
    }

    private async probeIdentity(url: string): Promise<string | undefined> {
        try {
            return await this.identityProbe(url);
        } catch (error) {
            getLogger().warn(LogCategory.GENERAL, `SSH tunnel identity check failed: ${error instanceof Error ? error.message : String(error)}`);
            return undefined;
        }
    }

    private startAdoptedHealth(server: SshRemoteServer, identity: string, generation: number): void {
        this.clearAdopted(server.id);
        const adopted: AdoptedForward = { server, identity, generation };
        this.adopted.set(server.id, adopted);
        const poll = async () => {
            const startedAt = Date.now();
            const observed = await this.probeIdentity(`http://127.0.0.1:${server.localPort}`);
            if (this.adopted.get(server.id) !== adopted) return;
            if (observed === undefined) {
                const closed = await this.localPortClosed(server.localPort);
                if (this.adopted.get(server.id) !== adopted) return;
                if (closed) {
                    this.clearAdopted(server.id);
                    void this.reconnect(server).catch(() => { /* failure is stored on the connector */ });
                    return;
                }
            }
            if (!this.observeAdoptedHealth(server.id, observed)) return;
            adopted.timer = setTimeout(() => { void poll(); },
                Math.max(0, this.adoptedHealthIntervalMs - (Date.now() - startedAt)));
            adopted.timer.unref?.();
        };
        adopted.timer = setTimeout(() => { void poll(); }, this.adoptedHealthIntervalMs);
        adopted.timer.unref?.();
    }

    private localPortClosed(port: number): Promise<boolean> {
        return new Promise(resolve => {
            const socket = createConnection({ host: '127.0.0.1', port });
            const finish = (closed: boolean) => {
                socket.destroy();
                resolve(closed);
            };
            socket.once('connect', () => finish(false));
            socket.once('error', (error: NodeJS.ErrnoException) => {
                if (error.code !== 'ECONNREFUSED') {
                    getLogger().warn(LogCategory.GENERAL, `SSH local port check failed: ${error.message}`);
                }
                finish(error.code === 'ECONNREFUSED');
            });
            socket.setTimeout(1_000, () => {
                getLogger().warn(LogCategory.GENERAL, 'SSH local port check timed out; keeping the existing tunnel.');
                finish(false);
            });
        });
    }

    /** Revoke an adopted endpoint when a health check sees a different identity. */
    adoptedHealthToken(serverId: string): object | undefined {
        return this.adopted.get(serverId);
    }

    observeAdoptedHealth(serverId: string, identity: string | undefined): boolean {
        const adopted = this.adopted.get(serverId);
        if (!adopted) return true;
        if (identity === undefined || identity === adopted.identity) {
            const wasOnline = this.core.state(serverId)?.status === 'online';
            const healthy = identity === adopted.identity;
            if (healthy !== wasOnline) {
                const outcome = healthy
                    ? this.core.attemptSucceeded(serverId, adopted.generation, Date.now())
                    : this.core.forwardUnhealthy(serverId, adopted.generation,
                        `Connected to ${adopted.server.label}, but CoC isn't answering there.`, Date.now());
                this.apply(outcome.effects);
                this.onStateChanged?.(serverId);
            }
            return true;
        }
        this.clearAdopted(serverId);
        const reconnecting = this.reconnect(adopted.server);
        this.onStateChanged?.(serverId);
        void reconnecting.catch(() => { /* failure is stored on the connector */ });
        return false;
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
