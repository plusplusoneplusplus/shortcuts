import { createRemoteServerConnections } from '@plusplusoneplusplus/coc-native';
import type { DevTunnelConnector } from './devtunnel-connector';
import type { SshConnector } from './ssh-connector';
import { checkRemoteServerHealth, requestRemoteServerRestart, type RemoteRestartResult } from './remote-server-health';
import type {
    DevTunnelRemoteServer,
    RemoteServer,
    RemoteServerHealth,
    RemoteServerRuntime,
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

/** What the rest of the server does with the remote servers, whichever process owns them. */
export interface RemoteServerRuntimeApi {
    /** The servers as they are known now; starts health probes in the background. */
    list(): RemoteServerWithRuntime[];
    getServer(id: string): RemoteServer | undefined;
    create(input: unknown): Promise<RemoteServerWithRuntime>;
    update(id: string, input: unknown): Promise<RemoteServerWithRuntime | undefined>;
    remove(id: string): boolean | Promise<boolean>;
    /** The health of a server that is not saved. */
    test(input: unknown): Promise<RemoteServerHealth>;
    reconnect(id: string): Promise<RemoteServerRuntime | undefined>;
    restart(id: string): Promise<RemoteServerRestartOutcome | undefined>;
    healthById(id: string): Promise<RemoteServerHealth | undefined>;
}

export class RemoteServerRuntimeService implements RemoteServerRuntimeApi {
    /** Health answers, the probes that still count, and stale tunnels. */
    private readonly connections = createRemoteServerConnections();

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

    async test(value: unknown): Promise<RemoteServerHealth> {
        const input = this.options.store.validateCreate(value);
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
        try {
            return await this.healthForServer(server);
        } finally {
            // The test's own `ssh` would hold the local port, so the server
            // added after it could not forward there.
            this.options.sshConnector?.disconnect(server.id);
        }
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
        const probe = this.connections.beginProbe(server.id);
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
        if (this.connections.isCurrent(server.id, probe)) {
            const before = this.toRuntime(server);
            if (server.kind === 'ssh' && adoptedToken !== this.options.sshConnector?.adoptedHealthToken?.(server.id)) {
                this.connections.endProbe(server.id);
                return { serverId: server.id, kind: 'ssh', status: 'offline', localPort: server.localPort,
                    lastChecked: health.lastChecked, error: 'The SSH connection changed during the health check.' };
            }
            if (server.kind === 'ssh' && this.options.sshConnector?.observeAdoptedHealth?.(
                server.id, health.status === 'online' ? health.serverIdentity : undefined,
            ) === false) {
                health = { serverId: server.id, kind: 'ssh', status: 'offline', localPort: server.localPort,
                    lastChecked: health.lastChecked, error: 'The existing SSH tunnel no longer reaches the saved server identity.' };
            }
            this.connections.endProbe(server.id, JSON.stringify(health));
            // Saved, so the server is still known as itself while it is down, also after a restart here.
            if (health.status === 'online' && health.serverIdentity && health.serverIdentity !== server.knownIdentity) {
                this.options.store.rememberKnownIdentity(server, health.serverIdentity);
            }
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
     * a few times in a row: it can stay alive after sleep, a network change or a
     * host re-host while its forward reaches nothing. Runs in the background
     * so the health answer is not delayed; the connector shares any attempt
     * already in flight.
     */
    private recoverStaleTunnel(server: DevTunnelRemoteServer, health: RemoteServerHealth): void {
        const { tunnelId } = server;
        const connected = this.options.connector.getState(tunnelId).status === 'online';
        if (!this.connections.tunnelProbed(tunnelId, health.status === 'online', connected)) return;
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
        const state = server.kind === 'ssh' ? this.options.sshConnector?.getState(server.id)
            : server.kind === 'devtunnel' ? this.options.connector.getState(server.tunnelId) : undefined;
        return JSON.parse(this.connections.runtime(JSON.stringify(server), JSON.stringify(state ?? null))) as RemoteServerRuntime;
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
            if ((server.kind !== 'url' && this.toRuntime(server).status !== 'online')
                || !this.connections.claimListedProbe(server.id, now, fresh)) {
                continue;
            }
            void this.healthForServer(server)
                .catch(() => {
                    // checkRemoteServerHealth never rejects; this is defensive only.
                })
                .finally(() => {
                    this.connections.listedProbeDone(server.id);
                });
        }
    }

    private cleanupChangedRuntime(before: RemoteServer, updated: RemoteServer): void {
        this.connections.forget(before.id);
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
        this.connections.forget(removed.id);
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
