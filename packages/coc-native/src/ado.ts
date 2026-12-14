/**
 * The native Azure DevOps REST client: `azure-devops-node-api`'s request
 * shapes (location lookup, API-version negotiation, route and query building)
 * and typed-rest-client's response and error semantics on a Rust (`reqwest` +
 * rustls) transport.
 *
 * One {@link NativeAdoRestClient} stands for one SDK client object: the
 * `WebApi` for an organization URL, or the `GitApi` / `WorkItemTrackingApi`
 * for an area URL from {@link NativeAdoRestClient.resourceAreaUrl}.
 * `request(method, params, body)` takes an SDK method name
 * (`'git.getPullRequests'`), its route and query parameters by name, and the
 * request body; it resolves typed-rest-client's `{ statusCode, result }` (a
 * 404 or a non-JSON body is a `null` result) and rejects with
 * {@link AdoRequestError} where typed-rest-client would. Bearer tokens are the
 * caller's.
 *
 * These shapes alias `native-bindings.ts`, generated from the `#[napi]` items
 * in `rust/napi/src/ado.rs`.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

export type NativeAdoRestClientOptions = Bindings.AdoRestClientOptions;
export type NativeAdoRateLimit = Bindings.AdoRestRateLimit;

/** Why an Azure DevOps request failed, beyond its HTTP status. */
export type AdoRequestErrorKind = 'unauthorized' | 'forbidden' | 'rate-limited' | 'http' | 'network' | 'location';

/** A JSON call's answer, as typed-rest-client resolves it. */
export interface AdoRestResponse<T = unknown> {
    statusCode: number;
    /** `null` for 404, an empty body, or a body that is not JSON (a 203 sign-in page). */
    result: T | null;
}

/** A stream call's answer (`git.getItemText`, `git.getItemContent`): any status. */
export interface AdoRawResponse {
    statusCode: number;
    headers: Record<string, string>;
    body: Buffer;
}

/** The exact addon slice the Azure DevOps capability requires. */
export interface NativeAdoAddon {
    AdoRestClient: typeof Bindings.AdoRestClient;
}

function isAdoAddon(addon: unknown): addon is NativeAdoAddon {
    const candidate = addon as NativeAdoAddon | null;
    return (
        typeof candidate?.AdoRestClient === 'function' &&
        typeof candidate.AdoRestClient.prototype.request === 'function' &&
        typeof candidate.AdoRestClient.prototype.resourceAreaUrl === 'function'
    );
}

/**
 * Load the Azure DevOps capability.
 *
 * Throws {@link NativeAddonLoadError} for a missing, unloadable, or
 * capability-stale binary.
 */
export function loadNativeAdo(): NativeAdoAddon {
    const addon = loadNativeAddon();
    if (isAdoAddon(addon)) return addon;
    const { binaryPath } = nativeAddonStatus();
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${binaryPath} loaded but does not export the Azure DevOps capability.\n` +
            'The binary predates it — rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/**
 * typed-rest-client's rejection (`statusCode`, `result`, `responseHeaders`),
 * plus `rateLimit` as `azure-devops-node-api` attaches it and a
 * {@link AdoRequestErrorKind}. `name` stays `Error`, as the SDK's was.
 */
export class AdoRequestError extends Error {
    readonly kind: AdoRequestErrorKind;
    /** Absent for network and location failures. */
    statusCode?: number;
    result?: unknown;
    responseHeaders?: Record<string, string>;
    rateLimit?: NativeAdoRateLimit;

    constructor(error: Bindings.AdoRestError) {
        super(error.message);
        this.kind = error.kind as AdoRequestErrorKind;
        if (error.statusCode != null) this.statusCode = error.statusCode;
        if (error.result != null) this.result = JSON.parse(error.result);
        if (error.responseHeaders) this.responseHeaders = error.responseHeaders;
        if (error.rateLimit) {
            this.rateLimit = error.rateLimit;
            if (this.result && typeof this.result === 'object') {
                (this.result as { rateLimit?: unknown }).rateLimit = error.rateLimit;
            }
        }
    }
}

/**
 * `VsoClient.queryParamsToString` prints a `Date` with `toUTCString()`;
 * everything else crosses as JSON.
 */
function queryReplacer(this: Record<string, unknown>, key: string, value: unknown): unknown {
    const raw = this[key];
    return raw instanceof Date ? raw.toUTCString() : value;
}

/**
 * An Azure DevOps REST client for one bearer token and base URL. The native
 * client is created on first use, so constructing one never touches the addon.
 */
export class NativeAdoRestClient {
    private client: Bindings.AdoRestClient | undefined;

    constructor(private readonly options: NativeAdoRestClientOptions) {}

    get baseUrl(): string {
        return this.options.baseUrl;
    }

    private get native(): Bindings.AdoRestClient {
        this.client ??= new (loadNativeAdo().AdoRestClient)(this.options);
        return this.client;
    }

    private async send(method: string, params?: Record<string, unknown>, body?: unknown): Promise<Bindings.AdoRestResult> {
        const result = await this.native.request(
            method,
            params === undefined ? undefined : JSON.stringify(params, queryReplacer),
            body === undefined ? undefined : JSON.stringify(body),
        );
        if (!result.ok) throw new AdoRequestError(result.error ?? { message: 'Unknown error', kind: 'http' });
        return result;
    }

    /**
     * Call a JSON SDK method. `undefined` parameters are left out, as the SDK
     * leaves them out of the URL. Rejects with {@link AdoRequestError}.
     */
    async request<T = unknown>(method: string, params?: Record<string, unknown>, body?: unknown): Promise<AdoRestResponse<T>> {
        const result = await this.send(method, params, body);
        const value: unknown = result.result == null ? null : JSON.parse(result.result);
        if (result.rateLimit && value && typeof value === 'object') {
            // `AdoRestClient.processResponse`: on the result, and on a
            // collection's `value` array.
            (value as { rateLimit?: unknown }).rateLimit = result.rateLimit;
            const items = (value as { value?: unknown }).value;
            if (Array.isArray(items)) (items as unknown as { rateLimit?: unknown }).rateLimit = result.rateLimit;
        }
        return { statusCode: result.statusCode, result: value as T | null };
    }

    /** Call a stream SDK method; the body of any status. */
    async requestRaw(method: string, params?: Record<string, unknown>): Promise<AdoRawResponse> {
        const result = await this.send(method, params);
        return { statusCode: result.statusCode, headers: result.headers ?? {}, body: result.body ?? Buffer.alloc(0) };
    }

    /**
     * `WebApi._getResourceAreaUrl`: the URL the client for the resource area
     * `areaId` talks to. Resource areas are read once per client.
     */
    async resourceAreaUrl(areaId: string): Promise<string> {
        const result = await this.native.resourceAreaUrl(areaId);
        if (!result.ok || result.url == null) {
            throw new AdoRequestError(result.error ?? { message: 'Unknown error', kind: 'location' });
        }
        return result.url;
    }
}
