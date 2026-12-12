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

/** An explicit Azure CLI account (from the connected-accounts registry). */
export interface AdoCliAccount {
    upn: string;
    tenant: string;
    subscription: string;
}

export interface ResolveAdoAccessTokenOptions {
    /** Host data directory identifying the shared authentication lifetime. */
    dataDir?: string;
    /**
     * Ask the Azure CLI for this account's token. Omitted: the account
     * `az account set` points at (the behavior before connected accounts).
     */
    account?: AdoCliAccount;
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

/** One authentication lifetime per data dir and account (`<dir>` alone = active account). */
function scopeKey(dataDir: string | undefined, account: AdoCliAccount | undefined): string {
    const dir = resolveScope(dataDir);
    return account
        ? `${dir}\0${account.upn.toLowerCase()}\0${account.tenant.toLowerCase()}\0${account.subscription.toLowerCase()}`
        : dir;
}

function hostFor(scope: string, account: AdoCliAccount | undefined): HostAuth {
    let host = hosts.get(scope);
    if (!host) {
        const namespace = `coc-ado-${randomUUID()}`;
        host = {
            provider: new MicrosoftTokenProvider({
                source: 'azure-cli',
                refresh: 'auto',
                expiryMarginSeconds: EXPIRY_MARGIN_MS / 1000,
                azureCli: account
                    ? {
                        namespace,
                        account: { id: account.upn, tenant: account.tenant },
                        subscription: account.subscription,
                        resource: ADO_RESOURCE_ID,
                    }
                    : { selection: 'active-account', namespace, resource: ADO_RESOURCE_ID },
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
    const scope = scopeKey(options?.dataDir, options?.account);
    const host = hostFor(scope, options?.account);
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
    const scope = scopeKey(options?.dataDir, options?.account);
    const host = hostFor(scope, options?.account);
    if (host.cached || host.inflight) return;
    askNative(scope, host).catch(() => { /* reported to the next caller */ });
}

/**
 * Forget the reused token for a host (e.g. after Azure DevOps answered 401), so
 * the next call goes to native auth.
 */
export function invalidateAdoAccessToken(dataDir?: string, account?: AdoCliAccount): void {
    const host = hosts.get(scopeKey(dataDir, account));
    if (host) {
        host.cached = undefined;
        host.confirmedAt = 0;
    }
}

/** End the host authentication lifetime; a subsequent call selects an account afresh. */
export function disposeAdoTokenResolver(dataDir?: string): void {
    const dir = resolveScope(dataDir);
    for (const [scope, host] of [...hosts]) {
        if (scope === dir || scope.startsWith(`${dir}\0`)) {
            hosts.delete(scope);
            host.provider.dispose();
        }
    }
}

export function resetAdoTokenResolverForTests(clock?: () => number): void {
    for (const [scope, host] of [...hosts]) {
        hosts.delete(scope);
        host.provider.dispose();
    }
    now = clock ?? Date.now;
}
