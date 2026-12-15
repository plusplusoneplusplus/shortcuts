import type { RemoteServerHealth, RemoteServerKind } from './remote-server-types';

const FETCH_TIMEOUT_MS = 5_000;

interface HealthTarget {
    serverId: string;
    kind: RemoteServerKind;
    baseUrl?: string;
    tunnelId?: string;
    localPort?: number;
    publicUrl?: string;
    lastError?: string;
}

/** ServerService.GetServer's `server` as Connect JSON (int64 is a string). */
interface ServerJson {
    name?: unknown;
    version?: unknown;
    identity?: unknown;
    startedAt?: unknown;
    chatCount?: unknown;
    commit?: unknown;
}

const RPC_JSON_HEADERS = { 'Content-Type': 'application/json' };

const text = (v: unknown): string | undefined => typeof v === 'string' && v.trim() ? v : undefined;

/** Outcome of a remote restart request. */
export interface RemoteRestartResult {
    /** True when the remote accepted the restart (replied 2xx before exiting). */
    ok: boolean;
    /** HTTP status returned by the remote, when a response was received. */
    status?: number;
    /** Error detail when the request failed, timed out, or returned non-2xx. */
    error?: string;
}

/**
 * Ask a remote coc server to restart itself with ServerService.RestartServer.
 * The remote replies `200` *before* `process.exit`,
 * so a `2xx` here means the restart was accepted. Reaches the remote the same way
 * {@link checkRemoteServerHealth} does — a direct `fetch` against the resolved base
 * URL with the same bounded timeout — and never throws: transport errors,
 * timeouts, and non-2xx responses all come back as `{ ok: false, error }`.
 */
export async function requestRemoteServerRestart(
    baseUrl: string,
    timeoutMs = FETCH_TIMEOUT_MS,
): Promise<RemoteRestartResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(`${baseUrl}/rpc/coc.v1.ServerService/RestartServer`, {
            method: 'POST',
            headers: RPC_JSON_HEADERS,
            body: '{}',
            signal: controller.signal,
        });
        clearTimeout(timer);
        if (!res.ok) {
            return { ok: false, status: res.status, error: `HTTP ${res.status}` };
        }
        return { ok: true, status: res.status };
    } catch (error) {
        clearTimeout(timer);
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
}

export async function checkRemoteServerHealth(target: HealthTarget): Promise<RemoteServerHealth> {
    const lastChecked = Date.now();
    if (!target.baseUrl) {
        return {
            serverId: target.serverId,
            kind: target.kind,
            status: 'offline',
            tunnelId: target.tunnelId,
            localPort: target.localPort,
            publicUrl: target.publicUrl,
            lastChecked,
            error: target.lastError ?? 'No effective endpoint is available',
        };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
        const res = await fetch(`${target.baseUrl}/rpc/coc.v1.ServerService/GetServer`, {
            method: 'POST',
            headers: RPC_JSON_HEADERS,
            body: '{}',
            signal: controller.signal,
        });
        clearTimeout(timer);
        if (!res.ok) {
            return {
                serverId: target.serverId,
                kind: target.kind,
                status: 'offline',
                effectiveUrl: target.baseUrl,
                tunnelId: target.tunnelId,
                localPort: target.localPort,
                publicUrl: target.publicUrl,
                lastChecked: Date.now(),
                error: `HTTP ${res.status}`,
            };
        }

        const server = ((await res.json()) as { server?: ServerJson }).server ?? {};
        const startedAt = typeof server.startedAt === 'string' ? Date.parse(server.startedAt) : NaN;
        const chatCount = Number(server.chatCount ?? 0);
        return {
            serverId: target.serverId,
            kind: target.kind,
            status: 'online',
            serverIdentity: text(server.identity),
            effectiveUrl: target.baseUrl,
            version: text(server.version),
            commit: text(server.commit),
            serverName: text(server.name),
            uptime: Number.isFinite(startedAt) ? Math.max(0, Math.floor((Date.now() - startedAt) / 1000)) : undefined,
            processCount: Number.isFinite(chatCount) ? chatCount : undefined,
            tunnelId: target.tunnelId,
            localPort: target.localPort,
            publicUrl: target.publicUrl,
            lastChecked: Date.now(),
        };
    } catch (error) {
        clearTimeout(timer);
        return {
            serverId: target.serverId,
            kind: target.kind,
            status: 'offline',
            effectiveUrl: target.baseUrl,
            tunnelId: target.tunnelId,
            localPort: target.localPort,
            publicUrl: target.publicUrl,
            lastChecked: Date.now(),
            error: error instanceof Error ? error.message : String(error),
        };
    }
}
