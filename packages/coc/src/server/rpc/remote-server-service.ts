import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import {
    RemoteServerHealthSchema, RemoteServerKind, RemoteServerSchema, RemoteServerService, RemoteServerStatus, type RemoteServer,
    type RemoteServerHealth as RemoteServerHealthMessage,
} from '@plusplusoneplusplus/coc-api';
import type { RemoteServer as RemoteServerJson, RemoteServerHealth, RemoteServerKind as KindJson } from '@plusplusoneplusplus/coc-client';
import { loopbackJson } from './loopback';

export interface RemoteServerServiceDeps {
    /** This server's own REST base URL; every call goes through its /api/servers routes. */
    getLocalBaseUrl: () => string;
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

/** The REST body for a kind and address: the address goes in url, tunnelId or host. */
function input(kind: RemoteServerKind, label: string, address: string, localPort: number): Record<string, unknown> {
    switch (kind) {
        case RemoteServerKind.URL: return { kind: 'url', label, url: address };
        case RemoteServerKind.DEV_TUNNEL: return { kind: 'devtunnel', label, tunnelId: address };
        case RemoteServerKind.SSH: return { kind: 'ssh', label, host: address, localPort };
        default: throw new ConnectError('a kind is required', Code.InvalidArgument);
    }
}

const serverId = (id: string) => {
    if (!id) {throw new ConnectError('a server id is required', Code.InvalidArgument);}
    return encodeURIComponent(id);
};

export function createRemoteServerService(deps: RemoteServerServiceDeps): ServiceImpl<typeof RemoteServerService> {
    const call = <T>(pathname: string, method = 'GET', body?: unknown) => loopbackJson<T>(deps.getLocalBaseUrl(), pathname, method, body);
    const list = () => call<RemoteServerJson[]>('/api/servers');
    /** Connect and disconnect answer only the runtime state; the list has the whole record. */
    const reread = async (id: string) => {
        const found = (await list()).find(s => s.id === id);
        if (!found) {throw new ConnectError(`server ${id} not found`, Code.NotFound);}
        return toRemoteServer(found);
    };

    return {
        async listRemoteServers() {
            return { servers: (await list()).map(toRemoteServer) };
        },

        async addRemoteServer(req) {
            const created = await call<RemoteServerJson>('/api/servers', 'POST', input(req.kind, req.label, req.address, req.localPort));
            return { server: toRemoteServer(created) };
        },

        async updateRemoteServer(req) {
            const patch = req.server;
            if (!patch) {throw new ConnectError('server is required', Code.InvalidArgument);}
            const body: Record<string, unknown> = {};
            const current = (await list()).find(s => s.id === patch.id);
            if (!current) {throw new ConnectError(`server ${patch.id} not found`, Code.NotFound);}
            for (const path of req.updateMask?.paths ?? []) {
                if (path === 'label') {body.label = patch.label;}
                else if (path === 'address') {Object.assign(body, { kind: current.kind, ...addressPatch(current.kind, patch.address) });}
                else if (path === 'local_port') {body.localPort = patch.localPort;}
                else {throw new ConnectError(`can't update ${path}`, Code.InvalidArgument);}
            }
            const updated = await call<RemoteServerJson>(`/api/servers/${serverId(patch.id)}`, 'PATCH', body);
            return { server: toRemoteServer(updated) };
        },

        async removeRemoteServer(req) {
            await call(`/api/servers/${serverId(req.id)}`, 'DELETE');
            return {};
        },

        async testRemoteServer(req) {
            const health = await call<RemoteServerHealth>('/api/servers/test', 'POST', input(req.kind, 'test', req.address, req.localPort));
            return {
                online: health.status === 'online', version: health.version ?? '', serverName: health.serverName ?? '', error: health.error ?? '',
                health: toRemoteServerHealth(health),
            };
        },

        async connectRemoteServer(req) {
            await call(`/api/servers/${serverId(req.id)}/connect`, 'POST');
            return { server: await reread(req.id) };
        },

        async disconnectRemoteServer(req) {
            await call(`/api/servers/${serverId(req.id)}/disconnect`, 'POST');
            return { server: await reread(req.id) };
        },

        async restartRemoteServer(req) {
            const result = await call<{ message?: string }>(`/api/servers/${serverId(req.id)}/restart`, 'POST');
            return { message: result?.message ?? '' };
        },

        async reconnectRemoteServer(req) {
            await call(`/api/servers/${serverId(req.id)}/reconnect`, 'POST');
            return { server: await reread(req.id) };
        },

        async getRemoteServerHealth(req) {
            return { health: toRemoteServerHealth(await call<RemoteServerHealth>(`/api/servers/${serverId(req.id)}/health`)) };
        },
    };
}

function addressPatch(kind: KindJson, address: string): Record<string, string> {
    return kind === 'url' ? { url: address } : kind === 'devtunnel' ? { tunnelId: address } : { host: address };
}

export function registerRemoteServerService(router: ConnectRouter, deps: RemoteServerServiceDeps): void {
    router.service(RemoteServerService, createRemoteServerService(deps));
}
