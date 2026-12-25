/** A GitHub request limit, with a deadline in milliseconds since the epoch. */
export class GitHubRateLimitError extends Error {
    readonly name = 'GitHubRateLimitError';
    readonly status = 429;
    readonly statusCode = 429;

    constructor(
        readonly retryAt?: number,
        readonly resource = 'core',
        readonly secondary = false,
    ) {
        super(githubRateLimitMessage(retryAt));
    }
}

/** Git's HTTP error has no response headers, so it cannot report a reset time. */
export function githubRateLimitFromGitError(url: string, error: unknown): GitHubRateLimitError | undefined {
    const message = error instanceof Error ? error.message : String(error);
    if (/^(?:https?:\/\/|git@)github\.com[/:]/i.test(url) && /rate limit|too many requests|returned error:\s*429\b/i.test(message)) {
        return new GitHubRateLimitError();
    }
    return undefined;
}

/** Use the same time and wording for server responses and agent tools. Apps show the time in the user's zone (coc-shared's `localLimitTimes`). */
export function githubRateLimitMessage(retryAt?: number): string {
    if (retryAt === undefined || !Number.isFinite(retryAt)) {
        return "GitHub's request limit for this account is used up. Try again later.";
    }
    const date = new Date(Math.ceil(retryAt / 60_000) * 60_000);
    if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() > 9999) {
        return "GitHub's request limit for this account is used up. Try again later.";
    }
    return `GitHub's request limit for this account is used up until ${date.toISOString().replace('.000Z', 'Z')}.`;
}

const MAX_BLOCK_MS = 65 * 60_000;

function requestResource(url: string): string {
    let path = url;
    try { path = new URL(url).pathname; } catch { /* accept a path supplied by a caller */ }
    if (path.endsWith('/graphql')) return 'graphql';
    if (path.includes('/search/')) return 'search';
    return 'core';
}

/** Process-local limits for Node fetch paths that do not use the native client. */
export class GitHubRateLimitStore {
    private readonly limits = new Map<string, GitHubRateLimitError>();

    remember(base: string, token: string, url: string, error: GitHubRateLimitError, now = Date.now()): void {
        const deadline = Math.min(error.retryAt ?? now + 60_000, now + MAX_BLOCK_MS);
        if (deadline <= now) return;
        this.prune(now);
        const resource = error.secondary ? '*' : error.resource || requestResource(url);
        this.limits.set(this.key(base, token, resource), new GitHubRateLimitError(deadline, resource, error.secondary));
    }

    get(base: string, token: string, url: string, now = Date.now()): GitHubRateLimitError | undefined {
        this.prune(now);
        const origin = new URL(base).origin;
        const resource = requestResource(url);
        const primary = this.limits.get(this.key(origin, token, resource));
        const secondary = this.limits.get(this.key(origin, token, '*'));
        return !primary ? secondary : !secondary || (primary.retryAt ?? 0) >= (secondary.retryAt ?? 0) ? primary : secondary;
    }

    clear(): void {
        this.limits.clear();
    }

    private key(base: string, token: string, resource: string): string {
        return JSON.stringify([new URL(base).origin, token, resource]);
    }

    private prune(now: number): void {
        for (const [key, error] of this.limits) {
            if (error.retryAt !== undefined && error.retryAt <= now) this.limits.delete(key);
        }
        while (this.limits.size > 256) this.limits.delete(this.limits.keys().next().value!);
    }
}

/** Interpret GitHub's primary and secondary HTTP rate-limit headers. */
export function githubRateLimitFromResponse(
    status: number,
    headers: { get(name: string): string | null },
    message = '',
    now = Date.now(),
    url = '',
): GitHubRateLimitError | undefined {
    const retry = headers.get('retry-after');
    const exhausted = headers.get('x-ratelimit-remaining')?.trim() === '0';
    if (status !== 429 && !(status === 403 && (exhausted || retry !== null || /rate limit/i.test(message)))) {
        return undefined;
    }
    const seconds = (value: string | null): number | undefined => {
        if (value === null || !/^\d+$/.test(value.trim())) return undefined;
        const n = Number(value);
        return Number.isSafeInteger(n) ? n : undefined;
    };
    const after = seconds(retry);
    const reset = seconds(headers.get('x-ratelimit-reset'));
    const requestedDeadline = after !== undefined ? now + after * 1000 : reset === undefined ? undefined : reset * 1000;
    const retryAt = requestedDeadline === undefined
        ? undefined
        : Math.min(requestedDeadline, now + MAX_BLOCK_MS);
    const resource = headers.get('x-ratelimit-resource')?.trim().toLowerCase()
        || (url ? requestResource(url) : 'core');
    return new GitHubRateLimitError(retryAt, resource, retry !== null);
}
