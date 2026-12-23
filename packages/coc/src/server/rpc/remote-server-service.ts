import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import {
    RemoteServerAction, RemoteServerHealthSchema, RemoteServerKind, RemoteServerSchema, RemoteServerStatus, type RemoteServer, type ServerService,
    type RemoteServerHealth as RemoteServerHealthMessage,
} from '@plusplusoneplusplus/coc-api';
import type { RemoteServerWithRuntime as RemoteServerJson, RemoteServerHealth, RemoteServerKind as KindJson } from '../servers/remote-server-types';
import { RemoteServerActionError } from '../servers/remote-server-runtime-service';
import type { RemoteServers } from '../servers/remote-servers';

export interface RemoteServerServiceDeps {
    remoteServers: RemoteServers;
}

const KIND: Record<KindJson, RemoteServerKind> = {
    url: RemoteServerKind.URL, devtunnel: RemoteServerKind.DEV_TUNNEL, ssh: RemoteServerKind.SSH,
};
const STATUS: Record<string, RemoteServerStatus> = {
    idle: RemoteServerStatus.IDLE, connecting: RemoteServerStatus.CONNECTING, online: RemoteServerStatus.ONLINE,
    offline: RemoteServerStatus.OFFLINE, failed: RemoteServerStatus.FAILED,
};

const addressOf = (s: RemoteServerJson) => s.kind === 'url' ? s.url : s.kind === 'devtunnel' ? s.tunnelId : s.host;

export function toRemoteServer(s: RemoteServerJson): RemoteServer {
    return create(RemoteServerSchema, {
        id: s.id, label: s.label, kind: KIND[s.kind] ?? RemoteServerKind.UNSPECIFIED, address: addressOf(s),
        localPort: s.localPort ?? 0, status: STATUS[s.status ?? 'idle'] ?? RemoteServerStatus.UNSPECIFIED,
        effectiveUrl: s.effectiveUrl ?? '', publicUrl: s.publicUrl ?? '', lastError: s.lastError ?? '',
        lastCheckedAt: ms(s.lastChecked), serverIdentity: s.serverIdentity ?? '', addedAt: ms(s.addedAt), updatedAt: ms(s.updatedAt),
    });
}

const ms = (value: number | undefined) => value ? timestampFromDate(new Date(value)) : undefined;

export function toRemoteServerHealth(h: RemoteServerHealth): RemoteServerHealthMessage {
    return create(RemoteServerHealthSchema, {
        serverId: h.serverId ?? '', online: h.status === 'online', kind: KIND[h.kind] ?? RemoteServerKind.UNSPECIFIED,
        effectiveUrl: h.effectiveUrl ?? '', publicUrl: h.publicUrl ?? '', localPort: h.localPort ?? 0,
        version: h.version ?? '', commit: h.commit ?? '', serverName: h.serverName ?? '', serverIdentity: h.serverIdentity ?? '',
        uptimeSeconds: BigInt(Math.max(0, Math.floor(h.uptime ?? 0))), processCount: h.processCount ?? 0, error: h.error ?? '',
        checkedAt: ms(h.lastChecked),
    });
}

/** The create/test body for a kind and address: the address goes in url, tunnelId or host. */
function input(kind: RemoteServerKind, label: string, address: string, localPort: number): Record<string, unknown> {
    switch (kind) {
        case RemoteServerKind.URL: return { kind: 'url', label, url: address };
        case RemoteServerKind.DEV_TUNNEL: return { kind: 'devtunnel', label, tunnelId: address };
        case RemoteServerKind.SSH: return { kind: 'ssh', label, host: address, localPort };
        default: throw new ConnectError('a kind is required', Code.InvalidArgument);
    }
}

const requireId = (id: string) => {
    if (!id) {throw new ConnectError('a server id is required', Code.InvalidArgument);}
    return id;
};

const notFound = (id: string) => new ConnectError(`server ${id} not found`, Code.NotFound);

/** Validation errors from the runtime are InvalidArgument; RemoteServerActionError keeps its HTTP meaning. */
function toConnectError(error: unknown, fallback = Code.InvalidArgument): ConnectError {
    if (error instanceof ConnectError) {return error;}
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof RemoteServerActionError) {
        const code = error.statusCode === 404 ? Code.NotFound
            : error.statusCode === 409 ? Code.FailedPrecondition
                : error.statusCode >= 500 ? Code.Unavailable : Code.InvalidArgument;
        return new ConnectError(message, code);
    }
    return new ConnectError(message, fallback);
}

async function guard<T>(run: () => T | Promise<T>, fallback = Code.InvalidArgument): Promise<T> {
    try {
        return await run();
    } catch (error) {
        throw toConnectError(error, fallback);
    }
}

type RemoteServerMethods = Pick<ServiceImpl<typeof ServerService>,
    'listRemoteServers' | 'getRemoteServer' | 'createRemoteServer' | 'updateRemoteServer' | 'deleteRemoteServer' | 'runRemoteServer' | 'transferCommits'>;

/** ServerService's remote-server methods. */
export function createRemoteServerMethods(deps: RemoteServerServiceDeps): RemoteServerMethods {
    const { runtime, transfer, changed } = deps.remoteServers;
    /** Reconnect answers only runtime state; the list has the whole record. */
    const reread = (id: string) => {
        const found = runtime.list().find(s => s.id === id);
        if (!found) {throw notFound(id);}
        return toRemoteServer(found);
    };
    const reconnect = async (id: string) => {
        const state = await guard(() => runtime.reconnect(id));
        if (!state) {throw notFound(id);}
        changed(id, 'connection');
        return { server: reread(id), message: '' };
    };
    const restart = async (id: string) => {
        const outcome = await guard(() => runtime.restart(id));
        if (!outcome) {throw notFound(id);}
        if (!outcome.result.ok) {
            throw new ConnectError(`Failed to restart remote server "${outcome.server.label}": ${outcome.result.error ?? 'unknown error'}`, Code.Unavailable);
        }
        return { server: reread(id), message: 'Server is restarting...' };
    };

    return {
        listRemoteServers() {
            return { servers: runtime.list().map(toRemoteServer) };
        },

        async getRemoteServer(req) {
            const server = reread(requireId(req.id));
            const health = await runtime.healthById(req.id);
            if (!health) {throw notFound(req.id);}
            return { server, health: toRemoteServerHealth(health) };
        },

        async createRemoteServer(req) {
            if (req.validateOnly) {
                const health = await guard(() => runtime.test(input(req.kind, req.label || 'test', req.address, req.localPort)));
                return { health: toRemoteServerHealth(health) };
            }
            const created = await guard(() => runtime.create(input(req.kind, req.label, req.address, req.localPort)));
            changed(created.id, 'added');
            return { server: toRemoteServer(created) };
        },

        async updateRemoteServer(req) {
            const patch = req.server;
            if (!patch) {throw new ConnectError('server is required', Code.InvalidArgument);}
            const current = runtime.getServer(requireId(patch.id));
            if (!current) {throw notFound(patch.id);}
            const body: Record<string, unknown> = {};
            for (const path of req.updateMask?.paths ?? []) {
                if (path === 'label') {body.label = patch.label;}
                else if (path === 'address') {Object.assign(body, { kind: current.kind, ...addressPatch(current.kind, patch.address) });}
                else if (path === 'local_port') {body.localPort = patch.localPort;}
                else {throw new ConnectError(`can't update ${path}`, Code.InvalidArgument);}
            }
            const updated = await guard(() => runtime.update(patch.id, body));
            if (!updated) {throw notFound(patch.id);}
            changed(patch.id, 'updated');
            return { server: toRemoteServer(updated) };
        },

        async deleteRemoteServer(req) {
            if (!await guard(() => runtime.remove(requireId(req.id)))) {throw notFound(req.id);}
            changed(req.id, 'removed');
            return {};
        },

        runRemoteServer(req) {
            const id = requireId(req.id);
            switch (req.action) {
                case RemoteServerAction.RECONNECT: return reconnect(id);
                case RemoteServerAction.RESTART: return restart(id);
                default: throw new ConnectError('an action is required', Code.InvalidArgument);
            }
        },

        async transferCommits(req) {
            return transfer({
                sourceServerId: req.sourceServerId, sourceRepoId: req.sourceRepoId, shas: req.shas,
                targetServerId: req.targetServerId, targetRepoId: req.targetRepoId, stash: req.stash,
            });
        },
    };
}

function addressPatch(kind: KindJson, address: string): Record<string, string> {
    return kind === 'url' ? { url: address } : kind === 'devtunnel' ? { tunnelId: address } : { host: address };
}
