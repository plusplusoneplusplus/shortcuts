import { randomUUID } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import { AuthError, MicrosoftTokenProvider } from '@plusplusoneplusplus/coc-native';
import type { AdoAccountInfo } from './types';

/** Azure DevOps resource ID for OAuth token requests. */
export const ADO_RESOURCE_ID = '499b84ac-1321-427f-aa17-267ca6975798';

/**
 * A token is reused until this close to its expiry, then renewed through
 * native auth. Matches the native provider's own `expiryMarginSeconds`.
 */
const EXPIRY_MARGIN_MS = 300_000;

/**
 * How often a reused token re-asks native auth, which re-checks the active
 * Azure CLI account. Native auth runs `az account show` on every `getToken()`
 * — a CLI process start (0.25 s on Linux, about 1 s on macOS) behind one lock —
 * so asking on every PR request queued those runs and made Azure DevOps PR
 * status take many seconds. The re-check now runs in the background at most
 * this often while callers keep the token they already have.
 */
const ACCOUNT_RECHECK_MS = 60_000;

export interface ResolveAdoAccessTokenOptions {
    /** Host data directory identifying the shared authentication lifetime. */
    dataDir?: string;
}

export interface ResolvedAdoAccessToken {
    token: string;
    expiresAt: number;
    account: AdoAccountInfo;
}

interface HostAuth {
    provider: MicrosoftTokenProvider;
    /** Last token native auth returned, while it is still usable. */
    cached?: ResolvedAdoAccessToken;
    /** When native auth last confirmed `cached` (and the active account). */
    confirmedAt: number;
    /** The one native call in flight; concurrent callers share it. */
    inflight?: Promise<ResolvedAdoAccessToken>;
}

const hosts = new Map<string, HostAuth>();

/** Injected clock for tests. */
let now: () => number = Date.now;

function resolveScope(dataDir?: string): string {
    return path.resolve(dataDir ?? process.env.COC_DATA_DIR ?? path.join(os.homedir(), '.coc'));
}

function hostFor(scope: string): HostAuth {
    let host = hosts.get(scope);
    if (!host) {
        host = {
            provider: new MicrosoftTokenProvider({
                source: 'azure-cli',
                refresh: 'auto',
                expiryMarginSeconds: EXPIRY_MARGIN_MS / 1000,
                azureCli: {
                    selection: 'active-account',
                    namespace: `coc-ado-${randomUUID()}`,
                    resource: ADO_RESOURCE_ID,
                },
            }),
            confirmedAt: 0,
        };
        hosts.set(scope, host);
    }
    return host;
}

/** One native `getToken()` per host at a time; its result (or error) replaces the cache. */
function askNative(scope: string, host: HostAuth): Promise<ResolvedAdoAccessToken> {
    if (host.inflight) return host.inflight;
    const pending = (async () => {
        try {
            const result = await host.provider.getToken();
            // Disposal revokes even a token acquisition that completes late.
            if (hosts.get(scope) !== host) {
                throw new AuthError('Disposed');
            }
            const resolved: ResolvedAdoAccessToken = {
                token: result.accessToken,
                expiresAt: result.expiresAt,
                account: { upn: result.account.id, displayName: result.account.id, adoId: null },
            };
            host.cached = resolved;
            host.confirmedAt = now();
            return resolved;
        } catch (error) {
            // A failed check (signed out, account switched, ...) must reach the
            // next caller instead of a token for the wrong or missing account.
            host.cached = undefined;
            throw error;
        } finally {
            host.inflight = undefined;
        }
    })();
    host.inflight = pending;
    return pending;
}

/**
 * All workspaces on a host share one source-pinned provider. Native auth owns
 * account discovery, token validation, renewal and account-mismatch detection;
 * this layer reuses its last token until near expiry and re-confirms it in the
 * background at most once a minute (stale-while-revalidate).
 */
export async function resolveAdoAccessToken(
    options?: ResolveAdoAccessTokenOptions,
): Promise<ResolvedAdoAccessToken> {
    const scope = resolveScope(options?.dataDir);
    const host = hostFor(scope);
    const cached = host.cached;
    const at = now();
    if (cached && at < cached.expiresAt - EXPIRY_MARGIN_MS) {
        if (at - host.confirmedAt >= ACCOUNT_RECHECK_MS && !host.inflight) {
            askNative(scope, host).catch(() => { /* surfaced to the next caller via the cleared cache */ });
        }
        return cached;
    }
    return askNative(scope, host);
}

export async function resolveAdoAccessTokenValue(
    options?: ResolveAdoAccessTokenOptions,
): Promise<string> {
    return (await resolveAdoAccessToken(options)).token;
}

/**
 * Start acquiring a token in the background when none is held yet. The first
 * acquisition runs several Azure CLI commands (seconds on macOS); a server with
 * Azure DevOps repositories calls this at startup so the first PR banner does
 * not pay for it. Same account selection as {@link resolveAdoAccessToken};
 * a failure is left for the next real caller to report.
 */
export function warmAdoAccessToken(options?: ResolveAdoAccessTokenOptions): void {
    const scope = resolveScope(options?.dataDir);
    const host = hostFor(scope);
    if (host.cached || host.inflight) return;
    askNative(scope, host).catch(() => { /* reported to the next caller */ });
}

/**
 * Forget the reused token for a host (e.g. after Azure DevOps answered 401), so
 * the next call goes to native auth.
 */
export function invalidateAdoAccessToken(dataDir?: string): void {
    const host = hosts.get(resolveScope(dataDir));
    if (host) {
        host.cached = undefined;
        host.confirmedAt = 0;
    }
}

/** End the host authentication lifetime; a subsequent call selects an account afresh. */
export function disposeAdoTokenResolver(dataDir?: string): void {
    const scope = resolveScope(dataDir);
    const host = hosts.get(scope);
    hosts.delete(scope);
    host?.provider.dispose();
}

export function resetAdoTokenResolverForTests(clock?: () => number): void {
    for (const scope of [...hosts.keys()]) {
        disposeAdoTokenResolver(scope);
    }
    now = clock ?? Date.now;
}
