/**
 * Git hosting providers (GitHub, Azure DevOps): pull request and work item
 * services, connected accounts, remote parsing and the Azure DevOps token
 * resolver. The logic is Rust (`rust/core/src/providers`); this module is the
 * TypeScript face of it. Calls cross the addon as JSON text, and failures come
 * back as data that is rebuilt here into the error classes callers match on.
 *
 * Azure token acquisition stays on this side (`MicrosoftTokenProvider`): the
 * Rust resolver asks through one registered callback.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from '../loader';
import type * as Bindings from '../native-bindings';
import { AuthError, MicrosoftTokenProvider } from '../sdks';
import type { AuthErrorCode } from '../sdks';
import type { IPullRequestsService, IWorkItemsService } from './interfaces';
import type {
    AccountContext,
    AccountResolution,
    AccountsFile,
} from './accounts-types';
import {
    AutoMergeRefusedError,
    PullRequestPreconditionError,
    ProviderType,
    type AutoMergeRefusalReason,
} from './types';

export * from './accounts-types';
export type { IProviderConfig, AdoProviderConfig, GitHubProviderConfig, IPullRequestsService, IWorkItemsService } from './interfaces';
export {
    ProviderType,
    PullRequestPreconditionError,
    AutoMergeRefusedError,
    type Identity as ProviderIdentity,
    type Comment as ProviderComment,
    type CommentThread as ProviderCommentThread,
    type CommentThreadStatus,
    type PullRequestStatus as ProviderPullRequestStatus,
    type ReviewVote,
    type Reviewer,
    type PullRequestCommit,
    type PullRequest as ProviderPullRequest,
    type PullRequestCommit as ProviderPullRequestCommit,
    type CheckStatus as ProviderCheckStatus,
    type CheckSource as ProviderCheckSource,
    type PullRequestCheck as ProviderPullRequestCheck,
    type PullRequestAutoMerge as ProviderPullRequestAutoMerge,
    type AutoMergeState as ProviderAutoMergeState,
    type AutoMergeBlockedReason as ProviderAutoMergeBlockedReason,
    type WorkItem as ProviderWorkItem,
    type SearchCriteria as ProviderSearchCriteria,
    type CreatePullRequestInput,
    type UpdatePullRequestInput,
    type CreateWorkItemInput,
    type UpdateWorkItemInput,
    type ReviewCommentPosition,
    type NewReviewComment,
    type ReviewEvent,
    type SubmitReviewInput,
    type SubmittedReview,
    type CreateReviewThreadInput,
    type CheckLog,
    type MergePullRequestInput,
    type MergePullRequestResult,
    type AutoMergeRefusalReason,
} from './types';

// ── Addon ───────────────────────────────────────────────────

/** The exact addon slice the providers capability requires. */
export interface NativeProvidersAddon {
    ProviderCancel: typeof Bindings.ProviderCancel;
    ProviderServiceHandle: typeof Bindings.ProviderServiceHandle;
    WorkItemsHandle: typeof Bindings.WorkItemsHandle;
    providersCall: typeof Bindings.providersCall;
    providersCallSync: typeof Bindings.providersCallSync;
    providersConfigure: typeof Bindings.providersConfigure;
    providersCreateService: typeof Bindings.providersCreateService;
    providersTokenCall: typeof Bindings.providersTokenCall;
    providersTokenSync: typeof Bindings.providersTokenSync;
}

function isProvidersAddon(addon: unknown): addon is NativeProvidersAddon {
    const candidate = addon as NativeProvidersAddon | null;
    return (
        typeof candidate?.ProviderServiceHandle === 'function' &&
        typeof candidate.ProviderCancel === 'function' &&
        typeof candidate.WorkItemsHandle === 'function' &&
        typeof candidate.providersCall === 'function' &&
        typeof candidate.providersCallSync === 'function' &&
        typeof candidate.providersConfigure === 'function' &&
        typeof candidate.providersCreateService === 'function' &&
        typeof candidate.providersTokenCall === 'function' &&
        typeof candidate.providersTokenSync === 'function'
    );
}

/** Load the providers capability; throws {@link NativeAddonLoadError} for a missing or stale binary. */
export function loadNativeProviders(): NativeProvidersAddon {
    const addon = loadNativeAddon();
    if (isProvidersAddon(addon)) return addon;
    const { binaryPath } = nativeAddonStatus();
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${binaryPath} loaded but does not export the git providers capability.\n` +
            'The binary predates it — rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

// ── Errors ──────────────────────────────────────────────────

/** A GraphQL response that carried `errors`. */
export class GitHubGraphqlError extends Error {
    constructor(message: string, readonly errors: unknown[]) {
        super(message);
        this.name = 'GitHubGraphqlError';
    }
}

/** Sign-in failures of the GitHub device flow and `fetchGitHubUser`. */
export class GitHubAuthError extends Error {
    constructor(message: string, readonly status?: number) {
        super(message);
        this.name = 'GitHubAuthError';
    }
}

/** An HTTP failure from a provider. Both `status` and `statusCode` are set, as the SDK errors had. */
export class ProviderHttpError extends Error {
    readonly status: number;
    readonly statusCode: number;
    constructor(message: string, status: number, readonly errorKind: string) {
        super(message);
        this.name = 'HttpError';
        this.status = status;
        this.statusCode = status;
    }
}

type NativeError =
    | { kind: 'precondition'; message: string }
    | { kind: 'auto-merge-refused'; message: string; reason: string; transient: boolean }
    | { kind: 'http'; status: number; message: string; errorKind: string }
    | { kind: 'graphql'; message: string; errors: unknown[] }
    | { kind: 'aborted' }
    | { kind: 'auth'; message: string; code: string }
    | { kind: 'other'; message: string };

function rebuildError(error: NativeError): Error {
    switch (error.kind) {
        case 'precondition':
            return new PullRequestPreconditionError(error.message);
        case 'auto-merge-refused':
            return new AutoMergeRefusedError(error.message, error.reason as AutoMergeRefusalReason, error.transient);
        case 'http':
            return new ProviderHttpError(error.message, error.status, error.errorKind);
        case 'graphql':
            return new GitHubGraphqlError(error.message, error.errors);
        case 'aborted': {
            const aborted = new Error('This operation was aborted');
            aborted.name = 'AbortError';
            return aborted;
        }
        case 'auth':
            return new AuthError(error.code as AuthErrorCode);
        default:
            return new Error(error.message);
    }
}

type Envelope = { ok: true; value: unknown } | { ok: false; error: NativeError };

function unwrap(text: string): unknown {
    const envelope = JSON.parse(text) as Envelope;
    if (envelope.ok) return envelope.value;
    throw rebuildError(envelope.error);
}

/** Like {@link unwrap}, but a failed device-flow or user lookup is a `GitHubAuthError`. */
function unwrapGitHubAuth(text: string): unknown {
    try {
        return unwrap(text);
    } catch (error) {
        if (error instanceof ProviderHttpError) throw new GitHubAuthError(error.message, error.status);
        if (error instanceof Error && error.name === 'Error') throw new GitHubAuthError(error.message);
        throw error;
    }
}

// ── Dates ───────────────────────────────────────────────────

const DATE_FIELDS = new Set([
    'createdAt', 'updatedAt', 'mergedAt', 'closedAt', 'startedAt', 'completedAt', 'authoredAt', 'committedAt',
]);
/** Provider payload copied through untouched. */
const OPAQUE_FIELDS = new Set(['raw', 'fields']);

function reviveDates(value: unknown): unknown {
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) value[i] = reviveDates(value[i]);
        return value;
    }
    if (value && typeof value === 'object') {
        const record = value as Record<string, unknown>;
        for (const key of Object.keys(record)) {
            if (OPAQUE_FIELDS.has(key)) continue;
            const field = record[key];
            if (DATE_FIELDS.has(key) && typeof field === 'string') {
                record[key] = new Date(field);
            } else {
                record[key] = reviveDates(field);
            }
        }
    }
    return value;
}

// ── Services ────────────────────────────────────────────────

type Handle = InstanceType<NativeProvidersAddon['ProviderServiceHandle']>;

function cancelFor(addon: NativeProvidersAddon, signal: AbortSignal | undefined): { cancel?: Bindings.ProviderCancel; dispose(): void } {
    if (!signal) return { dispose() { /* nothing to release */ } };
    const cancel = new addon.ProviderCancel();
    if (signal.aborted) cancel.cancel();
    const onAbort = () => cancel.cancel();
    signal.addEventListener('abort', onAbort, { once: true });
    return { cancel, dispose: () => signal.removeEventListener('abort', onAbort) };
}

const OPTIONAL_METHODS = [
    'getDiff', 'getCommits', 'getChecks', 'getFileBytes', 'setAutoMerge', 'submitReview', 'createReviewThread',
    'replyToThread', 'setThreadResolved', 'setThreadStatus', 'setReviewerRequired', 'getCheckLog',
    'mergePullRequest', 'getViewer',
] as const;
const REQUIRED_METHODS = [
    'listPullRequests', 'getPullRequest', 'createPullRequest', 'updatePullRequest', 'getThreads', 'createThread',
    'getReviewers', 'addReviewers',
] as const;
/** Methods that take an `AbortSignal` as their last argument. */
const SIGNAL_ARGUMENT: Record<string, number> = { getReviewers: 2, getChecks: 3 };

function pullRequestsService(addon: NativeProvidersAddon, handle: Handle): IPullRequestsService {
    const capabilities = JSON.parse(handle.capabilities()) as Record<string, boolean>;
    const service: Record<string, unknown> = {};
    const define = (method: string) => {
        service[method] = async (...args: unknown[]) => {
            const signalAt = SIGNAL_ARGUMENT[method];
            const signal = signalAt === undefined ? undefined : args[signalAt] as AbortSignal | undefined;
            const callArgs = signalAt === undefined ? args : args.slice(0, signalAt);
            const guard = cancelFor(addon, signal);
            try {
                const value = unwrap(await handle.call(method, JSON.stringify(callArgs), guard.cancel));
                if (method === 'getFileBytes') return Buffer.from(value as string, 'base64');
                if (method === 'getViewer') return value ?? undefined;
                return reviveDates(value);
            } finally {
                guard.dispose();
            }
        };
    };
    for (const method of REQUIRED_METHODS) define(method);
    for (const method of OPTIONAL_METHODS) {
        if (capabilities[method]) define(method);
    }
    return service as unknown as IPullRequestsService;
}

function serviceFromHandle(addon: NativeProvidersAddon, handle: Handle): IPullRequestsService {
    if (handle.status === 'error') throw rebuildError(JSON.parse(handle.errorJson ?? '{"kind":"other","message":"provider error"}') as NativeError);
    return pullRequestsService(addon, handle);
}

/** A GitHub pull request service on the native REST client. */
export function createGitHubPullRequestsAdapter(params: {
    token: string;
    owner: string;
    repo: string;
}): IPullRequestsService {
    const addon = loadNativeProviders();
    return serviceFromHandle(addon, addon.ProviderServiceHandle.github(params.token, params.owner, params.repo));
}

/** An Azure DevOps pull request service; `token` is a bearer token. */
export function createAdoPullRequestsAdapter(params: {
    orgUrl: string;
    token: string;
    project?: string;
    repo?: string;
}): IPullRequestsService {
    const addon = loadNativeProviders();
    return serviceFromHandle(addon, addon.ProviderServiceHandle.ado(params.orgUrl, params.token, params.project, params.repo));
}

/** A GitHub issues or Azure DevOps work items service. */
function workItemsService(handle: InstanceType<NativeProvidersAddon['WorkItemsHandle']>): IWorkItemsService {
    const service: Record<string, unknown> = {};
    for (const method of [
        'getWorkItem', 'getWorkItems', 'createWorkItem', 'updateWorkItem', 'searchWorkItems', 'getComments', 'addComment',
    ]) {
        service[method] = async (...args: unknown[]) =>
            reviveDates(unwrap(await handle.call(method, JSON.stringify(args))));
    }
    return service as unknown as IWorkItemsService;
}

export function createGitHubWorkItemsAdapter(params: { token: string; owner: string; repo: string }): IWorkItemsService {
    return workItemsService(loadNativeProviders().WorkItemsHandle.github(params.token, params.owner, params.repo));
}

export function createAdoWorkItemsAdapter(params: { orgUrl: string; token: string }): IWorkItemsService {
    return workItemsService(loadNativeProviders().WorkItemsHandle.ado(params.orgUrl, params.token));
}

// ── Azure DevOps tokens ─────────────────────────────────────

export const ADO_RESOURCE_ID = '499b84ac-1321-427f-aa17-267ca6975798';
export const ADO_HOST = 'dev.azure.com';

/** An explicit Azure CLI account (from the connected-accounts registry). */
export interface AdoCliAccount {
    upn: string;
    tenant: string;
    subscription: string;
}

export interface ResolveAdoAccessTokenOptions {
    /** Host data directory identifying the shared authentication lifetime. */
    dataDir?: string;
    /** Ask the Azure CLI for this account's token; omitted: the account `az account set` points at. */
    account?: AdoCliAccount;
}

export interface ResolvedAdoAccessToken {
    token: string;
    expiresAt: number;
    account: { upn: string; displayName: string; adoId: string | null };
}

interface TokenRequest {
    op: 'get' | 'dispose';
    namespace: string;
    account?: AdoCliAccount | null;
    resource?: string;
    expiryMarginSeconds?: number;
}

const tokenProviders = new Map<string, MicrosoftTokenProvider>();
let configured = false;

/** Rust asks for tokens through this one callback; each namespace owns one provider. */
async function answerTokenRequest(text: string): Promise<string> {
    const request = JSON.parse(text) as TokenRequest;
    if (request.op === 'dispose') {
        tokenProviders.get(request.namespace)?.dispose();
        tokenProviders.delete(request.namespace);
        return '{}';
    }
    try {
        let provider = tokenProviders.get(request.namespace);
        if (!provider) {
            const { account, namespace, resource } = request;
            provider = new MicrosoftTokenProvider({
                source: 'azure-cli',
                refresh: 'auto',
                expiryMarginSeconds: request.expiryMarginSeconds,
                azureCli: account
                    ? {
                        namespace,
                        account: { id: account.upn, tenant: account.tenant },
                        subscription: account.subscription,
                        resource,
                    }
                    : { selection: 'active-account', namespace, resource },
            } as ConstructorParameters<typeof MicrosoftTokenProvider>[0]);
            tokenProviders.set(namespace, provider);
        }
        const result = await provider.getToken();
        if (tokenProviders.get(request.namespace) !== provider) {
            // Disposed while the token was being acquired: do not hand it out.
            provider.dispose();
            return JSON.stringify({ error: 'Disposed', code: 'Disposed' });
        }
        return JSON.stringify({ accessToken: result.accessToken, expiresAt: result.expiresAt, accountId: result.account.id });
    } catch (error) {
        const code = error instanceof AuthError ? error.code : undefined;
        return JSON.stringify({ error: error instanceof Error ? error.message : String(error), code });
    }
}

function providers(): NativeProvidersAddon {
    const addon = loadNativeProviders();
    if (!configured) {
        addon.providersConfigure(answerTokenRequest);
        configured = true;
    }
    return addon;
}

export async function resolveAdoAccessToken(options?: ResolveAdoAccessTokenOptions): Promise<ResolvedAdoAccessToken> {
    return unwrap(await providers().providersTokenCall('resolve', JSON.stringify([options ?? {}]))) as ResolvedAdoAccessToken;
}

export async function resolveAdoAccessTokenValue(options?: ResolveAdoAccessTokenOptions): Promise<string> {
    return unwrap(await providers().providersTokenCall('resolveValue', JSON.stringify([options ?? {}]))) as string;
}

/** The Azure DevOps identity id of the token's user, or `null` when it cannot be resolved. */
export async function getOrResolveAdoUserId(orgUrl: string, token: string): Promise<string | null> {
    return unwrap(await providers().providersTokenCall('adoUserId', JSON.stringify([orgUrl, token]))) as string | null;
}

/** Start acquiring a token in the background when none is held yet. */
export function warmAdoAccessToken(options?: ResolveAdoAccessTokenOptions): void {
    unwrap(providers().providersTokenSync('warm', JSON.stringify([options ?? {}])));
}

/** Forget the reused token (e.g. after Azure DevOps answered 401). */
export function invalidateAdoAccessToken(dataDir?: string, account?: AdoCliAccount): void {
    unwrap(providers().providersTokenSync('invalidate', JSON.stringify([dataDir ?? null, account ?? null])));
}

/** End the host authentication lifetime; the next call selects an account afresh. */
export function disposeAdoTokenResolver(dataDir?: string): void {
    unwrap(providers().providersTokenSync('dispose', JSON.stringify([dataDir ?? null])));
}

/** Drop resolver and service state. For tests. */
export function resetAdoTokenResolverForTests(): void {
    unwrap(providers().providersTokenSync('reset', '[]'));
}

// ── Provider factory ────────────────────────────────────────

/** Provider credentials the factory reads (the `providers` part of `<dataDir>/providers.json`). */
export interface GitProvidersCredentials {
    providers: {
        github?: { token: string };
        ado?: { orgUrl: string };
    };
}

/** Credentials a caller already picked for this remote (connected accounts). */
export interface PullRequestsServiceOptions {
    dataDir?: string;
    /** GitHub token of the chosen account; wins over `providers.github.token`. */
    githubToken?: string;
    /** Azure CLI account to ask tokens for; omitted = the active `az` account. */
    adoAccount?: AdoCliAccount;
}

/** Sentinel returned when an ADO remote is detected but no credentials are available. */
export interface AdoNoCredentialsSentinel {
    error: 'no-ado-credentials';
}

function callSync<T>(name: string, ...args: unknown[]): T {
    return unwrap(loadNativeProviders().providersCallSync(name, JSON.stringify(args))) as T;
}

export class ProviderFactory {
    /** Provider type of a git remote URL; `null` for unknown hosts. */
    static detectProviderType(remoteUrl: string): ProviderType | null {
        return callSync<ProviderType | null>('detectProviderType', remoteUrl);
    }

    /** Owner and repo of a GitHub remote (HTTPS or SSH); `null` when it cannot be parsed. */
    static parseGitHubRemote(url: string): { owner: string; repo: string } | null {
        return callSync('parseGitHubRemote', url);
    }

    /** Organization URL, project and repo of an Azure DevOps remote; `null` when it cannot be parsed. */
    static parseAdoRemote(url: string): { orgUrl: string; project: string; repo: string } | null {
        return callSync('parseAdoRemote', url);
    }

    /**
     * The pull request service for a remote and config. Missing ADO
     * organization returns a sentinel; authentication errors propagate; an
     * unknown host or missing token returns `null`.
     */
    static async createPullRequestsService(
        remoteUrl: string,
        config: GitProvidersCredentials,
        options?: PullRequestsServiceOptions,
    ): Promise<IPullRequestsService | AdoNoCredentialsSentinel | null> {
        const addon = providers();
        const handle = await addon.providersCreateService(
            remoteUrl,
            JSON.stringify({ githubToken: config.providers.github?.token, adoOrgUrl: config.providers.ado?.orgUrl }),
            JSON.stringify({ dataDir: options?.dataDir, githubToken: options?.githubToken, adoAccount: options?.adoAccount }),
        );
        switch (handle.status) {
            case 'service':
                return pullRequestsService(addon, handle);
            case 'no-ado-credentials':
                return { error: 'no-ado-credentials' };
            case 'error':
                return serviceFromHandle(addon, handle);
            default:
                return null;
        }
    }
}

/** Drop reused services. For tests. */
export function resetProviderServicesForTests(): void {
    resetAdoTokenResolverForTests();
}

// ── Accounts ────────────────────────────────────────────────

export type AccountsFetch = (url: string, init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
    redirect?: 'follow' | 'manual' | 'error';
}) => Promise<AccountsFetchResponse>;

export interface AccountsFetchResponse {
    ok: boolean;
    status: number;
    headers: { get(name: string): string | null };
    json(): Promise<unknown>;
    text(): Promise<string>;
}

/** Runs `az` with arguments and returns stdout; rejects on a non-zero exit. */
export type AzRunner = (args: string[]) => Promise<string>;

export interface AzureCliAccount {
    /** User principal name (`alice@contoso.com`). */
    upn: string;
    tenant: string;
    /** Subscription entry (or tenant-level entry) to ask tokens with. */
    subscription: string;
    /** Subscription or tenant display name, for the picker. */
    label?: string;
    /** The entry `az account set` currently points at. */
    isActive: boolean;
}

export interface ParsedRemote {
    /** Lower-case host; Azure DevOps remotes (any form) map to `dev.azure.com`. */
    host: string;
    /** GitHub owner or Azure DevOps organization, lower-case. */
    owner: string;
    provider: 'github' | 'ado';
}

export interface GitHubDeviceCode {
    deviceCode: string;
    userCode: string;
    verificationUri: string;
    /** Seconds until the code expires. */
    expiresIn: number;
    /** Minimum seconds between polls. */
    interval: number;
}

export type GitHubDevicePoll =
    | { state: 'pending'; interval?: number }
    | { state: 'approved'; token: string; scopes: string[] }
    | { state: 'expired' }
    | { state: 'denied' }
    | { state: 'error'; message: string };

export interface GitHubAccountUser {
    login: string;
    name?: string;
    avatarUrl?: string;
    scopes: string[];
}

/** Scopes CoC asks for: clone/push/PRs, org membership for org repos, workflow files. */
export const DEFAULT_GITHUB_SCOPES = ['repo', 'read:org', 'workflow'];

export function parseAccountRemote(remoteUrl: string): ParsedRemote | null {
    return callSync('parseAccountRemote', remoteUrl);
}

export function normalizeRulePattern(pattern: string): string | null {
    return callSync('normalizeRulePattern', pattern);
}

export function resolveAccount(file: AccountsFile, context: AccountContext): AccountResolution {
    return callSync('resolveAccount', file, context);
}

export function emptyAccountsFile(): AccountsFile {
    return callSync('emptyAccountsFile');
}

export function accountId(account: { provider: 'github' | 'ado'; host: string; login: string; tenant?: string }): string {
    return callSync('accountId', account);
}

export function githubApiBase(host: string): string {
    return callSync('githubApiBase', host);
}

export function parseAzDeviceCodeMessage(text: string): { verificationUri: string; userCode: string } | null {
    return callSync('parseAzDeviceCodeMessage', text);
}

/** The addon asks for one HTTP request at a time; this answers it with `fetch`. */
function hostFetch(fetchImpl: AccountsFetch | undefined): (request: string) => Promise<string> {
    return async (text: string) => {
        const request = JSON.parse(text) as { url: string; method: string; headers: Array<[string, string]>; body?: string | null };
        const response = await (fetchImpl ?? (globalThis.fetch as unknown as AccountsFetch))(request.url, {
            method: request.method,
            headers: Object.fromEntries(request.headers),
            body: request.body ?? undefined,
            signal: AbortSignal.timeout(15_000),
        });
        const headers: Record<string, string> = {};
        for (const name of ['x-oauth-scopes', 'content-type']) {
            const value = response.headers.get(name);
            if (value !== null) headers[name] = value;
        }
        return JSON.stringify({ status: response.status, headers, body: typeof response.text === 'function' ? await response.text() : JSON.stringify(await response.json().catch(() => ({}))) });
    };
}

export async function startGitHubDeviceFlow(options: {
    clientId: string;
    host?: string;
    scopes?: string[];
    fetch?: AccountsFetch;
}): Promise<GitHubDeviceCode> {
    const { fetch: fetchImpl, ...rest } = options;
    return unwrapGitHubAuth(
        await loadNativeProviders().providersCall('startGitHubDeviceFlow', JSON.stringify([rest]), hostFetch(fetchImpl)),
    ) as GitHubDeviceCode;
}

/** Ask once whether the user approved the code. Callers wait `interval` seconds between polls. */
export async function pollGitHubDeviceFlow(options: {
    clientId: string;
    deviceCode: string;
    host?: string;
    fetch?: AccountsFetch;
}): Promise<GitHubDevicePoll> {
    const { fetch: fetchImpl, ...rest } = options;
    return unwrap(
        await loadNativeProviders().providersCall('pollGitHubDeviceFlow', JSON.stringify([rest]), hostFetch(fetchImpl)),
    ) as GitHubDevicePoll;
}

/** Who a token belongs to. Throws `GitHubAuthError` with status 401 for a revoked or bad token. */
export async function fetchGitHubUser(options: { token: string; host?: string; fetch?: AccountsFetch }): Promise<GitHubAccountUser> {
    const { fetch: fetchImpl, ...rest } = options;
    return unwrapGitHubAuth(
        await loadNativeProviders().providersCall('fetchGitHubUser', JSON.stringify([rest]), hostFetch(fetchImpl)),
    ) as GitHubAccountUser;
}

export async function listAzureCliAccounts(run: AzRunner): Promise<AzureCliAccount[]> {
    const az = async (text: string) => JSON.stringify(await run(JSON.parse(text) as string[]));
    return unwrap(
        await loadNativeProviders().providersCall('listAzureCliAccounts', '[]', undefined, az),
    ) as AzureCliAccount[];
}
