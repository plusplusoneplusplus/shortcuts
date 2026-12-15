/**
 * What a GitHub token can do, as far as GitHub tells. Read-only calls only
 * (`GET /repos/{owner}/{repo}` shows `permissions.push`); nothing is pushed.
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

async function pushStateOf(fetchImpl: AccountsFetch, token: string, host: string, repo: string): Promise<RepoPushState> {
    try {
        const response = await fetchImpl(`${githubApiBase(host)}/repos/${repo}`, {
            headers: {
                Accept: 'application/vnd.github+json',
                Authorization: `Bearer ${token}`,
                'X-GitHub-Api-Version': '2022-11-28',
            },
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!response.ok) return 'unknown';
        const body = await response.json() as { permissions?: { push?: unknown } };
        if (typeof body.permissions?.push !== 'boolean') return 'unknown';
        return body.permissions.push ? 'can-push' : 'read-only';
    } catch {
        return 'unknown';
    }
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
    const repos = await Promise.all(checked.map(async repo => ({ repo, push: await pushStateOf(fetchImpl, token, host, repo) })));
    for (const { repo, push } of repos) {
        if (push === 'read-only') warnings.push(`This token cannot push to ${repo}.`);
        else if (push === 'unknown') warnings.push(`GitHub did not say whether this token can push to ${repo}.`);
    }

    return { tokenKind, scopes: perRepository ? [] : options.scopes, perRepository, warnings, repos };
}
