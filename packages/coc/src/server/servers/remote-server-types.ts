/** Remote server records and their runtime state. */
export type RemoteServerKind = 'url' | 'devtunnel' | 'ssh';

export type RemoteServerRuntimeStatus = 'idle' | 'connecting' | 'online' | 'offline' | 'failed';

export interface BaseRemoteServer {
    id: string;
    label: string;
    kind: RemoteServerKind;
    /** The identity the server last answered with; kept while it is offline, dropped when its address changes. */
    knownIdentity?: string;
    addedAt: number;
    updatedAt: number;
}

export interface UrlRemoteServer extends BaseRemoteServer {
    kind: 'url';
    url: string;
}

export interface DevTunnelRemoteServer extends BaseRemoteServer {
    kind: 'devtunnel';
    tunnelId: string;
}

export interface SshRemoteServer extends BaseRemoteServer {
    kind: 'ssh';
    host: string;
    localPort: number;
    /** Identity learned through a forward started by this server. */
    expectedIdentity?: string;
}

export type RemoteServer = UrlRemoteServer | DevTunnelRemoteServer | SshRemoteServer;

export interface RemoteServerRuntime {
    /** Durable destination identity from health; separate from the connection alias. */
    serverIdentity?: string;
    serverId: string;
    kind: RemoteServerKind;
    effectiveUrl?: string;
    status: RemoteServerRuntimeStatus;
    tunnelId?: string;
    localPort?: number;
    publicUrl?: string;
    lastChecked?: number;
    lastError?: string;
}

export type RemoteServerWithRuntime = RemoteServer & Partial<Omit<RemoteServerRuntime, 'serverId' | 'kind'>>;

export interface RemoteServerHealth {
    /** Durable destination identity from health; separate from the connection alias. */
    serverIdentity?: string;
    serverId: string;
    status: 'checking' | 'online' | 'offline';
    kind: RemoteServerKind;
    effectiveUrl?: string;
    version?: string;
    commit?: string;
    serverName?: string;
    uptime?: number;
    processCount?: number;
    tunnelId?: string;
    localPort?: number;
    publicUrl?: string;
    lastChecked: number;
    error?: string;
}
