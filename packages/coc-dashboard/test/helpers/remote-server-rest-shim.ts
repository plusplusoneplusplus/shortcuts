/**
 * Test-only stand-in for the RemoteServerService RPC client.
 *
 * The dashboard reads the server registry over Connect RPC, but many older
 * tests fake the registry by stubbing `fetch` for the `/api/servers` REST
 * routes. This shim answers each RPC by calling those REST routes through the
 * same fetch (the owner's, or the global one at call time) and converting the
 * REST JSON to proto messages the way the real server handler does
 * (packages/coc/src/server/rpc/remote-server-service.ts). Tests that want the
 * real RPC client call `vi.unmock('../../../src/react/api/rpc')`.
 */

import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import {
    RemoteServerHealthSchema, RemoteServerKind, RemoteServerSchema, RemoteServerStatus,
} from '@plusplusoneplusplus/coc-api';

type Json = Record<string, any>;
type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const KIND: Record<string, RemoteServerKind> = {
    url: RemoteServerKind.URL, devtunnel: RemoteServerKind.DEV_TUNNEL, ssh: RemoteServerKind.SSH,
};
const STATUS: Record<string, RemoteServerStatus> = {
    idle: RemoteServerStatus.IDLE, connecting: RemoteServerStatus.CONNECTING, online: RemoteServerStatus.ONLINE,
    offline: RemoteServerStatus.OFFLINE, failed: RemoteServerStatus.FAILED,
};

const ms = (value: unknown) => typeof value === 'number' && value ? timestampFromDate(new Date(value)) : undefined;

function toServer(s: Json) {
    const address = s.kind === 'url' ? s.url : s.kind === 'devtunnel' ? s.tunnelId : s.host;
    return create(RemoteServerSchema, {
        id: s.id ?? '', label: s.label ?? '', kind: KIND[s.kind] ?? RemoteServerKind.UNSPECIFIED, address: address ?? '',
        localPort: s.localPort ?? 0, status: STATUS[s.status ?? 'idle'] ?? RemoteServerStatus.UNSPECIFIED,
        effectiveUrl: s.effectiveUrl ?? '', publicUrl: s.publicUrl ?? '', lastError: s.lastError ?? '',
        lastCheckedAt: ms(s.lastChecked), serverIdentity: s.serverIdentity ?? '', addedAt: ms(s.addedAt), updatedAt: ms(s.updatedAt),
    });
}

function toHealth(h: Json | undefined) {
    const body = h ?? {};
    return create(RemoteServerHealthSchema, {
        serverId: body.serverId ?? '', online: body.status === 'online', kind: KIND[body.kind] ?? RemoteServerKind.UNSPECIFIED,
        effectiveUrl: body.effectiveUrl ?? '', publicUrl: body.publicUrl ?? '', localPort: body.localPort ?? 0,
        version: body.version ?? '', commit: body.commit ?? '', serverName: body.serverName ?? '',
        serverIdentity: body.serverIdentity ?? '', uptimeSeconds: BigInt(Math.max(0, Math.floor(body.uptime ?? 0))),
        processCount: body.processCount ?? 0, error: body.error ?? '', checkedAt: ms(body.lastChecked),
    });
}

function restInput(kind: RemoteServerKind, label: string, address: string, localPort: number): Json {
    if (kind === RemoteServerKind.URL) {return { kind: 'url', label, url: address };}
    if (kind === RemoteServerKind.DEV_TUNNEL) {return { kind: 'devtunnel', label, tunnelId: address };}
    return { kind: 'ssh', label, host: address, localPort };
}

/** A RemoteServerService client that speaks the old `/api/servers` REST routes. */
export function createRemoteServerRestClient(target: { apiBase: string; fetch?: FetchLike }) {
    const base = target.apiBase.replace(/\/+$/, '');
    const call = async <T = Json>(path: string, method = 'GET', body?: unknown): Promise<T> => {
        const fetchImpl: FetchLike = target.fetch ?? ((url, init) => globalThis.fetch(url, init));
        const init: RequestInit = { method };
        if (body !== undefined) {
            init.headers = { 'Content-Type': 'application/json' };
            init.body = JSON.stringify(body);
        }
        const response = await fetchImpl(`${base}${path}`, init);
        const json = response.status === 204 ? undefined : await response.json?.().catch(() => undefined);
        if (!response.ok) {
            throw new Error((json as Json | undefined)?.error ?? `HTTP ${response.status}`);
        }
        return json as T;
    };
    const id = (value: string) => `/servers/${encodeURIComponent(value)}`;
    const reread = async (serverId: string) => {
        const found = ((await call<Json[]>('/servers')) ?? []).find(s => s.id === serverId);
        return found ? toServer(found) : undefined;
    };

    return {
        async listRemoteServers() {
            return { servers: ((await call<Json[]>('/servers')) ?? []).map(toServer) };
        },
        async addRemoteServer(req: Json) {
            return { server: toServer(await call('/servers', 'POST', restInput(req.kind, req.label, req.address, req.localPort))) };
        },
        async updateRemoteServer(req: Json) {
            const patch = req.server ?? {};
            const body: Json = {};
            for (const path of req.updateMask?.paths ?? []) {
                if (path === 'label') {body.label = patch.label;}
                else if (path === 'address') {body.address = patch.address;}
                else if (path === 'local_port') {body.localPort = patch.localPort;}
            }
            return { server: toServer(await call(id(patch.id), 'PATCH', body)) };
        },
        async removeRemoteServer(req: Json) {
            await call(id(req.id), 'DELETE');
            return {};
        },
        async testRemoteServer(req: Json) {
            const health = await call('/servers/test', 'POST', restInput(req.kind, 'test', req.address, req.localPort));
            return {
                online: health?.status === 'online', version: health?.version ?? '', serverName: health?.serverName ?? '',
                error: health?.error ?? '', health: toHealth(health),
            };
        },
        async connectRemoteServer(req: Json) {
            await call(`${id(req.id)}/connect`, 'POST');
            return { server: await reread(req.id) };
        },
        async disconnectRemoteServer(req: Json) {
            await call(`${id(req.id)}/disconnect`, 'POST');
            return { server: await reread(req.id) };
        },
        async reconnectRemoteServer(req: Json) {
            const runtime = await call(`${id(req.id)}/reconnect`, 'POST');
            return { server: runtime ? toServer({ ...runtime, id: runtime.id ?? runtime.serverId ?? req.id }) : await reread(req.id) };
        },
        async restartRemoteServer(req: Json) {
            const result = await call(`${id(req.id)}/restart`, 'POST');
            return { message: result?.message ?? '' };
        },
        async getRemoteServerHealth(req: Json) {
            return { health: toHealth(await call(`${id(req.id)}/health`)) };
        },
    };
}
