import { buildApiUrl, CocApiError, CocClient, CocNetworkError, type CocRequestOptions, type QueryPrimitive } from './coc-client';
import { ConnectError } from '@connectrpc/connect';
import { getApiBase } from '../utils/config';
import { dashboardRemoteBaseUrl } from '@plusplusoneplusplus/coc-shared/coc';
import { tr } from '../../i18n';

/**
 * A repo switch issues ~30 reads at once while a browser sends at most six per server. Reads default to low priority;
 * the chat list and the open conversation ask for `'high'` so they are sent first.
 */
const SPA_READ_PRIORITY = 'low' as const;

let cachedClient: CocClient | undefined;
let cachedKey = '';
let cachedFetch: typeof fetch | undefined;

export function toLegacyFetchInit(init?: RequestInit): RequestInit {
    if (!init) return {};

    const next: RequestInit = {};
    if (init.method && init.method !== 'GET') {
        next.method = init.method;
    }
    if (init.body !== undefined) {
        next.body = init.body;
    }
    if (init.signal !== undefined) {
        next.signal = init.signal;
    }
    if (init.priority) {
        next.priority = init.priority;
    }
    if (init.headers instanceof Headers) {
        const headers: Record<string, string> = {};
        init.headers.forEach((value, key) => {
            headers[key.toLowerCase() === 'content-type' ? 'Content-Type' : key] = value;
        });
        if (Object.keys(headers).length > 0) {
            next.headers = headers;
        }
    } else if (init.headers !== undefined) {
        next.headers = init.headers;
    }

    return next;
}

function spaFetch(): typeof fetch {
    return ((input, init) => fetch(input, toLegacyFetchInit(init))) as typeof fetch;
}

export function getSpaCocClient(): CocClient {
    const apiBasePath = getApiBase();
    const wsPath = (globalThis as any).window?.__DASHBOARD_CONFIG__?.wsPath ?? '/ws';
    const key = `${apiBasePath}\n${wsPath}`;

    if (!cachedClient || cachedKey !== key || cachedFetch !== fetch) {
        cachedClient = new CocClient({
            baseUrl: '',
            apiBasePath,
            wsPath,
            fetch: spaFetch(),
            defaultReadPriority: SPA_READ_PRIORITY,
            shareSameTaskReads: true,
        });
        cachedKey = key;
        cachedFetch = fetch;
    }

    return cachedClient;
}

/** Per-baseUrl client cache. Keyed by the normalized remote baseUrl. */
const remoteClientCache = new Map<string, { client: CocClient; fetchRef: typeof fetch }>();

function normalizeBaseUrlKey(baseUrl: string): string {
    return baseUrl.replace(/\/+$/, '');
}

/**
 * Return a CocClient routed to a specific clone's `baseUrl`.
 *
 * - `baseUrl` undefined/empty → the EXISTING default `getSpaCocClient()` singleton (current origin). Local clones and
 *   the repos-list/git-info aggregation in ReposContext keep using this — there is NO global mutable "active
 *   baseUrl"; remote routing is strictly per-call/opt-in.
 * - `baseUrl` present → a cached CocClient whose REST calls and `events` WebSocket target that endpoint, through the
 *   page server's relay for off-machine viewers. Uses the default `/api` base + `/ws` path, matching the remote CoC
 *   server layout.
 */
export function getCocClientFor(baseUrl?: string): CocClient {
    if (!baseUrl) {
        return getSpaCocClient();
    }
    const key = normalizeBaseUrlKey(dashboardRemoteBaseUrl(baseUrl, globalThis.location?.origin));
    const cached = remoteClientCache.get(key);
    if (cached && cached.fetchRef === fetch) {
        return cached.client;
    }
    const wsPath = (globalThis as any).window?.__DASHBOARD_CONFIG__?.wsPath ?? '/ws';
    const client = new CocClient({
        baseUrl: key,
        wsPath,
        fetch: spaFetch(),
        defaultReadPriority: SPA_READ_PRIORITY,
        shareSameTaskReads: true,
    });
    remoteClientCache.set(key, { client, fetchRef: fetch });
    return client;
}

export function toSpaCocRequestOptions(options?: RequestInit): CocRequestOptions {
    return {
        method: options?.method,
        headers: options?.headers,
        rawBody: options?.body ?? undefined,
        signal: options?.signal ?? undefined,
    };
}

export function getSpaApiUrl(path: string, query?: Record<string, QueryPrimitive | QueryPrimitive[]>): string {
    return buildApiUrl('', getApiBase(), path, query);
}

export function translateSpaCocClientError(error: unknown): never {
    if (error instanceof CocApiError) {
        throw new Error(tr('servers.apiErrorStatusStatusText', { status: error.status, statusText: error.statusText }));
    }
    if (error instanceof CocNetworkError && error.cause instanceof Error) {
        throw new Error(error.cause.message);
    }
    if (error instanceof CocNetworkError && error.cause !== undefined) {
        throw error.cause;
    }
    throw error;
}

export function getSpaCocClientErrorMessage(error: unknown, fallback: string): string {
    if (error instanceof CocApiError) {
        const body = error.body;
        if (body && typeof body === 'object') {
            const record = body as Record<string, unknown>;
            if (typeof record.error === 'string') return record.error;
            if (record.error && typeof record.error === 'object') {
                const nested = record.error as Record<string, unknown>;
                if (typeof nested.message === 'string') return nested.message;
            }
            if (typeof record.message === 'string') return record.message;
        }
        return error.message || fallback;
    }
    if (error instanceof CocNetworkError && error.cause instanceof Error) {
        return error.cause.message || fallback;
    }
    // RPC errors: the server's own words, without the "[code]" prefix.
    if (error instanceof ConnectError) {
        return error.rawMessage || fallback;
    }
    if (error instanceof Error) {
        return error.message || fallback;
    }
    return fallback;
}

export async function requestSpaApi<T = unknown>(path: string, options?: RequestInit): Promise<T> {
    try {
        return await getSpaCocClient().request<T>(path, toSpaCocRequestOptions(options));
    } catch (error) {
        translateSpaCocClientError(error);
    }
}

export function resetSpaCocClientForTests(): void {
    cachedClient = undefined;
    cachedKey = '';
    cachedFetch = undefined;
    remoteClientCache.clear();
}
