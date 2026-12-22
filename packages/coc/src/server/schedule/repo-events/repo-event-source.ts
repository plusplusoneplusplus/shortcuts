/**
 * Where a workspace's repo events come from: its GitHub or Azure DevOps
 * origin. Each provider reads the newest page of a list and normalizes every
 * entry to a RepoItem; coc-native's `diffRepoItems` turns pages into events.
 */

import type { RepoEventKind } from '@plusplusoneplusplus/coc-shared/coc';
import type { RepoItem } from '@plusplusoneplusplus/coc-native';

export type RepoSource =
    | { provider: 'github'; owner: string; repo: string }
    | { provider: 'ado'; orgUrl: string; project: string; repo: string };

export type RepoSourceProvider = RepoSource['provider'];

export const REPO_SOURCE_LABELS: Record<RepoSourceProvider, string> = {
    github: 'GitHub',
    ado: 'Azure DevOps',
};

/** Event kinds each provider can watch. */
export const REPO_SOURCE_KINDS: Record<RepoSourceProvider, readonly RepoEventKind[]> = {
    github: ['pull_request', 'issues', 'release', 'workflow_run'],
    ado: ['pull_request'],
};

/** How the repo is named in events and status: `owner/repo` or `project/repo`. */
export function repoSourceName(source: RepoSource): string {
    return source.provider === 'github' ? `${source.owner}/${source.repo}` : `${source.project}/${source.repo}`;
}

export type ListPageResult =
    | { status: 'not-modified' }
    | { status: 'ok'; etag?: string; items: RepoItem[] };

export interface ListOptions {
    token: string;
    etag?: string;
    fetch?: typeof fetch;
    now?: () => number;
}

/** The provider refused for rate limiting; retry at `retryAt` (ms since epoch). */
export class RepoEventRateLimitError extends Error {
    constructor(readonly retryAt: number, provider = 'GitHub') {
        super(`${provider} rate limit reached`);
        this.name = 'RepoEventRateLimitError';
    }
}

/** Any other failed list read. The message is safe to show. */
export class RepoEventSourceError extends Error {
    constructor(message: string, readonly status?: number) {
        super(message);
        this.name = 'RepoEventSourceError';
    }
}

/** When to retry after a 429/403, from Retry-After or a reset header (seconds since epoch). */
export function rateLimitRetryAt(headers: Headers, now: number, resetHeader?: string): number {
    const retryAfter = Number(headers.get('retry-after'));
    if (Number.isFinite(retryAfter) && retryAfter > 0) return now + retryAfter * 1000;
    const reset = resetHeader ? Number(headers.get(resetHeader)) : NaN;
    if (Number.isFinite(reset) && reset * 1000 > now) return reset * 1000;
    return now + 60_000;
}

/** Truncate a non-empty string, else undefined. */
export function str(value: unknown, max = 500): string | undefined {
    return typeof value === 'string' && value ? value.slice(0, max) : undefined;
}

/** Longest body kept on an event; the rest is cut. */
export const MAX_BODY_CHARS = 8 * 1024;
export const MAX_TITLE_CHARS = 300;
