/**
 * Reads the newest page of a GitHub repo's PRs, issues, releases or workflow
 * runs with a conditional request, and normalizes each entry to a RepoItem.
 *
 * An unchanged list comes back as 304, which GitHub does not count against
 * the rate limit, so polling a quiet repo every minute is nearly free.
 */

import type { RepoEventKind } from '@plusplusoneplusplus/coc-client';
import type { RepoItem } from './repo-event-diff';

export interface GitHubRepoRef {
    owner: string;
    repo: string;
}

export type ListPageResult =
    | { status: 'not-modified' }
    | { status: 'ok'; etag?: string; items: RepoItem[] };

/** GitHub refused for rate limiting; retry at `retryAt` (ms since epoch). */
export class RepoEventRateLimitError extends Error {
    constructor(readonly retryAt: number) {
        super('GitHub rate limit reached');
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

const PAGE_PATHS: Record<RepoEventKind, string> = {
    pull_request: 'pulls?state=all&sort=updated&direction=desc&per_page=50',
    issues: 'issues?state=all&sort=updated&direction=desc&per_page=50',
    release: 'releases?per_page=30',
    workflow_run: 'actions/runs?per_page=30',
};

/** Longest body kept on an event; the rest is cut. */
const MAX_BODY_CHARS = 8 * 1024;
const MAX_TITLE_CHARS = 300;

export interface GitHubListOptions {
    token: string;
    etag?: string;
    fetch?: typeof fetch;
    now?: () => number;
}

export async function fetchGitHubRepoItems(
    ref: GitHubRepoRef,
    kind: RepoEventKind,
    options: GitHubListOptions,
): Promise<ListPageResult> {
    const url = `https://api.github.com/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}/${PAGE_PATHS[kind]}`;
    const headers: Record<string, string> = {
        Authorization: `Bearer ${options.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'coc-repo-events',
    };
    if (options.etag) headers['If-None-Match'] = options.etag;

    let response: Response;
    try {
        response = await (options.fetch ?? fetch)(url, {
            headers,
            redirect: 'error',
            signal: AbortSignal.timeout(30_000),
        });
    } catch {
        throw new RepoEventSourceError('GitHub request failed or timed out');
    }
    if (response.status === 304) return { status: 'not-modified' };

    const now = (options.now ?? Date.now)();
    if (response.status === 429 || (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0')) {
        throw new RepoEventRateLimitError(rateLimitRetryAt(response.headers, now));
    }
    if (!response.ok) {
        const hint = response.status === 401 ? ' (check the GitHub token in Admin > Providers)'
            : response.status === 404 ? ' (repo not found, or the token cannot read it)' : '';
        throw new RepoEventSourceError(`GitHub returned HTTP ${response.status}${hint}`, response.status);
    }

    let json: unknown;
    try {
        json = await response.json();
    } catch {
        throw new RepoEventSourceError('GitHub returned invalid JSON');
    }
    const list = kind === 'workflow_run' ? (json as { workflow_runs?: unknown })?.workflow_runs : json;
    if (!Array.isArray(list)) throw new RepoEventSourceError('GitHub returned an unexpected response');
    const items = list
        .map(raw => toRepoItem(kind, raw as GitHubRaw))
        .filter((item): item is RepoItem => item !== undefined);
    return { status: 'ok', etag: response.headers.get('etag') ?? undefined, items };
}

function rateLimitRetryAt(headers: Headers, now: number): number {
    const retryAfter = Number(headers.get('retry-after'));
    if (Number.isFinite(retryAfter) && retryAfter > 0) return now + retryAfter * 1000;
    const reset = Number(headers.get('x-ratelimit-reset'));
    if (Number.isFinite(reset) && reset * 1000 > now) return reset * 1000;
    return now + 60_000;
}

interface GitHubRaw {
    id?: unknown;
    number?: unknown;
    html_url?: unknown;
    created_at?: unknown;
    updated_at?: unknown;
    state?: unknown;
    status?: unknown;
    conclusion?: unknown;
    title?: unknown;
    name?: unknown;
    body?: unknown;
    draft?: unknown;
    merged_at?: unknown;
    user?: { login?: unknown };
    author?: { login?: unknown };
    actor?: { login?: unknown };
    labels?: Array<{ name?: unknown } | string>;
    assignees?: Array<{ login?: unknown }>;
    base?: { ref?: unknown };
    head?: { ref?: unknown; sha?: unknown };
    head_branch?: unknown;
    head_sha?: unknown;
    tag_name?: unknown;
    published_at?: unknown;
    pull_request?: unknown;
}

function str(value: unknown, max = 500): string | undefined {
    return typeof value === 'string' && value ? value.slice(0, max) : undefined;
}

function toRepoItem(kind: RepoEventKind, raw: GitHubRaw): RepoItem | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const createdAt = str(raw.created_at);
    const url = str(raw.html_url, 2000);
    if (!createdAt || !url) return undefined;
    const updatedAt = str(raw.updated_at) ?? str(raw.published_at) ?? createdAt;

    switch (kind) {
        case 'pull_request':
        case 'issues': {
            // The issues list includes PRs; those come from the pulls list instead.
            if (kind === 'issues' && raw.pull_request !== undefined) return undefined;
            if (typeof raw.number !== 'number') return undefined;
            const item: RepoItem = {
                id: raw.number,
                url,
                createdAt,
                updatedAt,
                state: raw.state === 'closed' ? 'closed' : 'open',
                author: str(raw.user?.login),
                title: str(raw.title, MAX_TITLE_CHARS),
                body: str(raw.body, MAX_BODY_CHARS),
                labels: (raw.labels ?? [])
                    .map(l => (typeof l === 'string' ? l : str(l?.name)))
                    .filter((l): l is string => !!l),
            };
            if (kind === 'pull_request') {
                item.merged = typeof raw.merged_at === 'string';
                item.draft = raw.draft === true;
                item.base = str(raw.base?.ref);
                item.head = str(raw.head?.ref);
                item.headSha = str(raw.head?.sha);
            } else {
                item.assignees = (raw.assignees ?? []).map(a => str(a?.login)).filter((a): a is string => !!a);
            }
            return item;
        }
        case 'release': {
            if (typeof raw.id !== 'number') return undefined;
            return {
                id: raw.id,
                url,
                createdAt,
                updatedAt,
                state: raw.draft === true ? 'draft' : 'published',
                draft: raw.draft === true,
                author: str(raw.author?.login),
                title: str(raw.name, MAX_TITLE_CHARS),
                body: str(raw.body, MAX_BODY_CHARS),
                tag: str(raw.tag_name),
            };
        }
        case 'workflow_run': {
            if (typeof raw.id !== 'number') return undefined;
            return {
                id: raw.id,
                url,
                createdAt,
                updatedAt,
                state: str(raw.status) ?? 'unknown',
                author: str(raw.actor?.login),
                workflow: str(raw.name),
                conclusion: str(raw.conclusion),
                branch: str(raw.head_branch),
                headSha: str(raw.head_sha),
            };
        }
    }
}
