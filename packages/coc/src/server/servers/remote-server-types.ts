/** Remote server records, their runtime state, and the connector child-process seams. */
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

export type RemoteServerCreateInput =
    | { kind: 'url'; label: string; url: string }
    | { kind: 'devtunnel'; label: string; tunnelId: string }
    | { kind: 'ssh'; label: string; host: string; localPort: number };

export type RemoteServerUpdateInput =
    | { label?: string; kind?: 'url'; url?: string }
    | { label?: string; kind?: 'devtunnel'; tunnelId?: string }
    | { label?: string; kind?: 'ssh'; host?: string; localPort?: number };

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

export interface DevTunnelConnectionState {
    tunnelId: string;
    port?: number;
    effectiveUrl?: string;
    publicUrl?: string;
    status: RemoteServerRuntimeStatus;
    lastError?: string;
    startedAt?: number;
    lastChecked?: number;
}

export interface SshConnectionState {
    serverId: string;
    host: string;
    localPort: number;
    effectiveUrl?: string;
    status: RemoteServerRuntimeStatus;
    lastError?: string;
    startedAt?: number;
    lastChecked?: number;
    /** Failed attempts in a row since the last success, manual connect or reconnect. */
    consecutiveFailures?: number;
    /** When the next automatic retry runs (ms since epoch); absent when none is scheduled. */
    nextRetryAt?: number;
}

export interface ConnectorReadable {
    on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
}

export interface ManagedChildProcess {
    pid?: number;
    stdout?: ConnectorReadable | null;
    stderr?: ConnectorReadable | null;
    kill(signal?: NodeJS.Signals | number): boolean;
    once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
    once(event: 'error', listener: (error: Error) => void): this;
}

export type ProcessStarter = (command: string, args: string[]) => ManagedChildProcess;
export type HealthChecker = (url: string, signal?: AbortSignal) => Promise<boolean>;
