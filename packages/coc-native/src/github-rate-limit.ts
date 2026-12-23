import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

/** A GitHub request limit, with a deadline in milliseconds since the epoch. */
export class GitHubRateLimitError extends Error {
    readonly name = 'GitHubRateLimitError';
    readonly status = 429;
    readonly statusCode = 429;

    constructor(readonly retryAt?: number) {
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

/** Use the same time and wording for server responses and agent tools. */
export function githubRateLimitMessage(retryAt?: number): string {
    if (retryAt === undefined || !Number.isFinite(retryAt)) {
        return "GitHub's request limit for this account is used up. Try again later.";
    }
    const date = new Date(Math.ceil(retryAt / 60_000) * 60_000);
    if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() > 9999) {
        return "GitHub's request limit for this account is used up. Try again later.";
    }
    const time = date.toISOString().slice(0, 16).replace('T', ' ');
    return `GitHub's request limit for this account is used up until ${time} UTC.`;
}

/** Interpret GitHub's primary and secondary HTTP rate-limit headers. */
export function githubRateLimitFromResponse(
    status: number,
    headers: { get(name: string): string | null },
    message = '',
    now = Date.now(),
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
    return new GitHubRateLimitError(after !== undefined ? now + after * 1000 : reset === undefined ? undefined : reset * 1000);
}

function rateLimitDirectory(): string {
    const home = process.env.HOME ?? process.env.USERPROFILE ?? os.homedir();
    return process.env.COC_GITHUB_RATE_LIMIT_DIR ?? path.join(home, '.coc', 'github-request-limits');
}

function scopeKey(origin: string, scope: string): string {
    return createHash('sha256').update(origin).update('\0').update(scope).digest('hex');
}

function tokenScope(origin: string, token: string): string {
    return scopeKey(origin, `${token.split('.').length === 3 ? 'bearer' : 'token'} ${token}`);
}

/** Share the account behind a token with the native clients, without storing either. */
export async function registerGitHubRateLimitAccount(host: string, login: string, token: string): Promise<void> {
    const testBase = process.env.COC_TEST_GITHUB_API;
    const base = testBase && /^http:\/\/127\.0\.0\.1:\d+$/.test(testBase)
        ? testBase : host.toLowerCase() === 'github.com' ? 'https://api.github.com' : `https://${host}`;
    const origin = new URL(base).origin;
    const tokenKey = tokenScope(origin, token);
    const accountKey = scopeKey(origin, `account:${login.toLowerCase()}`);
    const dir = rateLimitDirectory();
    const target = path.join(dir, `alias.${tokenKey}`);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    try {
        if (await fs.readFile(target, 'utf8') === accountKey) return;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const temp = path.join(dir, `.alias-${randomUUID()}`);
    try {
        await fs.writeFile(temp, accountKey, { flag: 'wx', mode: 0o600 });
        await fs.rename(temp, target);
    } finally {
        await fs.rm(temp, { force: true });
    }
}

/** Share a limit found by a caller that does not use the native GitHub transport. */
export async function recordGitHubRateLimit(base: string, token: string, retryAt?: number): Promise<void> {
    const now = Date.now();
    const deadline = retryAt ?? now + 60_000;
    if (!Number.isSafeInteger(deadline) || deadline <= now) return;
    const dir = rateLimitDirectory();
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const key = tokenScope(new URL(base).origin, token);
    const keys = [key];
    try {
        const account = await fs.readFile(path.join(dir, `alias.${key}`), 'utf8');
        if (!/^[0-9a-f]{64}$/.test(account)) throw new Error('Invalid GitHub account limit mapping');
        keys.push(account);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    for (const scope of new Set(keys)) {
        try {
            const file = await fs.open(path.join(dir, `${scope}.${deadline}.${retryAt ?? 0}`), 'wx', 0o600);
            await file.close();
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
    }
}

/** Read the shared limit before a caller outside the native transport sends a request. */
export async function activeGitHubRateLimit(base: string, token: string): Promise<GitHubRateLimitError | undefined> {
    const dir = rateLimitDirectory();
    const key = tokenScope(new URL(base).origin, token);
    const keys = [key];
    try {
        const account = await fs.readFile(path.join(dir, `alias.${key}`), 'utf8');
        if (!/^[0-9a-f]{64}$/.test(account)) throw new Error('Invalid GitHub account limit mapping');
        keys.push(account);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    let names: string[];
    try {
        names = await fs.readdir(dir);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
    }
    let latest: { deadline: number; retryAt?: number } | undefined;
    for (const name of names) {
        const match = /^([0-9a-f]{64})\.(\d+)\.(\d+)$/.exec(name);
        if (!match || !keys.includes(match[1])) continue;
        const deadline = Number(match[2]);
        const retryAt = Number(match[3]);
        if (!Number.isSafeInteger(deadline) || !Number.isSafeInteger(retryAt) || deadline <= Date.now()) continue;
        if (!latest || deadline > latest.deadline) latest = { deadline, retryAt: retryAt || undefined };
    }
    return latest && new GitHubRateLimitError(latest.retryAt);
}
