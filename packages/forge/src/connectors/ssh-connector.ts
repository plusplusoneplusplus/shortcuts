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
    initialReconnectBackoffMs?: number;
    maxReconnectBackoffMs?: number;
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
    reconnectTimer?: ReturnType<typeof setTimeout>;
    stderrTail: string;
}

const STDERR_TAIL_LIMIT = 4_096;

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
    private disposed = false;

    constructor(options: SshConnectorOptions = {}) {
        this.processStarter = options.processStarter ?? startSshProcess;
        this.healthChecker = options.healthChecker ?? defaultHealthChecker;
        this.readinessTimeoutMs = options.readinessTimeoutMs ?? 15_000;
        this.readinessPollMs = options.readinessPollMs ?? 500;
        this.initialReconnectBackoffMs = options.initialReconnectBackoffMs ?? 2_000;
        this.maxReconnectBackoffMs = Math.max(this.initialReconnectBackoffMs, options.maxReconnectBackoffMs ?? 30_000);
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
     * rejects but keeps retrying in the background with capped exponential
     * backoff until it succeeds, the server is disconnected or removed, the
     * connector is disposed, or ssh reports an auth/config error.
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
        entry.reconnectBackoffMs = undefined;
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
        entry.reconnectBackoffMs = undefined;
        entry.state = {
            ...entry.state,
            status: 'idle',
            lastError: undefined,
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
    }

    private isCurrent(entry: ManagedSshConnection, generation: number): boolean {
        return !this.disposed
            && entry.generation === generation
            && this.connections.get(entry.server.id) === entry;
    }

    private startAttempt(entry: ManagedSshConnection): Promise<SshConnectionState> {
        const pending: Promise<SshConnectionState> = this.connectInternal(entry, entry.generation).finally(() => {
            if (entry.pending === pending) {
                entry.pending = undefined;
            }
        });
        entry.pending = pending;
        return pending;
    }

    private async connectInternal(entry: ManagedSshConnection, generation: number): Promise<SshConnectionState> {
        const server = entry.server;
        entry.state = {
            ...entry.state,
            serverId: server.id,
            host: server.host,
            localPort: server.localPort,
            status: 'connecting',
            lastError: undefined,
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
            entry.reconnectBackoffMs = undefined;
            this.clearReconnectTimer(entry);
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
            entry.state = {
                ...entry.state,
                status: 'failed',
                lastError: message,
                lastChecked: Date.now(),
            };
            if (!(reason instanceof PermanentSshError)) {
                this.scheduleReconnect(entry);
            }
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
        entry.state = {
            ...entry.state,
            status: 'failed',
            lastError: failure.message,
            lastChecked: Date.now(),
        };
        if (!(failure instanceof PermanentSshError)) {
            this.scheduleReconnect(entry);
        }
    }

    /**
     * Retry after a transient failure. One timer per server; the delay doubles
     * up to maxReconnectBackoffMs and resets after a successful connect.
     */
    private scheduleReconnect(entry: ManagedSshConnection): void {
        if (this.disposed || entry.stopped || entry.reconnectTimer) {
            return;
        }
        const delay = entry.reconnectBackoffMs ?? this.initialReconnectBackoffMs;
        entry.reconnectBackoffMs = Math.min(delay * 2, this.maxReconnectBackoffMs);
        const generation = entry.generation;
        const timer = setTimeout(() => {
            if (entry.reconnectTimer === timer) {
                entry.reconnectTimer = undefined;
            }
            // An attempt already in flight reschedules itself if it fails.
            if (!this.isCurrent(entry, generation) || entry.stopped || entry.pending) {
                return;
            }
            void this.startAttempt(entry).catch(() => {
                if (!this.isCurrent(entry, generation)) {
                    return;
                }
                getLogger().error(LogCategory.GENERAL, `SSH reconnect failed for ${entry.server.id} (${entry.server.host}): ${entry.state.lastError ?? 'unknown error'}`);
            });
        }, delay);
        timer.unref?.();
        entry.reconnectTimer = timer;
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
                stderrTail: '',
            };
            this.connections.set(server.id, entry);
        } else {
            entry.server = server;
        }
        return entry;
    }
}
