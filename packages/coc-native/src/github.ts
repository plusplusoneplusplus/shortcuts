/**
 * The native GitHub REST client: Octokit's request shapes and `RequestError`
 * semantics on a Rust (`reqwest` + rustls) transport.
 *
 * `NativeGitHubRestClient.request(route, params)` takes what
 * `octokit.request` / `octokit.<namespace>.<method>` took — an Octokit method
 * name (`'pulls.list'`) or a `'METHOD /path/{var}'` route, and a parameters
 * object — and resolves `{ status, url, headers, data }`. Statuses Octokit
 * throws on (304, 400 and up) and network failures reject with
 * {@link GitHubRequestError} (`name: 'HttpError'`, `status`, `response`,
 * redacted `request`), plus `kind` and `rateLimit`. Tokens are the caller's;
 * account resolution stays in TypeScript.
 *
 * `graphql(query, variables)` is `octokit.graphql`: `POST {baseUrl}/graphql`
 * with `{ query, variables }`, resolving the body's `data`. HTTP failures
 * reject with {@link GitHubRequestError}; a response with `errors` rejects
 * with {@link GitHubGraphqlResponseError}, Octokit's `GraphqlResponseError`.
 *
 * These shapes alias `native-bindings.ts`, generated from the `#[napi]` items
 * in `rust/napi/src/github.rs`.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import { githubRateLimitFromResponse, GitHubRateLimitError } from './github-rate-limit';
import type * as Bindings from './native-bindings';

export type NativeGitHubRestClientOptions = Bindings.GitHubRestClientOptions;
export type NativeGitHubRestRequest = Bindings.GitHubRestRequest;
export type NativeGitHubRestRateLimit = Bindings.GitHubRestRateLimit;

/** Why a GitHub request failed, beyond its HTTP status. */
export type GitHubRequestErrorKind =
    | 'unauthorized'
    | 'forbidden'
    | 'not-found'
    | 'rate-limited'
    | 'not-modified'
    | 'http'
    | 'network';

/** Octokit's `OctokitResponse`. */
export interface GitHubRestResponse<T = unknown> {
    status: number;
    url: string;
    headers: Record<string, string>;
    data: T;
}

/** The exact addon slice the GitHub capability requires. */
export interface NativeGitHubAddon {
    GitHubRestClient: typeof Bindings.GitHubRestClient;
}

function isGitHubAddon(addon: unknown): addon is NativeGitHubAddon {
    const candidate = addon as NativeGitHubAddon | null;
    return (
        typeof candidate?.GitHubRestClient === 'function' &&
        typeof candidate.GitHubRestClient.prototype.request === 'function' &&
        typeof candidate.GitHubRestClient.prototype.prepare === 'function' &&
        typeof candidate.GitHubRestClient.prototype.graphql === 'function'
    );
}

/**
 * Load the GitHub capability.
 *
 * Throws {@link NativeAddonLoadError} for a missing, unloadable, or
 * capability-stale binary.
 */
export function loadNativeGitHub(): NativeGitHubAddon {
    const addon = loadNativeAddon();
    if (isGitHubAddon(addon)) return addon;
    const { binaryPath } = nativeAddonStatus();
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${binaryPath} loaded but does not export the GitHub capability.\n` +
            'The binary predates it — rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** Octokit's `RequestError`, plus {@link GitHubRequestErrorKind} and rate-limit headers. */
export class GitHubRequestError extends Error {
    override readonly name = 'HttpError';
    /** HTTP status; 500 for a network failure, as Octokit reports it. */
    readonly status: number;
    readonly kind: GitHubRequestErrorKind;
    /** The response, when one arrived. */
    readonly response?: GitHubRestResponse;
    /** The request with its token redacted. */
    readonly request: NativeGitHubRestRequest;
    readonly rateLimit?: NativeGitHubRestRateLimit;
    readonly retryAt?: number;

    constructor(
        message: string,
        options: {
            status: number;
            kind: GitHubRequestErrorKind;
            request: NativeGitHubRestRequest;
            response?: GitHubRestResponse;
            rateLimit?: NativeGitHubRestRateLimit;
            retryAt?: number;
        },
    ) {
        super(message);
        this.status = options.status;
        this.kind = options.kind;
        this.request = options.request;
        if (options.response) this.response = options.response;
        if (options.rateLimit) this.rateLimit = options.rateLimit;
        if (options.retryAt !== undefined) this.retryAt = options.retryAt;
    }
}

/** `@octokit/graphql`'s `GraphqlResponseError`: the response carried `errors`. */
export class GitHubGraphqlResponseError<T = unknown> extends Error {
    override readonly name = 'GraphqlResponseError';
    /** The request options `graphql()` sent (`query`, `variables`, ...). */
    readonly request: Record<string, unknown>;
    /** The response headers. */
    readonly headers: Record<string, string>;
    /** The whole response body. */
    readonly response: { data?: T; errors?: unknown[]; [key: string]: unknown };
    /** `response.errors`: each with `message`, and GitHub's `type`, `path`, `locations`. */
    readonly errors: Array<{ type?: string; message?: string; [key: string]: unknown }>;
    /** `response.data`: what resolved before the errors. */
    readonly data: T | undefined;

    constructor(
        message: string,
        request: Record<string, unknown>,
        headers: Record<string, string>,
        response: { data?: T; errors?: unknown[]; [key: string]: unknown },
    ) {
        super(message);
        this.request = request;
        this.headers = headers;
        this.response = response;
        this.errors = response.errors as GitHubGraphqlResponseError['errors'];
        this.data = response.data;
    }
}

function requestError(result: Bindings.GitHubRestResult): GitHubRequestError {
    const response: GitHubRestResponse | undefined = result.hasResponse
        ? { status: result.status, url: result.url, headers: result.headers, data: decodeData(result) }
        : undefined;
    const error = result.error;
    const limited = error?.kind === 'rate-limited'
        ? githubRateLimitFromResponse(result.status, {
            get: name => result.headers[name] ?? null,
        }, error.message, Date.now(), result.url) ?? new GitHubRateLimitError()
        : undefined;
    if (limited && response) response.data = undefined;
    return new GitHubRequestError(limited?.message ?? error?.message ?? 'Unknown error', {
        status: result.status,
        kind: (error?.kind ?? 'http') as GitHubRequestErrorKind,
        request: error?.request ?? { method: '', url: '', headers: {} },
        response,
        rateLimit: error?.rateLimit ?? undefined,
        retryAt: limited?.retryAt,
    });
}

function decodeData(result: Bindings.GitHubRestResult): unknown {
    switch (result.dataKind) {
        case 'json':
            return JSON.parse(result.text ?? 'null');
        case 'text':
            return result.text ?? '';
        case 'binary': {
            const bytes = result.bytes ?? Buffer.alloc(0);
            return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        }
        default:
            return '';
    }
}

/**
 * A GitHub REST client for one token and host. The native client is created on
 * first use, so constructing one never touches the addon.
 */
export class NativeGitHubRestClient {
    private client: Bindings.GitHubRestClient | undefined;

    constructor(private readonly options: NativeGitHubRestClientOptions = {}) {}

    private get native(): Bindings.GitHubRestClient {
        this.client ??= new (loadNativeGitHub().GitHubRestClient)(this.options);
        return this.client;
    }

    /** The request Octokit would send, token redacted. Sends nothing. */
    prepare(route: string, params?: Record<string, unknown>): NativeGitHubRestRequest {
        return this.native.prepare(route, params === undefined ? undefined : JSON.stringify(params));
    }

    /**
     * Send one request. `undefined` parameters are dropped, as Octokit drops
     * them. Rejects with {@link GitHubRequestError} where Octokit would throw.
     */
    async request<T = unknown>(route: string, params?: Record<string, unknown>): Promise<GitHubRestResponse<T>> {
        const result = await this.native.request(route, params === undefined ? undefined : JSON.stringify(params));
        if (result.ok && result.hasResponse) {
            return { status: result.status, url: result.url, headers: result.headers, data: decodeData(result) as T };
        }
        throw requestError(result);
    }

    /** The request `graphql(query, variables)` would send, token redacted. Sends nothing. */
    prepareGraphql(query: string, variables?: Record<string, unknown>): NativeGitHubRestRequest {
        return this.native.prepareGraphql(query, variables === undefined ? undefined : JSON.stringify(variables));
    }

    /**
     * `octokit.graphql(query, variables)`: resolves the response's `data`.
     * Keys `method`, `baseUrl`, `url`, `headers`, `request`, `mediaType` and
     * `operationName` are request options, the rest are variables; `query`,
     * `method` and `url` cannot be variables. A variable set to `undefined` is
     * dropped before the call, so an all-`undefined` set sends no `variables`
     * where Octokit sends `{}`.
     */
    async graphql<T = unknown>(query: string, variables?: Record<string, unknown>): Promise<T> {
        const result = await this.native.graphql(query, variables === undefined ? undefined : JSON.stringify(variables));
        if (result.ok) return (result.data === undefined || result.data === null ? undefined : JSON.parse(result.data)) as T;
        if (result.graphqlError) {
            const { message, request, headers, response } = result.graphqlError;
            const body = JSON.parse(response) as { errors?: Array<{ type?: string } | null> } | null;
            if (Array.isArray(body?.errors) && body.errors.some(error => error?.type === 'RATE_LIMITED')) {
                throw githubRateLimitFromResponse(403, { get: name => headers[name] ?? null }, 'rate limit', Date.now(), '/graphql')
                    ?? new GitHubRateLimitError();
            }
            throw new GitHubGraphqlResponseError<T>(message, JSON.parse(request), headers, body ?? {});
        }
        throw requestError(result.httpError!);
    }
}
