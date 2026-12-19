import { spawn } from 'child_process';
import type { ChildProcess } from 'child_process';
import type { RemoteServer, SshRemoteServer, SshConnectionState, ManagedChildProcess, ProcessStarter, HealthChecker } from './types';
import { defaultHealthChecker, waitForHealth } from './health';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';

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

interface ManagedSshConnection {
    server: SshRemoteServer;
    state: SshConnectionState;
    child?: ManagedChildProcess;
    pending?: Promise<SshConnectionState>;
    /** Aborts the health wait of the attempt in progress (ssh exited or failed to spawn). */
    attemptAbort?: AbortController;
    /** Bumped by disconnect/reconnect/dispose so stale attempts and timers stand down. */
    generation: number;
    /** Deliberate disconnect: no automatic retries until the next connect/reconnect. */
    stopped: boolean;
    reconnectBackoffMs?: number;
    /** Failed attempts in a row; reset by success and manual connect/reconnect/disconnect. */
    failures: number;
    reconnectTimer?: ReturnType<typeof setTimeout>;
    stderrTail: string;
}

const STDERR_TAIL_LIMIT = 4_096;

const DEFAULT_INITIAL_RECONNECT_BACKOFF_MS = 2_000;
const DEFAULT_MAX_RECONNECT_BACKOFF_MS = 30 * 60_000;
const DEFAULT_RECONNECT_JITTER_RATIO = 0.2;

/**
 * After this many failures in a row the remote counts as unreachable: background
 * retries keep the `failed` status (shown as Offline) instead of flashing
 * `connecting` on every attempt, and per-attempt logs drop to debug.
 */
export const SSH_UNREACHABLE_AFTER_FAILURES = 3;

/** While unreachable, a warn line is written only every Nth failed attempt. */
export const SSH_FAILURE_LOG_EVERY = 10;

function formatDelay(ms: number): string {
    if (ms < 60_000) {
        return `${Math.round(ms / 1000)}s`;
    }
    const minutes = ms / 60_000;
    return `${Number.isInteger(minutes) ? minutes : minutes.toFixed(1)}m`;
}

/**
 * ssh output that no retry can fix without the user changing keys, known_hosts,
 * or ssh config. Name-resolution and connection errors stay transient: they are
 * normal while the network or the remote host comes back.
 */
const PERMANENT_SSH_ERROR = /Permission denied|Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|Too many authentication failures|Bad configuration option|bad configuration options|Unsupported option|Bad owner or permissions|no such identity/i;

class PermanentSshError extends Error {}

// Pipe stderr so auth and config failures can be told apart from transient ones.
function startSshProcess(command: string, args: string[]): ManagedChildProcess {
    return spawn(command, args, {
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
    }) as ChildProcess as ManagedChildProcess;
}

function lastStderrLine(text: string): string | undefined {
    const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    return lines[lines.length - 1];
}

export class SshConnector {
    private readonly connections = new Map<string, ManagedSshConnection>();
    private readonly processStarter: ProcessStarter;
    private readonly healthChecker: HealthChecker;
    private readonly readinessTimeoutMs: number;
    private readonly readinessPollMs: number;
    private readonly initialReconnectBackoffMs: number;
    private readonly maxReconnectBackoffMs: number;
    private readonly reconnectJitterRatio: number;
    private readonly random: () => number;
    private disposed = false;

    constructor(options: SshConnectorOptions = {}) {
        this.processStarter = options.processStarter ?? startSshProcess;
        this.healthChecker = options.healthChecker ?? defaultHealthChecker;
        this.readinessTimeoutMs = options.readinessTimeoutMs ?? 15_000;
        this.readinessPollMs = options.readinessPollMs ?? 500;
        this.initialReconnectBackoffMs = options.initialReconnectBackoffMs ?? DEFAULT_INITIAL_RECONNECT_BACKOFF_MS;
        this.maxReconnectBackoffMs = Math.max(this.initialReconnectBackoffMs, options.maxReconnectBackoffMs ?? DEFAULT_MAX_RECONNECT_BACKOFF_MS);
        this.reconnectJitterRatio = Math.min(1, Math.max(0, options.reconnectJitterRatio ?? DEFAULT_RECONNECT_JITTER_RATIO));
        this.random = options.random ?? Math.random;
    }

    getState(serverId: string): SshConnectionState | undefined {
        const entry = this.connections.get(serverId);
        return entry ? { ...entry.state } : undefined;
    }

    getStates(): SshConnectionState[] {
        return Array.from(this.connections.values()).map(entry => ({ ...entry.state }));
    }

    /**
     * Start the tunnel, or join the attempt in progress. A transient failure
     * rejects but keeps retrying in the background with capped, jittered
     * exponential backoff until it succeeds, the server is disconnected or
     * removed, the connector is disposed, or ssh reports an auth/config error.
     * An explicit connect starts over with a fresh backoff.
     */
    async connect(server: SshRemoteServer): Promise<SshConnectionState> {
        if (this.disposed) {
            throw new Error('SSH connector is disposed');
        }
        const entry = this.getOrCreateConnection(server);
        if (entry.pending) {
            return entry.pending;
        }
        if (entry.state.status === 'online' && entry.child && entry.state.effectiveUrl) {
            return { ...entry.state };
        }
        // An explicit connect runs now; a pending retry would only duplicate it.
        this.clearReconnectTimer(entry);
        entry.stopped = false;
        this.resetBackoff(entry);
        return this.startAttempt(entry);
    }

    async connectConfigured(servers: RemoteServer[]): Promise<SshConnectionState[]> {
        const sshServers = servers.filter((s): s is SshRemoteServer => s.kind === 'ssh');
        return Promise.all(
            sshServers.map(s =>
                this.connect(s).catch(() => this.getOrCreateConnection(s).state),
            ),
        );
    }

    /** Tear down any tunnel or attempt and connect again now, with a fresh backoff. */
    async reconnect(server: SshRemoteServer): Promise<SshConnectionState> {
        if (this.disposed) {
            throw new Error('SSH connector is disposed');
        }
        const entry = this.getOrCreateConnection(server);
        this.stopEntry(entry);
        entry.stopped = false;
        this.resetBackoff(entry);
        entry.state = {
            serverId: server.id,
            host: server.host,
            localPort: server.localPort,
            status: 'connecting',
            lastChecked: Date.now(),
        };
        return this.startAttempt(entry);
    }

    disconnect(serverId: string): SshConnectionState {
        const entry = this.connections.get(serverId);
        if (!entry) {
            return { serverId, host: '', localPort: 0, status: 'idle' };
        }
        this.stopEntry(entry);
        entry.stopped = true;
        this.resetBackoff(entry);
        entry.state = {
            ...entry.state,
            status: 'idle',
            lastError: undefined,
            consecutiveFailures: undefined,
            nextRetryAt: undefined,
            lastChecked: Date.now(),
        };
        return { ...entry.state };
    }

    dispose(): void {
        this.disposed = true;
        for (const [serverId] of this.connections) {
            this.disconnect(serverId);
        }
        this.connections.clear();
    }

    /** Cancel the attempt, retry timer and child of an entry. */
    private stopEntry(entry: ManagedSshConnection): void {
        entry.generation++;
        this.clearReconnectTimer(entry);
        entry.attemptAbort?.abort();
        entry.attemptAbort = undefined;
        entry.pending = undefined;
        this.killChild(entry);
    }

    private killChild(entry: ManagedSshConnection): void {
        const child = entry.child;
        entry.child = undefined;
        child?.kill();
    }

    private clearReconnectTimer(entry: ManagedSshConnection): void {
        if (entry.reconnectTimer) {
            clearTimeout(entry.reconnectTimer);
            entry.reconnectTimer = undefined;
        }
        entry.state.nextRetryAt = undefined;
    }

    /** Manual connect/reconnect/disconnect: the next failure retries after the initial delay. */
    private resetBackoff(entry: ManagedSshConnection): void {
        entry.reconnectBackoffMs = undefined;
        entry.failures = 0;
    }

    private isUnreachable(entry: ManagedSshConnection): boolean {
        return entry.failures >= SSH_UNREACHABLE_AFTER_FAILURES;
    }

    private isCurrent(entry: ManagedSshConnection, generation: number): boolean {
        return !this.disposed
            && entry.generation === generation
            && this.connections.get(entry.server.id) === entry;
    }

    private startAttempt(entry: ManagedSshConnection, background = false): Promise<SshConnectionState> {
        const pending: Promise<SshConnectionState> = this.connectInternal(entry, entry.generation, background).finally(() => {
            if (entry.pending === pending) {
                entry.pending = undefined;
            }
        });
        entry.pending = pending;
        return pending;
    }

    private async connectInternal(entry: ManagedSshConnection, generation: number, background: boolean): Promise<SshConnectionState> {
        const server = entry.server;
        // A background retry of an unreachable remote keeps showing it as failed
        // with its last error, rather than flashing "connecting" every attempt.
        const quiet = background && this.isUnreachable(entry);
        entry.state = quiet
            ? { ...entry.state, serverId: server.id, host: server.host, localPort: server.localPort, nextRetryAt: undefined }
            : {
                ...entry.state,
                serverId: server.id,
                host: server.host,
                localPort: server.localPort,
                status: 'connecting',
                lastError: undefined,
                nextRetryAt: undefined,
                lastChecked: Date.now(),
            };

        const effectiveUrl = `http://127.0.0.1:${server.localPort}`;
        const abort = new AbortController();
        entry.attemptAbort = abort;

        try {
            if (!entry.child) {
                this.spawnChild(entry);
            }

            await this.waitForTunnel(effectiveUrl, abort.signal);
            if (!this.isCurrent(entry, generation)) {
                throw new Error('SSH connection attempt cancelled');
            }

            entry.attemptAbort = undefined;
            this.clearReconnectTimer(entry);
            if (entry.failures > 0) {
                getLogger().info(LogCategory.GENERAL, `SSH tunnel to ${server.id} (${server.host}) is back online after ${entry.failures} failed attempt${entry.failures === 1 ? '' : 's'}`);
            }
            this.resetBackoff(entry);
            entry.state = {
                serverId: server.id,
                host: server.host,
                localPort: server.localPort,
                effectiveUrl,
                status: 'online',
                startedAt: entry.state.startedAt ?? Date.now(),
                lastChecked: Date.now(),
            };
            return { ...entry.state };
        } catch (error) {
            if (!this.isCurrent(entry, generation)) {
                // Disconnect/reconnect/dispose replaced this attempt and owns the state.
                throw error instanceof Error ? error : new Error(String(error));
            }
            entry.attemptAbort = undefined;
            this.killChild(entry);
            const reason = abort.signal.aborted ? abort.signal.reason : error;
            const message = reason instanceof Error ? reason.message : String(reason);
            this.recordFailure(entry, message, reason instanceof PermanentSshError);
            throw new Error(message);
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

    private spawnChild(entry: ManagedSshConnection): void {
        const server = entry.server;
        entry.stderrTail = '';
        const child = this.processStarter('ssh', ['-N', server.host]);
        entry.child = child;

        child.stderr?.on('data', (chunk: Buffer | string) => {
            if (entry.child !== child) {
                return;
            }
            entry.stderrTail = (entry.stderrTail + chunk.toString()).slice(-STDERR_TAIL_LIMIT);
        });

        child.once('exit', (code, signal) => {
            if (entry.child !== child) {
                return;
            }
            entry.child = undefined;
            const detail = lastStderrLine(entry.stderrTail);
            const base = `ssh process exited unexpectedly${code !== null ? ` with code ${code}` : ''}${signal ? ` signal ${signal}` : ''}`;
            const message = detail ? `${base}: ${detail}` : base;
            const failure = PERMANENT_SSH_ERROR.test(entry.stderrTail)
                ? new PermanentSshError(message)
                : new Error(message);
            this.handleChildFailure(entry, failure);
        });
        child.once('error', (error) => {
            if (entry.child !== child) {
                return;
            }
            entry.child = undefined;
            const failure = (error as NodeJS.ErrnoException).code === 'ENOENT'
                ? new PermanentSshError('ssh binary not found on PATH')
                : new Error(error.message);
            this.handleChildFailure(entry, failure);
        });
    }

    /** ssh died: fail the attempt in progress, or mark an online tunnel failed and retry. */
    private handleChildFailure(entry: ManagedSshConnection, failure: Error): void {
        if (entry.attemptAbort) {
            entry.attemptAbort.abort(failure);
            return;
        }
        this.recordFailure(entry, failure.message, failure instanceof PermanentSshError);
    }

    /**
     * Mark the server failed, schedule the next retry for a transient failure,
     * and log. Logging is bounded: warn on the first failure, when the remote
     * becomes unreachable, and then every SSH_FAILURE_LOG_EVERY attempts; the
     * rest go to debug, so a remote that is down for days costs a few lines an
     * hour instead of one error every 45 s.
     */
    private recordFailure(entry: ManagedSshConnection, message: string, permanent: boolean): void {
        entry.failures++;
        const failures = entry.failures;
        entry.state = {
            ...entry.state,
            status: 'failed',
            lastError: message,
            consecutiveFailures: failures,
            lastChecked: Date.now(),
        };
        const who = `${entry.server.id} (${entry.server.host})`;
        const logger = getLogger();
        if (permanent) {
            logger.warn(LogCategory.GENERAL, `SSH tunnel to ${who} failed and will not retry until you reconnect: ${message}`);
            return;
        }
        const delay = this.scheduleReconnect(entry);
        const next = delay === undefined ? '' : `; next retry in ${formatDelay(delay)}`;
        if (failures === 1) {
            logger.warn(LogCategory.GENERAL, `SSH tunnel to ${who} failed: ${message}${next}`);
        } else if (failures === SSH_UNREACHABLE_AFTER_FAILURES) {
            logger.warn(LogCategory.GENERAL, `SSH tunnel to ${who} is unreachable after ${failures} attempts: ${message}${next}. Retries back off up to ${formatDelay(this.maxReconnectBackoffMs)}; press Reconnect to retry now.`);
        } else if (failures > SSH_UNREACHABLE_AFTER_FAILURES && failures % SSH_FAILURE_LOG_EVERY === 0) {
            logger.warn(LogCategory.GENERAL, `SSH tunnel to ${who} still unreachable after ${failures} attempts: ${message}${next}`);
        } else {
            logger.debug(LogCategory.GENERAL, `SSH reconnect attempt ${failures} for ${who} failed: ${message}${next}`);
        }
    }

    /**
     * Retry after a transient failure. One timer per server; the delay doubles
     * up to maxReconnectBackoffMs, is spread by ±reconnectJitterRatio, and
     * resets after a success or a manual connect/reconnect. Returns the delay,
     * or undefined when no new retry was scheduled.
     */
    private scheduleReconnect(entry: ManagedSshConnection): number | undefined {
        if (this.disposed || entry.stopped || entry.reconnectTimer) {
            return undefined;
        }
        const base = entry.reconnectBackoffMs ?? this.initialReconnectBackoffMs;
        entry.reconnectBackoffMs = Math.min(base * 2, this.maxReconnectBackoffMs);
        const spread = 1 + this.reconnectJitterRatio * (2 * this.random() - 1);
        const delay = Math.max(0, Math.min(this.maxReconnectBackoffMs, Math.round(base * spread)));
        const generation = entry.generation;
        const timer = setTimeout(() => {
            if (entry.reconnectTimer === timer) {
                entry.reconnectTimer = undefined;
            }
            // An attempt already in flight reschedules itself if it fails.
            if (!this.isCurrent(entry, generation) || entry.stopped || entry.pending) {
                return;
            }
            // The failure was already recorded, logged and rescheduled by the attempt.
            void this.startAttempt(entry, true).catch(() => undefined);
        }, delay);
        timer.unref?.();
        entry.reconnectTimer = timer;
        entry.state.nextRetryAt = Date.now() + delay;
        return delay;
    }

    private getOrCreateConnection(server: SshRemoteServer): ManagedSshConnection {
        let entry = this.connections.get(server.id);
        if (!entry) {
            entry = {
                server,
                state: {
                    serverId: server.id,
                    host: server.host,
                    localPort: server.localPort,
                    status: 'idle',
                },
                generation: 0,
                stopped: false,
                failures: 0,
                stderrTail: '',
            };
            this.connections.set(server.id, entry);
        } else {
            entry.server = server;
        }
        return entry;
    }
}
