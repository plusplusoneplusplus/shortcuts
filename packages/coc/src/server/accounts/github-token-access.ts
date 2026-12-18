/**
 * What a GitHub token can do, as far as GitHub tells. Read-only calls only
 * (the receive-pack advertisement git itself makes before a push); nothing is pushed.
 * It never throws and never blocks adding a token: a read-only token is a
 * valid choice, so problems come back as warnings.
 */

import { githubApiBase, type AccountsFetch } from '@plusplusoneplusplus/coc-git-providers';

export type GitHubTokenKind = 'classic' | 'fine-grained' | 'oauth' | 'app' | 'unknown';
export type RepoPushState = 'can-push' | 'read-only' | 'unknown';

export interface GitHubTokenAccess {
    tokenKind: GitHubTokenKind;
    /** Classic and OAuth tokens: the scopes GitHub reports. */
    scopes: string[];
    /** Fine-grained tokens: GitHub checks access per repository, not by scopes. */
    perRepository: boolean;
    warnings: string[];
    repos: Array<{ repo: string; push: RepoPushState }>;
}

const MAX_REPOS = 20;
const TIMEOUT_MS = 10_000;
const CONCURRENCY = 4;
const WANTED_SCOPES = ['repo', 'workflow'] as const;

export function githubTokenKind(token: string): GitHubTokenKind {
    if (token.startsWith('github_pat_')) return 'fine-grained';
    if (token.startsWith('ghp_')) return 'classic';
    if (token.startsWith('gho_')) return 'oauth';
    if (token.startsWith('ghu_') || token.startsWith('ghs_')) return 'app';
    return 'unknown';
}

/** `owner/name` of a GitHub remote on `host`, or undefined. */
export function githubRepoOfRemote(remoteUrl: string, host: string): string | undefined {
    const url = remoteUrl.trim();
    let remoteHost: string;
    let path: string;
    const scp = url.match(/^[^@/]+@([^:/]+):(.+)$/);
    if (scp && !url.includes('://')) {
        remoteHost = scp[1];
        path = scp[2];
    } else {
        try {
            const parsed = new URL(url);
            remoteHost = parsed.hostname;
            path = parsed.pathname;
        } catch {
            return undefined;
        }
    }
    if (remoteHost.toLowerCase() !== host.toLowerCase()) return undefined;
    const [owner, name] = path.split('/').filter(Boolean);
    const repo = name?.replace(/\.git$/, '');
    return owner && repo ? `${owner}/${repo}` : undefined;
}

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
    const tokenKind = githubTokenKind(token);
    const perRepository = tokenKind === 'fine-grained';
    const warnings: string[] = [];

    if (!perRepository && tokenKind !== 'app') {
        const kind = tokenKind === 'classic' ? 'classic token' : 'token';
        for (const scope of WANTED_SCOPES) {
            if (!options.scopes.includes(scope)) warnings.push(`This ${kind} has no \`${scope}\` scope.`);
        }
    }

    const checked = [...new Set(options.repos)].slice(0, MAX_REPOS);
    const repos = await mapLimited(checked, CONCURRENCY, async repo => ({ repo, push: await pushStateOf(fetchImpl, token, host, repo) }));
    for (const { repo, push } of repos) {
        if (push === 'read-only') warnings.push(`This token cannot push to ${repo}.`);
        else if (push === 'unknown') warnings.push(`GitHub did not say whether this token can push to ${repo}.`);
    }

    return { tokenKind, scopes: perRepository ? [] : options.scopes, perRepository, warnings, repos };
}
