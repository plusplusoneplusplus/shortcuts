import { runRemoteServerOp } from '@plusplusoneplusplus/coc-native';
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

const RPC_JSON_HEADERS = { 'Content-Type': 'application/json' };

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

/** Asks a remote's ServerService.GetServer how it is; never rejects. */
export async function checkRemoteServerHealth(target: HealthTarget): Promise<RemoteServerHealth> {
    const report = (answer: { server?: unknown; error?: string }) =>
        runRemoteServerOp<RemoteServerHealth>({ op: 'healthReport', target, now: Date.now(), ...answer });
    if (!target.baseUrl) return report({});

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
        if (!res.ok) return report({ error: `HTTP ${res.status}` });
        return report({ server: ((await res.json()) as { server?: unknown }).server });
    } catch (error) {
        clearTimeout(timer);
        return report({ error: error instanceof Error ? error.message : String(error) });
    }
}
