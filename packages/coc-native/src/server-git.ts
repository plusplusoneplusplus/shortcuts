/**
 * coc's `server/git` helpers that need no JavaScript callbacks, run natively
 * (`rust/core/src/server_git/`):
 *
 * - the `query_pull_request` tool's argument parsing, opaque cursors,
 *   provider error mapping, CI summaries and GitHub / Azure DevOps result
 *   mapping (coc's `query-pull-requests-service.ts` keeps the provider
 *   clients and the paging);
 * - `createPullRequest`'s provider detection, credential-refusal and
 *   auto-merge failure classification and branch names;
 * - patch-transfer provenance metadata;
 * - the commit-reorder autopilot prompt;
 * - the per-repo `auto-pull-state.json` file and the boot scheduling math.
 *
 * Values cross as JSON text in JavaScript key order. Error objects cross as
 * probes: the fields the rules read, each as `null` (nullish), a number
 * (`{ nonFinite }` for NaN and ±Infinity), a string or boolean, or `{ type }`.
 * Failures the old code threw as its own error classes come back as
 * `{ error: { code, message } }` for the caller to wrap.
 */

import * as path from 'node:path';

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

const FUNCTIONS = [
    'serverGitParsePrQueryRequest', 'serverGitEncodePrQueryCursor', 'serverGitPrQueryError', 'serverGitPrErrorInfo',
    'serverGitSummarizeChecks', 'serverGitMapGithubSearchNodes', 'serverGitLatestGithubVotes',
    'serverGitMapAdoPullRequests', 'serverGitAdoMergeability', 'serverGitAdoVote', 'serverGitToPrAuthor',
    'serverGitDetectPullRequestProvider', 'serverGitCreatePrErrorInfo', 'serverGitNotAuthorizedMessage',
    'serverGitBranchBaseName', 'serverGitBuildPatchTransferMetadata', 'serverGitToGitOpCommitMetadata',
    'serverGitRebaseReorderPrompt', 'serverGitReadAutoPullState', 'serverGitWriteAutoPullState',
    'serverGitFirstTickDelayMs',
] as const;

type NativeServerGitAddon = Pick<typeof Bindings, typeof FUNCTIONS[number]>;

function addon(): NativeServerGitAddon {
    const loaded = loadNativeAddon() as Partial<NativeServerGitAddon> | null;
    if (loaded && FUNCTIONS.every(name => typeof loaded[name] === 'function')) return loaded as NativeServerGitAddon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the server git capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** A value, or the code and message of the error the old code threw. */
export type ServerGitResult<T> = { value: T; error?: undefined } | { value?: undefined; error: { code: string; message: string } };

/**
 * Lone surrogates cannot cross as JSON text the native parser accepts, so
 * strings are made well-formed (U+FFFD) on the way in.
 */
function wellFormed(_key: string, value: unknown): unknown {
    return typeof value === 'string' ? (value as string & { toWellFormed(): string }).toWellFormed() : value;
}

function json(value: unknown): string {
    return JSON.stringify(value, wellFormed) ?? 'null';
}

function optionalJson(value: unknown): string | undefined {
    return value === undefined ? undefined : JSON.stringify(value, wellFormed);
}

/** Throws the `TypeError` the old mapping code threw on malformed provider data. */
function valueOrTypeError<T>(text: string): T {
    const result = JSON.parse(text) as ServerGitResult<T>;
    if (result.error) throw new TypeError(result.error.message);
    return result.value as T;
}

// ── error probes ────────────────────────────────────────────────────────────

function leaf(value: unknown): unknown {
    if (value === undefined || value === null) return null;
    if (typeof value === 'number') return Number.isFinite(value) ? value : { nonFinite: String(value) };
    if (typeof value === 'string' || typeof value === 'boolean') return value;
    return { type: typeof value };
}

function queryProbe(err: unknown): Record<string, unknown> {
    if (!err || typeof err !== 'object') return {};
    const e = err as Record<string, any>;
    const headers = e.response?.headers;
    const errors = e.errors;
    return {
        status: leaf(e.status),
        statusCode: leaf(e.statusCode),
        responseStatus: leaf(e.response?.status),
        errorKind: leaf(e.errorKind),
        kind: leaf(e.kind),
        rateLimitRemaining: headers ? String(headers['x-ratelimit-remaining']) : null,
        message: leaf(e.message),
        errorTypes: Array.isArray(errors) && errors.length > 0 ? errors.map((x: any) => String(x?.type ?? '')) : null,
    };
}

function createProbe(err: unknown): Record<string, unknown> {
    const e = err as Record<string, any> | null | undefined;
    const headers = e?.response?.headers ?? e?.headers;
    const read = (key: string): unknown => {
        if (!headers) return null;
        if (typeof headers.get === 'function') return leaf(headers.get(key));
        const value = headers[key];
        return value == null ? null : String(value);
    };
    return {
        status: leaf(e?.status),
        errorKind: leaf(e?.errorKind),
        kind: leaf(e?.kind),
        name: leaf(e?.name),
        reason: leaf(e?.reason),
        transient: leaf(e?.transient),
        rateLimitRemaining: read('x-ratelimit-remaining'),
        retryAfter: read('retry-after'),
        stderr: typeof e?.stderr === 'string' ? e.stderr : null,
        message: typeof e?.message === 'string' ? e.message : null,
        string: String(err),
    };
}

// ── pull request queries ────────────────────────────────────────────────────

/**
 * Validates `query_pull_request` arguments into a request
 * (`{ mode: 'query', identity, filters, limit, position? }` or
 * `{ mode: 'get', identity, ids }`). Errors carry `invalid-input`,
 * `invalid-cursor` or `unsupported-filter`.
 */
export function parsePrQueryArgs(args: unknown): ServerGitResult<unknown> {
    return JSON.parse(addon().serverGitParsePrQueryRequest(json(args)));
}

/** A self-contained cursor bound to the provider, repository and filter set. */
export function encodePrQueryCursor(identity: unknown, filters: unknown, position: unknown): string {
    return addon().serverGitEncodePrQueryCursor(json(identity), json(filters), json(position));
}

/**
 * The sanitized whole-call error for a provider failure: `repository` and
 * `request` as `toPrQueryError` mapped them, `search` for a GitHub search.
 */
export function prQueryErrorFor(
    err: unknown,
    provider: 'github' | 'ado',
    context: 'repository' | 'request' | 'search',
): { code: string; message: string } {
    return JSON.parse(addon().serverGitPrQueryError(json(queryProbe(err)), provider, context));
}

/** A provider failure's numeric HTTP status and whether it is a rate limit. */
export function prErrorInfo(err: unknown): { status?: number; rateLimited: boolean } {
    const info = addon().serverGitPrErrorInfo(json(queryProbe(err)));
    return { ...(info.status != null ? { status: info.status } : {}), rateLimited: info.rateLimited };
}

/** Aggregates check statuses into one CI state with counts. */
export function summarizeChecks<S extends string>(statuses: readonly S[]): {
    state: 'passing' | 'failing' | 'pending' | 'none';
    counts: { success: number; failure: number; pending: number; other: number };
} {
    return JSON.parse(addon().serverGitSummarizeChecks([...statuses].map(String)));
}

/** GitHub search nodes with a numeric `number`, as query candidates. */
export function mapGitHubSearchNodes<T>(nodes: unknown): T[] {
    return valueOrTypeError(addon().serverGitMapGithubSearchNodes(json(nodes)));
}

/** One review per user: the latest deciding vote, else `no-vote`. */
export function latestGitHubVotes<T>(reviewers: unknown): T[] {
    return valueOrTypeError(addon().serverGitLatestGithubVotes(json(reviewers)));
}

/** Azure DevOps pull requests with a numeric `pullRequestId`, as query candidates. */
export function mapAdoPullRequests<T>(prs: unknown, webRepoUrl: string): T[] {
    return valueOrTypeError(addon().serverGitMapAdoPullRequests(json(prs), webRepoUrl));
}

/** Azure DevOps `mergeStatus` as a mergeability state. */
export function adoMergeability(status: unknown): { state: 'mergeable' | 'conflicting' | 'blocked' | 'unknown'; blockedReason?: string } {
    return JSON.parse(addon().serverGitAdoMergeability(optionalJson(status)));
}

/** An Azure DevOps reviewer vote as a review vote. */
export function adoVote(vote: unknown): 'approved' | 'approved-with-suggestions' | 'waiting-for-author' | 'rejected' | 'no-vote' {
    return addon().serverGitAdoVote(optionalJson(vote)) as ReturnType<typeof adoVote>;
}

/** The truthy `id`, `login` and `displayName` of an identity. */
export function toPrAuthor(identity: unknown): { id?: string; login?: string; displayName?: string } {
    return JSON.parse(addon().serverGitToPrAuthor(optionalJson(identity)));
}

// ── pull request creation ───────────────────────────────────────────────────

/** `ado` for Azure DevOps hosts, `github` for other network remotes; else an `unknown-remote` error. */
export function detectPullRequestProviderResult(remoteUrl: string): ServerGitResult<'github' | 'ado'> {
    return JSON.parse(addon().serverGitDetectPullRequestProvider(remoteUrl));
}

export interface CreatePullRequestErrorInfo {
    /** The remote refused CoC's credentials (rate limits excluded). */
    isAuthRefusal: boolean;
    /** Trimmed `stderr`, else `message`, else `String(err)`. */
    errorText: string;
    /** A refusal marked as passing, or a 5xx / network failure. */
    transientAutoMergeFailure: boolean;
    /** The `autoMerge` result reporting this failure after `attempts` tries. */
    autoMergeFailure: { requested: true; enabled: false; reason: string; warning: string };
}

/** Classifies a git or provider failure while opening a pull request. */
export function createPullRequestErrorInfo(err: unknown, attempts = 1): CreatePullRequestErrorInfo {
    const info = addon().serverGitCreatePrErrorInfo(json(createProbe(err)), attempts);
    return {
        isAuthRefusal: info.isAuthRefusal,
        errorText: info.errorText,
        transientAutoMergeFailure: info.transientAutoMergeFailure,
        autoMergeFailure: JSON.parse(info.autoMergeFailureJson),
    };
}

/** The `not-authorized` message: what the remote said and what access is needed. */
export function pullRequestNotAuthorizedMessage(provider: 'github' | 'ado', detail: string): string {
    return addon().serverGitNotAuthorizedMessage(provider, detail);
}

/** `pr/<short-sha>-<slug>` from the first commit's subject. */
export function pullRequestBranchBaseName(shortSha: string, subject: string): string {
    return addon().serverGitBranchBaseName(shortSha, subject);
}

// ── patch transfer ──────────────────────────────────────────────────────────

/**
 * The `cherry-pick-transfer` job metadata from an untrusted request body plus
 * the target state: every field length-capped, newline-free and screened for
 * local paths.
 */
export function buildPatchTransferMetadata<T>(
    body: Record<string, unknown>,
    targetWorkspace: { id: string; name?: string },
    targetBranch: string,
    targetHead: string | undefined,
    stashed: boolean,
): T {
    return JSON.parse(addon().serverGitBuildPatchTransferMetadata(
        json(body),
        json({ id: targetWorkspace.id, name: targetWorkspace.name }),
        json(targetBranch),
        optionalJson(targetHead),
        json(stashed),
    ));
}

/** A `BranchService` patch-export payload as provenance metadata. */
export function toGitOpCommitMetadata<T>(payload: {
    commitHash: string;
    subject: string;
    authorName: string;
    authorEmail: string;
    authorDate: string;
}): T {
    return JSON.parse(addon().serverGitToGitOpCommitMetadata(json(payload)));
}

// ── commit reorder ──────────────────────────────────────────────────────────

/** Instructions for the autopilot session that reorders `commits` (oldest first). */
export function buildRebaseReorderPrompt(repoRoot: string, commits: readonly unknown[], platform: NodeJS.Platform = process.platform): string {
    return addon().serverGitRebaseReorderPrompt(repoRoot, commits.map(String), platform === 'win32');
}

// ── auto-pull state ─────────────────────────────────────────────────────────

/** File name under `<dataDir>/repos/<workspaceId>/` holding the run state. */
export const AUTO_PULL_STATE_FILE_NAME = 'auto-pull-state.json';

/** Terminal outcome of one auto-pull tick. */
export type AutoPullOutcome =
    | 'success'
    | 'failed'
    | 'failed-conflict'
    | 'skipped-dirty'
    | 'skipped-precheck-error'
    | 'skipped-in-flight'
    | 'skipped-in-progress';

/** One repo's last auto-pull result, as persisted and as served to the client. */
export interface AutoPullRunState {
    /** ISO timestamp of the tick that produced `outcome`. */
    lastRunAt: string;
    outcome: AutoPullOutcome;
    /** Detail for skips and failures. Absent on plain success. */
    message?: string;
}

function autoPullStatePath(dataDir: string, workspaceId: string): string {
    return path.join(dataDir, 'repos', workspaceId, AUTO_PULL_STATE_FILE_NAME);
}

/** A repo's persisted run state; `undefined` for "never run" (missing or unusable file). Never throws. */
export function readAutoPullState(dataDir: string, workspaceId: string): AutoPullRunState | undefined {
    const text = addon().serverGitReadAutoPullState(autoPullStatePath(dataDir, workspaceId));
    return text == null ? undefined : JSON.parse(text);
}

/** Writes a repo's run state atomically (write-then-rename). Best-effort. */
export function writeAutoPullState(dataDir: string, workspaceId: string, state: AutoPullRunState): void {
    addon().serverGitWriteAutoPullState(autoPullStatePath(dataDir, workspaceId), json(state));
}

export interface FirstTickDelayOptions {
    /** Persisted state, or `undefined` when the repo has never auto-pulled. */
    state: AutoPullRunState | undefined;
    intervalMinutes: number;
    /** Epoch millis "now". */
    now: number;
    /** Position of this repo among the overdue repos armed in this pass. */
    staggerIndex?: number;
}

/**
 * Delay (ms) until a repo's first tick after boot: a full interval when it
 * never ran, the rest of `lastRunAt + interval` when it ran recently, else a
 * short staggered delay.
 */
export function computeFirstTickDelayMs(options: FirstTickDelayOptions): number {
    return addon().serverGitFirstTickDelayMs(
        options.state ? String(options.state.lastRunAt) : undefined,
        options.intervalMinutes,
        options.now,
        options.staggerIndex,
    );
}
