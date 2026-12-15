/**
 * Remote server registry, over the server's ServerService (Connect RPC).
 * The shapes below are what the dashboard works with; `fromProto*` map the
 * generated messages onto them.
 */

import { ConnectError } from '@connectrpc/connect';
import { create } from '@bufbuild/protobuf';
import { timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import {
    RunResponseSchema,
    RemoteServerAction,
    RemoteServerKind as Kind,
    RemoteServerStatus as Status,
    ServerService,
    type RemoteServer as RemoteServerMessage,
    type RemoteServerHealth as RemoteServerHealthMessage,
} from '@plusplusoneplusplus/coc-api';
import { createRpcClient } from '../api/rpc';
import { getApiBase } from './config';

export type RemoteServerKind = 'url' | 'devtunnel' | 'ssh';
export type RemoteServerRuntimeStatus = 'idle' | 'connecting' | 'online' | 'offline' | 'failed';

export interface BaseRemoteServer {
    /** Durable destination identity from health; separate from the connection alias. */
    serverIdentity?: string;
    id: string;
    label: string;
    kind: RemoteServerKind;
    addedAt: number;
    updatedAt: number;
    effectiveUrl?: string;
    status?: RemoteServerRuntimeStatus;
    localPort?: number;
    publicUrl?: string;
    lastChecked?: number;
    lastError?: string;
}

export interface UrlRemoteServer extends BaseRemoteServer { kind: 'url'; url: string }
export interface DevTunnelRemoteServer extends BaseRemoteServer { kind: 'devtunnel'; tunnelId: string }
export interface SshRemoteServer extends BaseRemoteServer {
    kind: 'ssh';
    /** SSH config alias, e.g. "ubuntu-arm". */
    host: string;
    /** Forwarded local port, e.g. 4000. */
    localPort: number;
}
export type RemoteServer = UrlRemoteServer | DevTunnelRemoteServer | SshRemoteServer;

export type RemoteServerInput =
    | { kind: 'url'; label: string; url: string }
    | { kind: 'devtunnel'; label: string; tunnelId: string }
    | { kind: 'ssh'; label: string; host: string; localPort: number };

export type RemoteServerPatch =
    | { label?: string; kind?: 'url'; url?: string }
    | { label?: string; kind?: 'devtunnel'; tunnelId?: string }
    | { label?: string; kind?: 'ssh'; host?: string; localPort?: number };

export interface RemoteServerHealth {
    serverIdentity?: string;
    serverId: string;
    status: 'checking' | 'online' | 'offline';
    kind: RemoteServerKind;
    effectiveUrl?: string;
    version?: string;
    commit?: string;
    serverName?: string;
    /** Seconds. */
    uptime?: number;
    processCount?: number;
    tunnelId?: string;
    localPort?: number;
    publicUrl?: string;
    lastChecked: number;
    error?: string;
}

export interface RemoteServerRuntime {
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

export interface RemoteServerRestartResponse {
    ok: boolean;
    message?: string;
}

/** The server whose registry to use: `apiBase` + `fetch` (an admin target), or the connected server. */
export interface ServerRegistryOwner {
    apiBase: string;
    fetch?: (url: string, init?: RequestInit) => Promise<Response>;
}

const KINDS: Record<RemoteServerKind, Kind> = { url: Kind.URL, devtunnel: Kind.DEV_TUNNEL, ssh: Kind.SSH };
const kindName = (kind: Kind): RemoteServerKind => kind === Kind.DEV_TUNNEL ? 'devtunnel' : kind === Kind.SSH ? 'ssh' : 'url';
const STATUS_NAMES: Partial<Record<Status, RemoteServerRuntimeStatus>> = {
    [Status.IDLE]: 'idle', [Status.CONNECTING]: 'connecting', [Status.ONLINE]: 'online', [Status.OFFLINE]: 'offline', [Status.FAILED]: 'failed',
};
const millis = (t: Timestamp | undefined) => t ? timestampDate(t).getTime() : undefined;
const opt = (value: string) => value || undefined;

export function fromProtoServer(s: RemoteServerMessage): RemoteServer {
    const base = {
        id: s.id, label: s.label, addedAt: millis(s.addedAt) ?? 0, updatedAt: millis(s.updatedAt) ?? 0,
        ...(s.serverIdentity ? { serverIdentity: s.serverIdentity } : {}),
        ...(s.effectiveUrl ? { effectiveUrl: s.effectiveUrl } : {}),
        ...(STATUS_NAMES[s.status] ? { status: STATUS_NAMES[s.status] } : {}),
        ...(s.publicUrl ? { publicUrl: s.publicUrl } : {}),
        ...(s.lastCheckedAt ? { lastChecked: millis(s.lastCheckedAt) } : {}),
        ...(s.lastError ? { lastError: s.lastError } : {}),
    };
    switch (kindName(s.kind)) {
        case 'devtunnel': return { ...base, kind: 'devtunnel', tunnelId: s.address, ...(s.localPort ? { localPort: s.localPort } : {}) };
        case 'ssh': return { ...base, kind: 'ssh', host: s.address, localPort: s.localPort };
        default: return { ...base, kind: 'url', url: s.address, ...(s.localPort ? { localPort: s.localPort } : {}) };
    }
}

/** `tunnelId` is the Dev Tunnel the check was for; health doesn't echo it. */
export function fromProtoHealth(h: RemoteServerHealthMessage, tunnelId?: string): RemoteServerHealth {
    const kind = kindName(h.kind);
    return {
        serverId: h.serverId, status: h.online ? 'online' : 'offline', kind,
        lastChecked: millis(h.checkedAt) ?? Date.now(),
        ...(h.serverIdentity ? { serverIdentity: h.serverIdentity } : {}),
        ...(h.effectiveUrl ? { effectiveUrl: h.effectiveUrl } : {}),
        ...(h.version ? { version: h.version } : {}),
        ...(h.commit ? { commit: h.commit } : {}),
        ...(h.serverName ? { serverName: h.serverName } : {}),
        ...(h.online ? { uptime: Number(h.uptimeSeconds) } : {}),
        ...(h.online ? { processCount: h.processCount } : {}),
        ...(tunnelId ? { tunnelId } : {}),
        ...(h.localPort ? { localPort: h.localPort } : {}),
        ...(h.publicUrl ? { publicUrl: h.publicUrl } : {}),
        ...(h.error ? { error: h.error } : {}),
    };
}

function toRuntime(s: RemoteServer): RemoteServerRuntime {
    return {
        serverId: s.id, kind: s.kind, status: s.status ?? 'idle',
        ...(s.serverIdentity ? { serverIdentity: s.serverIdentity } : {}),
        ...(s.effectiveUrl ? { effectiveUrl: s.effectiveUrl } : {}),
        ...(s.kind === 'devtunnel' ? { tunnelId: s.tunnelId } : {}),
        ...(s.localPort ? { localPort: s.localPort } : {}),
        ...(s.publicUrl ? { publicUrl: s.publicUrl } : {}),
        ...(s.lastChecked ? { lastChecked: s.lastChecked } : {}),
        ...(s.lastError ? { lastError: s.lastError } : {}),
    };
}

const addressOf = (input: RemoteServerInput) => input.kind === 'url' ? input.url : input.kind === 'devtunnel' ? input.tunnelId : input.host;

/** Calls the registry's RPC service; a Connect error becomes a plain Error with the server's message. */
async function rpc<T>(owner: ServerRegistryOwner | undefined, call: (client: ReturnType<typeof clientFor>) => Promise<T>): Promise<T> {
    try {
        return await call(clientFor(owner));
    } catch (error) {
        if (error instanceof ConnectError) {throw new Error(error.rawMessage || error.message);}
        throw error;
    }
}

function clientFor(owner: ServerRegistryOwner | undefined) {
    return createRpcClient(ServerService, owner ?? { apiBase: getApiBase() });
}

/** The id the dashboard uses for this server in a transfer endpoint. */
export const LOCAL_TRANSFER_SERVER_ID = 'local';

export interface CherryPickTransferEndpoint {
    serverId?: string | null;
    workspaceId: string;
}

export interface CherryPickTransferRequest {
    source: CherryPickTransferEndpoint & { commitHash?: string; commitHashes?: string[] };
    target: CherryPickTransferEndpoint & { stashAndContinue?: boolean };
}

const transferServerId = (id: string | null | undefined) => (id && id !== LOCAL_TRANSFER_SERVER_ID ? id : '');

/**
 * Cross-clone cherry-pick (ServerService.TransferCommits): this server
 * exports the commits from the source (this server or a remote) and applies
 * them on the target. A refusal on the target (dirty tree, conflicts,
 * repo-mismatch) answers `result.success: false` with its flags.
 */
export async function cherryPickTransfer(req: CherryPickTransferRequest) {
    const shas = req.source.commitHashes ?? (req.source.commitHash ? [req.source.commitHash] : []);
    const r = await clientFor(undefined).transferCommits({
        sourceServerId: transferServerId(req.source.serverId),
        sourceRepoId: req.source.workspaceId,
        shas,
        targetServerId: transferServerId(req.target.serverId),
        targetRepoId: req.target.workspaceId,
        stash: req.target.stashAndContinue === true,
    });
    const result = r.result ?? create(RunResponseSchema, { success: false, message: 'No result' });
    return {
        target: { server: { id: transferServerId(req.target.serverId) || LOCAL_TRANSFER_SERVER_ID, label: r.targetServerLabel } },
        result,
    };
}

const LEGACY_REGISTRY_KEY = 'coc-remote-servers';
const MIGRATION_DONE_KEY = 'coc-remote-servers-api-migrated';

interface LegacyRemoteServer {
    id?: string;
    label?: string;
    url?: string;
    addedAt?: number;
}

let migrationPromise: Promise<void> | undefined;

function stripTrailingSlash(url: string): string {
    return url.replace(/\/+$/, '');
}

/** The connected server's registry as it stands, without the one-time localStorage import. */
export async function fetchRemoteServers(): Promise<RemoteServer[]> {
    return fetchRemoteServersWithoutMigration();
}

async function fetchRemoteServersWithoutMigration(): Promise<RemoteServer[]> {
    return rpc(undefined, async c => (await c.listRemoteServers({})).servers.map(fromProtoServer));
}

function loadLegacyServers(): LegacyRemoteServer[] {
    try {
        const raw = localStorage.getItem(LEGACY_REGISTRY_KEY);
        const parsed = raw ? JSON.parse(raw) as unknown : [];
        return Array.isArray(parsed) ? parsed.filter((item): item is LegacyRemoteServer => {
            return typeof item === 'object'
                && item !== null
                && typeof (item as LegacyRemoteServer).url === 'string'
                && typeof (item as LegacyRemoteServer).label === 'string';
        }) : [];
    } catch {
        return [];
    }
}

async function migrateLegacyRemoteServers(): Promise<void> {
    try {
        if (localStorage.getItem(MIGRATION_DONE_KEY) === 'true') {
            return;
        }
    } catch {
        return;
    }

    const legacy = loadLegacyServers();
    if (legacy.length === 0) {
        try {
            localStorage.setItem(MIGRATION_DONE_KEY, 'true');
        } catch {
            // If localStorage is unavailable, retrying the no-op migration on next load is safe.
        }
        return;
    }

    const existing = await fetchRemoteServersWithoutMigration();
    const existingUrls = new Set(existing.filter((s): s is UrlRemoteServer => s.kind === 'url').map(s => stripTrailingSlash(s.url)));
    for (const server of legacy) {
        const url = stripTrailingSlash(server.url!.trim());
        if (!url || existingUrls.has(url)) {
            continue;
        }
        await addRemoteServerWithoutMigration({
            kind: 'url',
            label: server.label!.trim() || url,
            url,
        });
        existingUrls.add(url);
    }

    try {
        localStorage.setItem(MIGRATION_DONE_KEY, 'true');
    } catch {
        // A failed marker write means the migration may retry next load.
    }
}

async function ensureMigrated(): Promise<void> {
    if (!migrationPromise) {
        migrationPromise = migrateLegacyRemoteServers().finally(() => {
            migrationPromise = undefined;
        });
    }
    await migrationPromise;
}

async function addRemoteServerWithoutMigration(input: RemoteServerInput, owner?: ServerRegistryOwner): Promise<RemoteServer> {
    return rpc(owner, async c => {
        const { server } = await c.createRemoteServer({
            kind: KINDS[input.kind], label: input.label, address: addressOf(input), localPort: input.kind === 'ssh' ? input.localPort : 0,
        });
        if (!server) {throw new Error('The server did not return the new remote');}
        return fromProtoServer(server);
    });
}

/**
 * Registry operations default to the page-origin server, which also owns the
 * one-time localStorage migration. Pass `owner` to manage another server's
 * registry (Desktop Admin targeting a remote); it is never migrated into.
 */
export async function listRemoteServers(owner?: ServerRegistryOwner): Promise<RemoteServer[]> {
    if (owner) {return rpc(owner, async c => (await c.listRemoteServers({})).servers.map(fromProtoServer));}
    await ensureMigrated();
    return fetchRemoteServersWithoutMigration();
}

export async function getRemoteServers(): Promise<RemoteServer[]> {
    return listRemoteServers();
}

export async function addRemoteServer(input: RemoteServerInput, owner?: ServerRegistryOwner): Promise<RemoteServer> {
    if (!owner) {await ensureMigrated();}
    return addRemoteServerWithoutMigration(input, owner);
}

export async function updateRemoteServer(id: string, patch: RemoteServerPatch, owner?: ServerRegistryOwner): Promise<RemoteServer> {
    if (!owner) {await ensureMigrated();}
    const paths: string[] = [];
    let address = '';
    let localPort = 0;
    if (patch.label !== undefined) {paths.push('label');}
    const value = 'url' in patch ? patch.url : 'tunnelId' in patch ? patch.tunnelId : 'host' in patch ? patch.host : undefined;
    if (value !== undefined) { paths.push('address'); address = value; }
    if ('localPort' in patch && patch.localPort !== undefined) { paths.push('local_port'); localPort = patch.localPort; }
    return rpc(owner, async c => {
        const { server } = await c.updateRemoteServer({ server: { id, label: patch.label ?? '', address, localPort }, updateMask: { paths } });
        if (!server) {throw new Error(`Remote server not found: ${id}`);}
        return fromProtoServer(server);
    });
}

export async function removeRemoteServer(id: string, owner?: ServerRegistryOwner): Promise<void> {
    if (!owner) {await ensureMigrated();}
    await rpc(owner, c => c.deleteRemoteServer({ id }));
}

export async function testRemoteServer(input: RemoteServerInput, owner?: ServerRegistryOwner): Promise<RemoteServerHealth> {
    return rpc(owner, async c => {
        const { health } = await c.createRemoteServer({
            kind: KINDS[input.kind], label: input.label, address: addressOf(input), localPort: input.kind === 'ssh' ? input.localPort : 0, validateOnly: true,
        });
        if (!health) {throw new Error('The server did not return a health check');}
        return fromProtoHealth(health, input.kind === 'devtunnel' ? input.tunnelId : undefined);
    });
}

export async function getServerHealth(server: RemoteServer, owner?: ServerRegistryOwner): Promise<RemoteServerHealth> {
    return rpc(owner, async c => {
        const { health } = await c.getRemoteServer({ id: server.id });
        if (!health) {throw new Error(`No health for ${server.id}`);}
        return fromProtoHealth(health, server.kind === 'devtunnel' ? server.tunnelId : undefined);
    });
}

export async function reconnectServer(id: string, owner?: ServerRegistryOwner): Promise<RemoteServerRuntime> {
    return rpc(owner, async c => {
        const { server } = await c.runRemoteServer({ id, action: RemoteServerAction.RECONNECT });
        if (!server) {throw new Error(`Remote server not found: ${id}`);}
        return toRuntime(fromProtoServer(server));
    });
}

export async function restartServer(id: string, owner?: ServerRegistryOwner): Promise<RemoteServerRestartResponse> {
    return rpc(owner, async c => {
        const { message } = await c.runRemoteServer({ id, action: RemoteServerAction.RESTART });
        return { ok: true, ...(message ? { message } : {}) };
    });
}

export function getServerEndpoint(server: RemoteServer): string | undefined {
    return server.kind === 'url' ? server.url : server.effectiveUrl;
}
