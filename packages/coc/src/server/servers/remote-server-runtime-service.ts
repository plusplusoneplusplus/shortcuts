import type { DevTunnelConnector } from './devtunnel-connector';
import type { SshConnector, SshConnectionState } from './ssh-connector';
import { checkRemoteServerHealth, requestRemoteServerRestart, type RemoteRestartResult } from './remote-server-health';
import type {
    DevTunnelRemoteServer,
    RemoteServer,
    RemoteServerCreateInput,
    RemoteServerHealth,
    RemoteServerRuntime,
    RemoteServerRuntimeStatus,
    RemoteServerWithRuntime,
    SshRemoteServer,
} from './remote-server-types';
import { RemoteServerStore } from './remote-server-store';
import { getServerLogger } from '../logging/server-logger';

export interface RemoteServerRuntimeServiceOptions {
    store: RemoteServerStore;
    connector: DevTunnelConnector;
    sshConnector?: SshConnector;
    getLocalBaseUrl?: () => string | undefined;
    requestTimeoutMs?: number;
    /**
     * A background health probe changed what `list()` reports for a server
     * (its observed destination identity or status). `list()` answers from the
     * cache before probing, so without this signal a dashboard that loaded while
     * the cache was cold keeps an identity-less server forever.
     */
    onRuntimeObserved?: (serverId: string) => void;
    /** How long a background health probe started by `list()` stays fresh. Default {@link LIST_HEALTH_REFRESH_MS}. */
    listHealthRefreshMs?: number;
}

type HealthCache = Map<string, RemoteServerHealth>;

/**
 * Consecutive failed health probes through a DevTunnel the connector still
 * calls online before it is treated as stale and reconnected. `devtunnel
 * connect` can stay alive after sleep, a network change, or a host re-host
 * while its forward no longer reaches the remote, and `connect()` short-circuits
 * on a live child, so without this the server stays unreachable until a manual
 * Reconnect.
 */
export const STALE_TUNNEL_HEALTH_MISSES = 2;

/**
 * `list()` is called on hot paths (every ListRemoteServers, every sandbox
 * thread lookup), so it starts at most one background health probe per server
 * in this window instead of one per call.
 */
export const LIST_HEALTH_REFRESH_MS = 15_000;

export interface RemoteServerRestartOutcome {
    server: RemoteServer;
    result: RemoteRestartResult;
}

export class RemoteServerActionError extends Error {
    constructor(
        readonly statusCode: number,
        message: string,
    ) {
        super(message);
    }
}

/** Map a cached url health probe onto the runtime status vocabulary. */
function urlRuntimeStatus(health: RemoteServerHealth | undefined): RemoteServerRuntimeStatus {
    if (!health) {
        return 'idle';
    }
    return health.status === 'online' ? 'online' : 'offline';
}

export class RemoteServerRuntimeService {
    private readonly healthCache: HealthCache = new Map();
    private readonly healthProbes = new Map<string, symbol>();
    private readonly healthInFlight = new Set<string>();
    /** Per server: when `list()` last started a background probe. */
    private readonly listProbeAt = new Map<string, number>();
    /** Per tunnel ID: failed probes in a row while the connector reports online. */
    private readonly staleTunnelMisses = new Map<string, number>();

    constructor(private readonly options: RemoteServerRuntimeServiceOptions) {}

    list(): RemoteServerWithRuntime[] {
        const servers = this.options.store.list();
        const decorated = servers.map(server => this.decorate(server));
        this.refreshHealth(servers);
        return decorated;
    }

    getServer(id: string): RemoteServer | undefined {
        return this.options.store.get(id);
    }

    validateCreate(value: unknown): RemoteServerCreateInput {
        return this.options.store.validateCreate(value);
    }

    async create(value: unknown): Promise<RemoteServerWithRuntime> {
        const server = this.options.store.create(value);
        await this.connectManaged(server);
        if (server.kind === 'url') {
            await this.healthForServer(server, { announce: false });
        }
        return this.decorate(server);
    }

    async update(id: string, value: unknown): Promise<RemoteServerWithRuntime | undefined> {
        const before = this.options.store.get(id);
        if (!before) {
            return undefined;
        }

        const updated = this.options.store.update(id, value);
        this.cleanupChangedRuntime(before, updated);
        await this.connectManaged(updated);
        if (updated.kind === 'url') {
            await this.healthForServer(updated, { announce: false });
        }
        return this.decorate(updated);
    }

    remove(id: string): boolean {
        const removed = this.options.store.remove(id);
        if (!removed) {
            return false;
        }
        this.cleanupRemovedRuntime(removed);
        return true;
    }

    async test(input: RemoteServerCreateInput): Promise<RemoteServerHealth> {
        if (input.kind === 'url') {
            return checkRemoteServerHealth({
                serverId: 'test',
                kind: 'url',
                baseUrl: input.url,
            });
        }
        if (input.kind === 'devtunnel') {
            const server: DevTunnelRemoteServer = {
                id: 'test',
                label: input.label,
                kind: 'devtunnel',
                tunnelId: input.tunnelId,
                addedAt: Date.now(),
                updatedAt: Date.now(),
            };
            return this.healthForServer(server);
        }
        const server: SshRemoteServer = {
            id: 'test',
            label: input.label,
            kind: 'ssh',
            host: input.host,
            localPort: input.localPort,
            addedAt: Date.now(),
            updatedAt: Date.now(),
        };
        return this.healthForServer(server);
    }

    async connect(id: string): Promise<RemoteServerRuntime | undefined> {
        const server = this.options.store.get(id);
        if (!server) {
            return undefined;
        }
        this.assertManagedServer(server, 'connect');
        await this.connectManaged(server);
        return this.toRuntime(server);
    }

    async reconnect(id: string): Promise<RemoteServerRuntime | undefined> {
        const server = this.options.store.get(id);
        if (!server) {
            return undefined;
        }
        this.assertManagedServer(server, 'reconnect');
        if (server.kind === 'ssh') {
            if (this.options.sshConnector) {
                try {
                    await this.options.sshConnector.reconnect(server);
                } catch {
                    // Failed state is stored on the connector and returned below.
                }
            }
            return this.toRuntime(server);
        }
        try {
            await this.options.connector.reconnect(server.tunnelId);
        } catch {
            // Failed state is stored on the connector and returned below.
        }
        return this.toRuntime(server);
    }

    async restart(id: string): Promise<RemoteServerRestartOutcome | undefined> {
        const server = this.options.store.get(id);
        if (!server) {
            return undefined;
        }
        const { effectiveUrl } = this.toRuntime(server);
        if (!effectiveUrl) {
            throw new RemoteServerActionError(502, `Remote server "${server.label}" has no reachable endpoint to restart`);
        }
        return {
            server,
            result: await requestRemoteServerRestart(effectiveUrl),
        };
    }

    async healthById(id: string): Promise<RemoteServerHealth | undefined> {
        const server = this.options.store.get(id);
        if (!server) {
            return undefined;
        }
        return this.healthForServer(server);
    }

    runtimeById(id: string): RemoteServerRuntime | undefined {
        const server = this.options.store.get(id);
        if (!server) {
            return undefined;
        }
        return this.toRuntime(server);
    }

    /** `announce: false` for probes whose caller already reports the change (create/update). */
    async healthForServer(server: RemoteServer, { announce = true }: { announce?: boolean } = {}): Promise<RemoteServerHealth> {
        const probe = Symbol();
        this.healthProbes.set(server.id, probe);
        await this.connectManaged(server);
        const runtime = this.toRuntime(server);
        const adoptedToken = server.kind === 'ssh' ? this.options.sshConnector?.adoptedHealthToken?.(server.id) : undefined;
        const baseUrl = server.kind === 'url' ? server.url : runtime.effectiveUrl;
        let health = await checkRemoteServerHealth({
            serverId: server.id,
            kind: server.kind,
            baseUrl,
            tunnelId: server.kind === 'devtunnel' ? server.tunnelId : undefined,
            localPort: runtime.localPort,
            publicUrl: runtime.publicUrl,
            lastError: runtime.lastError,
        });
        // Updates/removals and newer probes revoke delayed results.
        if (this.healthProbes.get(server.id) === probe) {
            const before = this.toRuntime(server);
            if (server.kind === 'ssh' && adoptedToken !== this.options.sshConnector?.adoptedHealthToken?.(server.id)) {
                this.healthProbes.delete(server.id);
                return { serverId: server.id, kind: 'ssh', status: 'offline', localPort: server.localPort,
                    lastChecked: health.lastChecked, error: 'The SSH connection changed during the health check.' };
            }
            if (server.kind === 'ssh' && this.options.sshConnector?.observeAdoptedHealth?.(
                server.id, health.status === 'online' ? health.serverIdentity : undefined,
            ) === false) {
                health = { serverId: server.id, kind: 'ssh', status: 'offline', localPort: server.localPort,
                    lastChecked: health.lastChecked, error: 'The existing SSH tunnel no longer reaches the saved server identity.' };
            }
            this.healthCache.set(server.id, health);
            this.healthProbes.delete(server.id);
            const after = this.toRuntime(server);
            if (announce && (before.serverIdentity !== after.serverIdentity || before.status !== after.status)) {
                this.options.onRuntimeObserved?.(server.id);
            }
            if (server.kind === 'devtunnel') {
                this.recoverStaleTunnel(server, health);
            }
        }
        return health;
    }

    /**
     * Reconnect a tunnel whose `devtunnel connect` child is alive (so the
     * connector reports online) but whose forward fails health checks
     * {@link STALE_TUNNEL_HEALTH_MISSES} times in a row. Runs in the background
     * so the health answer is not delayed; the connector shares any attempt
     * already in flight.
     */
    private recoverStaleTunnel(server: DevTunnelRemoteServer, health: RemoteServerHealth): void {
        const { tunnelId } = server;
        if (health.status === 'online' || this.options.connector.getState(tunnelId).status !== 'online') {
            this.staleTunnelMisses.delete(tunnelId);
            return;
        }
        const misses = (this.staleTunnelMisses.get(tunnelId) ?? 0) + 1;
        if (misses < STALE_TUNNEL_HEALTH_MISSES) {
            this.staleTunnelMisses.set(tunnelId, misses);
            return;
        }
        this.staleTunnelMisses.delete(tunnelId);
        getServerLogger().child({ component: 'remote-servers' }).warn(
            { tunnelId, error: health.error },
            'DevTunnel fails health checks while connected; reconnecting',
        );
        void this.options.connector.reconnect(tunnelId)
            .catch(() => {
                // The failed state is stored on the connector; the next probe retries.
            })
            .finally(() => {
                this.options.onRuntimeObserved?.(server.id);
            });
    }

    toRuntime(server: RemoteServer): RemoteServerRuntime {
        if (server.kind === 'url') {
            const health = this.healthCache.get(server.id);
            return {
                serverId: server.id,
                kind: 'url',
                serverIdentity: health?.effectiveUrl === server.url ? health.serverIdentity : undefined,
                effectiveUrl: server.url,
                status: urlRuntimeStatus(health),
                lastChecked: health?.lastChecked,
                lastError: health?.status === 'online' ? undefined : health?.error,
            };
        }
        if (server.kind === 'ssh') {
            const state: SshConnectionState | undefined = this.options.sshConnector?.getState(server.id);
            return {
                serverId: server.id,
                kind: 'ssh',
                serverIdentity: this.identityAtEndpoint(server.id, state?.effectiveUrl),
                effectiveUrl: state?.effectiveUrl,
                status: state?.status ?? 'idle',
                localPort: server.localPort,
                lastChecked: state?.lastChecked,
                lastError: state?.lastError,
            };
        }
        const state = this.options.connector.getState(server.tunnelId);
        return {
            serverId: server.id,
            kind: 'devtunnel',
            serverIdentity: this.identityAtEndpoint(server.id, state.effectiveUrl),
            effectiveUrl: state.effectiveUrl,
            status: state.status,
            tunnelId: server.tunnelId,
            localPort: state.port,
            publicUrl: state.publicUrl,
            lastChecked: state.lastChecked,
            lastError: state.lastError,
        };
    }

    decorate(server: RemoteServer): RemoteServerWithRuntime {
        const runtime = this.toRuntime(server);
        return {
            ...server,
            serverIdentity: runtime.serverIdentity,
            effectiveUrl: runtime.effectiveUrl,
            status: runtime.status,
            tunnelId: server.kind === 'devtunnel' ? server.tunnelId : runtime.tunnelId,
            localPort: runtime.localPort,
            publicUrl: runtime.publicUrl,
            lastChecked: runtime.lastChecked,
            lastError: runtime.lastError,
        } as RemoteServerWithRuntime;
    }

    private identityAtEndpoint(serverId: string, endpoint: string | undefined): string | undefined {
        const health = this.healthCache.get(serverId);
        return endpoint && health?.effectiveUrl === endpoint ? health.serverIdentity : undefined;
    }

    private async connectManaged(server: RemoteServer): Promise<void> {
        if (server.kind === 'devtunnel') {
            try {
                await this.options.connector.connect(server.tunnelId);
            } catch {
                // The failed state is stored on the connector and returned to callers.
            }
            return;
        }
        if (server.kind === 'ssh' && this.options.sshConnector) {
            try {
                await this.options.sshConnector.connect(server);
            } catch {
                // The failed state is stored on the connector and returned to callers.
            }
        }
    }

    private refreshHealth(servers: RemoteServer[]): void {
        const now = Date.now();
        const fresh = this.options.listHealthRefreshMs ?? LIST_HEALTH_REFRESH_MS;
        for (const server of servers) {
            if (this.healthInFlight.has(server.id)
                || now - (this.listProbeAt.get(server.id) ?? -Infinity) < fresh
                || (server.kind !== 'url' && this.toRuntime(server).status !== 'online')) {
                continue;
            }
            this.listProbeAt.set(server.id, now);
            this.healthInFlight.add(server.id);
            void this.healthForServer(server)
                .catch(() => {
                    // checkRemoteServerHealth never rejects; this is defensive only.
                })
                .finally(() => {
                    this.healthInFlight.delete(server.id);
                });
        }
    }

    private cleanupChangedRuntime(before: RemoteServer, updated: RemoteServer): void {
        this.listProbeAt.delete(before.id);
        this.healthProbes.delete(before.id);
        this.healthCache.delete(before.id);
        if (before.kind === 'devtunnel' && (updated.kind !== 'devtunnel' || updated.tunnelId !== before.tunnelId)) {
            this.disconnectIfUnusedTunnel(before.tunnelId);
        }
        if (before.kind === 'ssh' && (
            updated.kind !== 'ssh'
            || updated.host !== before.host
            || updated.localPort !== before.localPort
        )) {
            this.options.sshConnector?.disconnect(before.id);
        }
    }

    private cleanupRemovedRuntime(removed: RemoteServer): void {
        this.listProbeAt.delete(removed.id);
        this.healthProbes.delete(removed.id);
        this.healthCache.delete(removed.id);
        if (removed.kind === 'devtunnel') {
            this.disconnectIfUnusedTunnel(removed.tunnelId);
        }
        if (removed.kind === 'ssh') {
            this.options.sshConnector?.disconnect(removed.id);
        }
    }

    private disconnectIfUnusedTunnel(tunnelId: string): void {
        const stillUsed = this.options.store.list().some(server => server.kind === 'devtunnel' && server.tunnelId === tunnelId);
        if (!stillUsed) {
            this.options.connector.disconnect(tunnelId);
        }
    }

    private assertManagedServer(server: RemoteServer, action: 'connect' | 'reconnect'): asserts server is DevTunnelRemoteServer | SshRemoteServer {
        if (server.kind === 'url') {
            throw new RemoteServerActionError(400, `Direct URL servers do not support ${action}`);
        }
    }
}
