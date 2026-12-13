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

/** The remote's display name from ServerService.GetServer (Connect JSON). */
async function fetchOptionalServerName(baseUrl: string): Promise<string | undefined> {
    try {
        const res = await fetch(`${baseUrl}/rpc/coc.v1.ServerService/GetServer`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
        });
        if (!res.ok) {
            return undefined;
        }
        const body = await res.json() as { server?: { name?: unknown } };
        const name = body.server?.name;
        return typeof name === 'string' && name ? name : undefined;
    } catch {
        return undefined;
    }
}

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
 * Ask a remote coc server to restart itself by POSTing to its
 * `/api/admin/restart` endpoint. The remote replies `200` *before* `process.exit`,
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
        const res = await fetch(`${baseUrl}/api/admin/restart`, {
            method: 'POST',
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
        const [healthRes, versionRes] = await Promise.all([
            fetch(`${target.baseUrl}/api/health`, { signal: controller.signal }),
            fetch(`${target.baseUrl}/api/admin/version`, { signal: controller.signal }),
        ]);
        clearTimeout(timer);
        if (!healthRes.ok || !versionRes.ok) {
            const status = !healthRes.ok ? healthRes.status : versionRes.status;
            return {
                serverId: target.serverId,
                kind: target.kind,
                status: 'offline',
                effectiveUrl: target.baseUrl,
                tunnelId: target.tunnelId,
                localPort: target.localPort,
                publicUrl: target.publicUrl,
                lastChecked: Date.now(),
                error: `HTTP ${status}`,
            };
        }

        const health = await healthRes.json() as { uptime?: unknown; processCount?: unknown; serverIdentity?: unknown };
        const version = await versionRes.json() as { version?: unknown; commit?: unknown };
        const serverName = await fetchOptionalServerName(target.baseUrl);
        return {
            serverId: target.serverId,
            kind: target.kind,
            status: 'online',
            serverIdentity: typeof health.serverIdentity === 'string' && health.serverIdentity.trim()
                ? health.serverIdentity : undefined,
            effectiveUrl: target.baseUrl,
            version: typeof version.version === 'string' ? version.version : undefined,
            commit: typeof version.commit === 'string' ? version.commit : undefined,
            serverName,
            uptime: typeof health.uptime === 'number' ? health.uptime : undefined,
            processCount: typeof health.processCount === 'number' ? health.processCount : undefined,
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
