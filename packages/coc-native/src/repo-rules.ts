/**
 * What coc's pull request reads and repo file actions decide, natively
 * (`rust/core/src/repos/rules.rs`): how long a read stays cached, which pull
 * requests a list page holds, what status a provider failure answers, whether
 * a pull request may be merged and which spans may be replaced. coc keeps the
 * provider calls, the caches and the requests.
 */

import { AuthError } from './sdks';
import type { NativeGitRemotePatchSource } from './git';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { PullRequestPreconditionError } from './providers';
import type { ProviderPullRequest, ProviderPullRequestAutoMerge, ProviderPullRequestCheck, ProviderPullRequestStatus } from './providers';

/** The slice of the addon this capability needs. */
export interface NativeRepoRulesAddon {
    repoRuleRun: typeof Bindings.repoRuleRun;
}

/** Required capability; a missing or stale addon is a hard error. */
export function loadNativeRepoRules(): NativeRepoRulesAddon {
    const addon = loadNativeAddon() as unknown as NativeRepoRulesAddon | null;
    if (typeof addon?.repoRuleRun === 'function') return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the repo rules capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

function run<T>(op: { op: string } & Record<string, unknown>): T {
    return JSON.parse(loadNativeRepoRules().repoRuleRun(JSON.stringify(op))) as T;
}

/** How long a read stays current; `serveStale: false` makes readers wait for the provider once it expires. */
export interface PrReadLifetime {
    ttlMs: number;
    serveStale?: boolean;
}

/** What a cached pull request read may be used for. */
export interface PrReadCacheFacts {
    expiresAt: number;
    /** False: never answer from this entry once expired (it is about a moving target). */
    serveStale?: false;
    /** What the entry was read for (e.g. the head commit); a reader with another tag ignores it. */
    tag?: string;
}

/**
 * `hit` answers from the entry; `stale` (expired within the last hour) answers
 * from it and refreshes behind the reader; `expired` waits for the provider but
 * keeps the entry in case that fails; `miss` has nothing to keep.
 */
export function prCacheRead(entry: PrReadCacheFacts | undefined, now: number, options: { tag?: string; force?: boolean } = {}): 'hit' | 'stale' | 'expired' | 'miss' {
    return run({
        op: 'cacheRead', now, tag: options.tag, force: options.force,
        entry: entry && { expiresAt: entry.expiresAt, serveStale: entry.serveStale, tag: entry.tag },
    });
}

/** 10 minutes once merged or closed; 45 seconds, never served stale, in any other state. */
export function prDetailLifetime(status: string | undefined): PrReadLifetime {
    return run({ op: 'detailLifetime', status });
}

/** Lifetime of a pull request's checks, from its status (undefined when unknown) and theirs. */
export function prChecksLifetime(status: string | undefined, checks: ReadonlyArray<{ status?: string }>): PrReadLifetime {
    return run({ op: 'checksLifetime', status, checks: checks.map(check => check.status) });
}

export interface PrListPage {
    /** At most 100; 25 by default. */
    top?: number;
    skip?: number;
    /** Matches author display names or ids. */
    author?: string;
    /** Matches titles. */
    search?: string;
}

/** One page of an already sorted list. The filters apply to the page, so it can be shorter than `top`. */
export function prListPage<T extends { title: string; author?: { displayName?: string; id?: string } }>(prs: readonly T[], page: PrListPage): T[] {
    const facts = prs.map(pr => ({ title: pr.title, authorName: pr.author?.displayName, authorId: pr.author?.id }));
    return run<number[]>({ op: 'listPage', prs: facts, ...page }).map(index => prs[index]);
}

/** The status a failed provider read (401) or write (400, 401, 404, 409) answers; undefined passes the error on. */
export function prProviderErrorStatus(error: unknown, operation: 'read' | 'write'): 400 | 401 | 404 | 409 | undefined {
    const from = error as { status?: unknown; statusCode?: unknown; cause?: { statusCode?: unknown } } | null | undefined;
    return run<400 | 401 | 404 | 409 | null>({
        op: 'errorStatus',
        write: operation === 'write',
        isError: error instanceof Error,
        message: error instanceof Error ? error.message : String(error),
        authCode: error instanceof AuthError ? error.code : undefined,
        precondition: error instanceof PullRequestPreconditionError,
        status: from?.status ?? from?.statusCode ?? from?.cause?.statusCode,
    }) ?? undefined;
}

/** Whether git failed because the clone does not hold a commit. */
export function isMissingCommitError(error: unknown): boolean {
    return run({ op: 'missingCommit', message: error instanceof Error ? error.message : String(error) });
}

/** Why the pull request can't be merged now, or undefined when it can. */
export function prMergeRefusal(prId: string, pr: ProviderPullRequest, expectedHeadSha?: string): string | undefined {
    return run<string | null>({
        op: 'mergeRefusal', prId, expectedHeadSha,
        pr: { status: pr.status, isDraft: pr.isDraft, headSha: pr.headSha, mergeState: pr.mergeability?.state },
    }) ?? undefined;
}

/** Compared by login when both have one, else by id; undefined when neither can be compared. */
export function prViewerIsAuthor(viewer: { id?: string; login?: string }, author: { id?: string | number; login?: string } | undefined): boolean | undefined {
    if (!author) return undefined;
    return run<boolean | null>({
        op: 'viewerIsAuthor',
        viewer: { id: viewer.id, login: viewer.login },
        author: { id: author.id, login: author.login },
    }) ?? undefined;
}

/** A pull request with the state of its checks. */
export interface OriginPullRequestChecksSnapshot {
    prStatus: ProviderPullRequestStatus;
    prNumber: number | string;
    /** The PR's web page, when the provider reports it. */
    prUrl?: string;
    autoMerge?: ProviderPullRequestAutoMerge;
    /** PR head (source) branch name, when the provider reports it. */
    headRef?: string;
    /** PR head (source branch tip) commit SHA, when the provider reports it. */
    headSha?: string;
    baseSha?: string;
    baseRef?: string;
    prKey?: string;
    mergeability?: ProviderPullRequest['mergeability'];
    checksHeadSha?: string;
    checks: ProviderPullRequestCheck[];
}

/**
 * The snapshot of a pull request read before (`first`) and after (`current`) its
 * checks. When its head or base moved in between, the checks are left out and
 * its merge state is unknown, rather than pairing old green checks with a new
 * merge preview.
 */
export function prChecksSnapshot(first: ProviderPullRequest, current: ProviderPullRequest, checks: ProviderPullRequestCheck[]): OriginPullRequestChecksSnapshot {
    const { stable, snapshot } = run<{ stable: boolean; snapshot: Omit<OriginPullRequestChecksSnapshot, 'checks'> }>({
        op: 'checksSnapshot',
        first: { headSha: first.headSha, baseSha: first.baseSha },
        current: {
            status: current.status, number: current.number, url: current.url, autoMerge: current.autoMerge,
            sourceBranch: current.sourceBranch, targetBranch: current.targetBranch,
            headSha: current.headSha, baseSha: current.baseSha, mergeability: current.mergeability,
        },
    });
    return { ...snapshot, checks: stable ? checks : [] };
}

/** Who a pull request's stored patch belongs to. Throws for a remote of no known provider. */
export function prPatchSource(remoteUrl: string, prId: number | string, adoOrgUrl?: string): NativeGitRemotePatchSource {
    return run({ op: 'patchSource', remoteUrl, prId, adoOrgUrl });
}

/** What is wrong with a replace request's spans, or undefined when it may run. */
export function replaceFilesProblem(query: string, files: ReadonlyArray<{ path: string; targets: ReadonlyArray<{ line: number }> }>): string | undefined {
    return run<string | null>({
        op: 'replaceProblem', query,
        files: files.map(file => ({ path: file.path, lines: file.targets.map(target => target.line) })),
    }) ?? undefined;
}

/** Whether a failed replace was the caller's mistake or named something missing; undefined for anything else. */
export function replaceErrorKind(error: unknown): 'invalid' | 'not-found' | undefined {
    return run<'invalid' | 'not-found' | null>({
        op: 'replaceErrorKind',
        code: (error as { code?: unknown } | null | undefined)?.code,
        message: error instanceof Error ? error.message : String(error),
    }) ?? undefined;
}

/** What changed for an open Explorer. */
export interface ExplorerChange {
    /** Repo-relative directories (`/` separators, `''` = root) whose listing changed. */
    dirs: string[];
    /** True when the change cannot be localized: reload every loaded directory. */
    rescan: boolean;
}

/** Parent directories of a watch batch's changed paths, each once. */
export function explorerChangeFromBatch(batch: { paths: readonly string[]; rescan: boolean }): ExplorerChange {
    return run({ op: 'explorerChange', paths: batch.paths, rescan: batch.rescan });
}

/** The opt-in `worktree` field of a launch; no `value` when omitted or `enabled: false`. `error` is a client-facing message. */
export function parseWorktreeRequest(request: unknown): { value?: { enabled: true; baseRef?: string }; error?: string } {
    return run({ op: 'worktreeRequest', request });
}
