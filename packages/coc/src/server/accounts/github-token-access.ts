/**
 * What a GitHub token can do, as far as GitHub tells. Read-only calls only
 * (the receive-pack advertisement git itself makes before a push); nothing is pushed.
 * It never throws and never blocks adding a token: a read-only token is a
 * valid choice, so problems come back as warnings.
 */

import { describeGitHubToken, githubApiBase, type AccountsFetch, type GitHubTokenAccess, type RepoPushState } from '@plusplusoneplusplus/coc-native';

const MAX_REPOS = 20;
const TIMEOUT_MS = 10_000;
const CONCURRENCY = 4;

/**
 * The check git makes before a push: the receive-pack advertisement. It
 * changes nothing. 200 = can push, 403 = cannot, anything else = unknown.
 * Redirects are not followed, so the token never goes to another host.
 */
async function receivePackState(fetchImpl: AccountsFetch, token: string, host: string, repo: string): Promise<RepoPushState> {
    try {
        const response = await fetchImpl(`https://${host}/${repo}.git/info/refs?service=git-receive-pack`, {
            headers: { Authorization: `Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}` },
            signal: AbortSignal.timeout(TIMEOUT_MS),
            redirect: 'manual',
        });
        if (response.status === 200) return 'can-push';
        if (response.status === 403) return 'read-only';
        return 'unknown';
    } catch {
        return 'unknown';
    }
}

/** `permissions.push === false` is read-only; `true` is only the user's role, so it never says yes. */
async function apiSaysReadOnly(fetchImpl: AccountsFetch, token: string, host: string, repo: string): Promise<boolean> {
    try {
        const response = await fetchImpl(`${githubApiBase(host)}/repos/${repo}`, {
            headers: {
                Accept: 'application/vnd.github+json',
                Authorization: `Bearer ${token}`,
                'X-GitHub-Api-Version': '2022-11-28',
            },
            signal: AbortSignal.timeout(TIMEOUT_MS),
            redirect: 'manual',
        });
        if (!response.ok) return false;
        const body = await response.json() as { permissions?: { push?: unknown } };
        return body.permissions?.push === false;
    } catch {
        return false;
    }
}

async function pushStateOf(fetchImpl: AccountsFetch, token: string, host: string, repo: string): Promise<RepoPushState> {
    const state = await receivePackState(fetchImpl, token, host, repo);
    if (state !== 'unknown') return state;
    return (await apiSaysReadOnly(fetchImpl, token, host, repo)) ? 'read-only' : 'unknown';
}

async function mapLimited<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
    const out: R[] = new Array(items.length);
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const i = next++;
            out[i] = await fn(items[i]);
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return out;
}

export async function inspectGitHubToken(options: {
    token: string;
    host: string;
    /** Scopes from the `x-oauth-scopes` header of `/user` (empty for fine-grained tokens). */
    scopes: string[];
    /** `owner/name` of the repos on this server that use `host`. */
    repos: string[];
    fetch: AccountsFetch;
}): Promise<GitHubTokenAccess> {
    const { token, host, fetch: fetchImpl } = options;
    const checked = [...new Set(options.repos)].slice(0, MAX_REPOS);
    const repos = await mapLimited(checked, CONCURRENCY, async repo => ({ repo, push: await pushStateOf(fetchImpl, token, host, repo) }));
    return describeGitHubToken(token, options.scopes, repos);
}
