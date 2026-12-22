import { randomUUID } from 'crypto';
import type { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { DocumentCollection } from '../storage/document-collection';
import { legacySshIdentities } from './ssh-identity-migration';
import { getServerLogger } from '../logging/server-logger';
import type {
    DevTunnelRemoteServer,
    RemoteServer,
    RemoteServerCreateInput,
    RemoteServerUpdateInput,
    SshRemoteServer,
    UrlRemoteServer,
} from './remote-server-types';

const COLLECTION = 'remote-servers';
/** Remote servers belong to the machine, not to a workspace. */
const GLOBAL = '';

function stripTrailingSlash(url: string): string {
    return url.replace(/\/+$/, '');
}

function requireObject(value: unknown, message = 'Request body must be a JSON object'): Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new Error(message);
    }
    return value as Record<string, unknown>;
}

function normalizeLabel(label: unknown): string {
    if (typeof label !== 'string') {
        throw new Error('label must be a string');
    }
    const trimmed = label.trim();
    if (!trimmed) {
        throw new Error('label is required');
    }
    return trimmed;
}

export function normalizeRemoteServerUrl(value: unknown): string {
    if (typeof value !== 'string') {
        throw new Error('url must be a string');
    }
    const trimmed = stripTrailingSlash(value.trim());
    if (!trimmed) {
        throw new Error('url is required');
    }
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new Error('url must be a valid absolute URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('url must use http or https');
    }
    return parsed.toString().replace(/\/+$/, '');
}

export function normalizeTunnelId(value: unknown): string {
    if (typeof value !== 'string') {
        throw new Error('tunnelId must be a string');
    }
    const trimmed = value.trim();
    if (!trimmed) {
        throw new Error('tunnelId is required');
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(trimmed)) {
        throw new Error('tunnelId may contain only letters, numbers, dots, underscores, and hyphens');
    }
    return trimmed;
}

export function normalizeSshHost(value: unknown): string {
    if (typeof value !== 'string') {
        throw new Error('host must be a string');
    }
    const trimmed = value.trim();
    if (!trimmed) {
        throw new Error('host is required');
    }
    return trimmed;
}

export function normalizeSshLocalPort(value: unknown): number {
    const num = typeof value === 'string' ? parseInt(value, 10) : value;
    if (typeof num !== 'number' || !Number.isInteger(num) || num < 1 || num > 65535) {
        throw new Error('localPort must be an integer between 1 and 65535');
    }
    return num;
}

function buildCreateInput(value: unknown): RemoteServerCreateInput {
    const body = requireObject(value);
    const kind = body.kind;
    if (kind === 'url') {
        return { kind, label: normalizeLabel(body.label), url: normalizeRemoteServerUrl(body.url) };
    }
    if (kind === 'devtunnel') {
        return { kind, label: normalizeLabel(body.label), tunnelId: normalizeTunnelId(body.tunnelId) };
    }
    if (kind === 'ssh') {
        return { kind, label: normalizeLabel(body.label), host: normalizeSshHost(body.host), localPort: normalizeSshLocalPort(body.localPort) };
    }
    throw new Error('kind must be "url", "devtunnel", or "ssh"');
}

function buildUpdateInput(value: unknown): RemoteServerUpdateInput {
    const body = requireObject(value);
    const patch: RemoteServerUpdateInput = {};
    if ('label' in body) {
        patch.label = normalizeLabel(body.label);
    }
    if ('kind' in body) {
        if (body.kind !== 'url' && body.kind !== 'devtunnel' && body.kind !== 'ssh') {
            throw new Error('kind must be "url", "devtunnel", or "ssh"');
        }
        patch.kind = body.kind;
    }
    if ('url' in body) {
        (patch as { url?: string }).url = normalizeRemoteServerUrl(body.url);
    }
    if ('tunnelId' in body) {
        (patch as { tunnelId?: string }).tunnelId = normalizeTunnelId(body.tunnelId);
    }
    if ('host' in body) {
        (patch as { host?: string }).host = normalizeSshHost(body.host);
    }
    if ('localPort' in body) {
        (patch as { localPort?: number }).localPort = normalizeSshLocalPort(body.localPort);
    }
    if (!('label' in patch) && !('kind' in patch) && !('url' in patch) && !('tunnelId' in patch) && !('host' in patch) && !('localPort' in patch)) {
        throw new Error('Request body must contain at least one editable field');
    }
    return patch;
}

/**
 * Saved remote servers. Machine-global records in the `remote-servers`
 * collection of the SQLite `documents` table, listed oldest first.
 */
export class RemoteServerStore {
    private readonly docs: DocumentCollection<RemoteServer>;
    private cached: RemoteServer[] | undefined;

    constructor(db: NativeDatabase) {
        this.docs = new DocumentCollection<RemoteServer>(db, COLLECTION);
        try {
            const sshServers = this.list().filter((server): server is SshRemoteServer => server.kind === 'ssh');
            const identities = legacySshIdentities(db, sshServers);
            this.docs.transaction(() => {
                for (const [id, identity] of identities) {
                    const server = this.get(id);
                    if (server?.kind === 'ssh') this.rememberSshIdentity(server, identity);
                }
            });
        } catch (error) {
            this.cached = undefined;
            getServerLogger().warn({ error }, 'Could not recover legacy SSH server identities');
        }
    }

    /**
     * Every registered server, oldest first. Kept in memory: this store is the
     * only writer, and the list is read on hot paths (each remote list, each
     * sandbox thread lookup), where a synchronous SQLite read can wait behind
     * the busy writer.
     */
    list(): RemoteServer[] {
        this.cached ??= this.docs.list(GLOBAL).sort((a, b) => a.addedAt - b.addedAt || a.id.localeCompare(b.id));
        return [...this.cached];
    }

    get(id: string): RemoteServer | undefined {
        return this.list().find(server => server.id === id);
    }

    create(value: unknown): RemoteServer {
        const input = buildCreateInput(value);
        const now = Date.now();
        let server: RemoteServer;
        if (input.kind === 'url') {
            server = { id: randomUUID(), kind: 'url', label: input.label, url: input.url, addedAt: now, updatedAt: now };
        } else if (input.kind === 'devtunnel') {
            server = { id: randomUUID(), kind: 'devtunnel', label: input.label, tunnelId: input.tunnelId, addedAt: now, updatedAt: now };
        } else {
            server = { id: randomUUID(), kind: 'ssh', label: input.label, host: input.host, localPort: input.localPort, addedAt: now, updatedAt: now };
        }
        this.docs.put(GLOBAL, server.id, server);
        this.cached = undefined;
        return server;
    }

    validateCreate(value: unknown): RemoteServerCreateInput {
        return buildCreateInput(value);
    }

    update(id: string, value: unknown): RemoteServer {
        const patch = buildUpdateInput(value);
        const next = this.docs.update(GLOBAL, id, server => {
            if (!server) {
                throw new Error(`Remote server not found: ${id}`);
            }
            const kind = patch.kind ?? server.kind;
            const label = patch.label ?? server.label;
            if (kind === 'url') {
                const url = (patch as { url?: string }).url ?? (server.kind === 'url' ? server.url : undefined);
                if (!url) {
                    throw new Error('url is required when kind is "url"');
                }
                return { id: server.id, kind, label, url, addedAt: server.addedAt, updatedAt: Date.now() } satisfies UrlRemoteServer;
            }
            if (kind === 'devtunnel') {
                const tunnelId = (patch as { tunnelId?: string }).tunnelId ?? (server.kind === 'devtunnel' ? server.tunnelId : undefined);
                if (!tunnelId) {
                    throw new Error('tunnelId is required when kind is "devtunnel"');
                }
                return { id: server.id, kind, label, tunnelId, addedAt: server.addedAt, updatedAt: Date.now() } satisfies DevTunnelRemoteServer;
            }
            // kind === 'ssh'
            const host = (patch as { host?: string }).host ?? (server.kind === 'ssh' ? server.host : undefined);
            if (!host) {
                throw new Error('host is required when kind is "ssh"');
            }
            const localPort = (patch as { localPort?: number }).localPort ?? (server.kind === 'ssh' ? server.localPort : undefined);
            if (localPort === undefined) {
                throw new Error('localPort is required when kind is "ssh"');
            }
            const expectedIdentity = server.kind === 'ssh' && server.host === host && server.localPort === localPort
                ? server.expectedIdentity : undefined;
            return { id: server.id, kind, label, host, localPort, expectedIdentity, addedAt: server.addedAt, updatedAt: Date.now() } satisfies SshRemoteServer;
        });
        this.cached = undefined;
        return next!;
    }

    rememberSshIdentity(server: SshRemoteServer, identity: string): void {
        const current = this.get(server.id);
        if (current?.kind !== 'ssh' || current.host !== server.host || current.localPort !== server.localPort
            || current.expectedIdentity === identity) {
            return;
        }
        this.docs.put(GLOBAL, current.id, { ...current, expectedIdentity: identity });
        this.cached = undefined;
    }

    remove(id: string): RemoteServer | undefined {
        const docs = this.docs;
        this.cached = undefined;
        return docs.transaction(() => {
            const removed = docs.get(GLOBAL, id);
            if (removed) docs.delete(GLOBAL, id);
            return removed;
        });
    }
}
