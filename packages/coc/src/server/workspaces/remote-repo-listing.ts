/**
 * Repos a connected account can reach, for the project "Add context" pickers.
 * GitHub over REST with the account's token; Azure DevOps over REST with the
 * Azure CLI token for the account (CoC stores no ADO token).
 */

import {
    activeGitHubRateLimit, adoListedNames, adoRepoSummaries, githubApiBase, githubRateLimitFromResponse, githubRepoSummaries, pageOffset, pageWindow, rankRemoteRepos, recordGitHubRateLimit, resolveAdoAccessTokenValue,
    type AccountsFetch, type AccountsFetchResponse, type AdoCliAccount, type RemoteRepoSummary,
} from '@plusplusoneplusplus/coc-native';
import { AccountNotSignedInError, getAccountsService } from '../accounts/accounts-service';

export type { RemoteRepoSummary };

export interface RemoteRepoListingDeps {
    fetch?: AccountsFetch;
    adoToken?: (account: AdoCliAccount | undefined) => Promise<string>;
}

const ADO_API = 'api-version=7.1';
const MAX_GITHUB_REPOS = 100;

const DEFAULT_TIMEOUT_MS = 15_000;
/** Listing every repo of a very large Azure DevOps project can take a while. */
const ADO_REPOS_TIMEOUT_MS = 90_000;

async function getJson(fetchImpl: AccountsFetch, url: string, authorization: string, timeoutMs = DEFAULT_TIMEOUT_MS, github = false): Promise<unknown> {
    if (github) {
        let limited;
        try {
            limited = await activeGitHubRateLimit(url, authorization.replace(/^Bearer /i, ''));
        } catch (error) {
            console.warn('Cannot read shared GitHub request limits:', error instanceof Error ? error.message : String(error));
        }
        if (limited) throw limited;
    }
    let res: AccountsFetchResponse;
    try {
        res = await fetchImpl(url, {
            headers: { Authorization: authorization, Accept: 'application/json', 'User-Agent': 'coc' },
            signal: AbortSignal.timeout(timeoutMs),
        });
    } catch (err) {
        const name = (err as { name?: string })?.name;
        if (name === 'TimeoutError' || name === 'AbortError') {
            throw new RemoteRepoListingError(`${new URL(url).host} did not answer within ${Math.round(timeoutMs / 1000)}s`, 504);
        }
        throw err;
    }
    if (!res.ok) {
        const detail = (await res.text().catch(() => '')).slice(0, 200);
        if (github) {
            const limited = githubRateLimitFromResponse(res.status, res.headers, detail);
            if (limited) {
                try {
                    await recordGitHubRateLimit(url, authorization.replace(/^Bearer /i, ''), limited.retryAt);
                } catch (error) {
                    console.warn('Cannot share GitHub request limit between processes:', error instanceof Error ? error.message : String(error));
                }
                throw limited;
            }
        }
        throw new RemoteRepoListingError(`${res.status} from ${new URL(url).host}${detail ? `: ${detail}` : ''}`, res.status);
    }
    return res.json();
}

export class RemoteRepoListingError extends Error {
    constructor(message: string, readonly status?: number) {
        super(message);
        this.name = 'RemoteRepoListingError';
    }
}

/**
 * GitHub repos the account can reach, most recently pushed first, filtered by
 * `query` (substring of `owner/repo`). An exact `owner/repo` query also finds a
 * repo the account reaches but does not belong to.
 */
export async function listGitHubRepos(
    dataDir: string,
    input: { host?: string; login?: string; query?: string },
    deps: RemoteRepoListingDeps = {},
): Promise<RemoteRepoSummary[]> {
    const host = (input.host || 'github.com').toLowerCase();
    const service = getAccountsService(dataDir);
    // No login named: the host's default account (the picker lists by account, not by repo).
    const login = input.login || (await service.store.read()).defaults[host];
    if (!login) throw new RemoteRepoListingError(`Connect a ${host} account under Settings > Accounts first`, 409);
    const credential = await service.githubCredential(host, { remoteUrl: `https://${host}/` }, login);
    if (!credential) throw new AccountNotSignedInError(host, login, 'its token is missing or has ended');
    const fetchImpl = deps.fetch ?? (fetch as unknown as AccountsFetch);
    const auth = `Bearer ${credential.token}`;
    const base = githubApiBase(host);
    const query = input.query?.trim().toLowerCase() ?? '';
    const list = await getJson(fetchImpl, `${base}/user/repos?per_page=${MAX_GITHUB_REPOS}&sort=pushed`, auth, DEFAULT_TIMEOUT_MS, true);
    const { repos, lookUp } = githubRepoSummaries(list, query);
    if (!lookUp) return repos;
    try {
        return githubRepoSummaries(list, query, await getJson(fetchImpl, `${base}/repos/${query}`, auth, DEFAULT_TIMEOUT_MS, true)).repos;
    } catch (err) {
        if (!(err instanceof RemoteRepoListingError && err.status === 404)) throw err;
        return repos;
    }
}

async function adoAuth(dataDir: string, org: string | undefined, login: string | undefined, deps: RemoteRepoListingDeps): Promise<string> {
    const service = getAccountsService(dataDir);
    let account: AdoCliAccount | undefined;
    if (login) {
        const found = (await service.store.read()).accounts
            .find(a => a.provider === 'ado' && a.login.toLowerCase() === login.toLowerCase());
        if (!found) throw new AccountNotSignedInError('dev.azure.com', login, 'not connected');
        // Without both, `az` would answer for whichever account is active.
        if (!found.tenant || !found.subscription) throw new AccountNotSignedInError('dev.azure.com', login, 'its Azure CLI account is not known');
        account = { upn: found.login, tenant: found.tenant, subscription: found.subscription };
    } else {
        account = (await service.credentialsFor({ remoteUrl: `https://dev.azure.com/${org ?? ''}` })).adoAccount;
    }
    const token = await (deps.adoToken ?? (a => resolveAdoAccessTokenValue({ dataDir, account: a })))(account);
    return `Bearer ${token}`;
}

const ADO_NAME = /^[^/\\?#%*:|"<>]{1,128}$/;

function checkAdoName(label: string, value: string | undefined): string {
    const v = value?.trim();
    if (!v || !ADO_NAME.test(v)) throw new RemoteRepoListingError(`${label} is required`, 400);
    return v;
}

/** Azure DevOps organizations the account belongs to, by name. */
export async function listAdoOrganizations(dataDir: string, input: { login?: string }, deps: RemoteRepoListingDeps = {}): Promise<string[]> {
    const fetchImpl = deps.fetch ?? (fetch as unknown as AccountsFetch);
    const auth = await adoAuth(dataDir, undefined, input.login, deps);
    const me = await getJson(fetchImpl, `https://app.vssps.visualstudio.com/_apis/profile/profiles/me?${ADO_API}`, auth) as { id?: string };
    if (!me?.id) return [];
    const accounts = await getJson(fetchImpl, `https://app.vssps.visualstudio.com/_apis/accounts?memberId=${encodeURIComponent(me.id)}&${ADO_API}`, auth);
    return adoListedNames(accounts, 'accountName');
}

/** Projects in an Azure DevOps organization, by name. */
export async function listAdoProjects(dataDir: string, input: { login?: string; org?: string }, deps: RemoteRepoListingDeps = {}): Promise<string[]> {
    const org = checkAdoName('org', input.org);
    const fetchImpl = deps.fetch ?? (fetch as unknown as AccountsFetch);
    const auth = await adoAuth(dataDir, org, input.login, deps);
    const json = await getJson(fetchImpl, `https://dev.azure.com/${encodeURIComponent(org)}/_apis/projects?$top=500&${ADO_API}`, auth);
    return adoListedNames(json, 'name');
}

interface AdoRepoCacheEntry {
    at: number;
    repos: Promise<RemoteRepoSummary[]>;
}

/** Full repo lists per account+org+project: big projects take seconds to list, and paging/search re-ask often. */
const adoRepoCache = new Map<string, AdoRepoCacheEntry>();
const ADO_REPO_CACHE_TTL_MS = 5 * 60_000;
const ADO_REPO_CACHE_MAX = 50;

/** Test hook. */
export function clearAdoRepoCache(): void {
    adoRepoCache.clear();
}

async function fetchAdoRepos(fetchImpl: AccountsFetch, org: string, project: string, auth: string): Promise<RemoteRepoSummary[]> {
    const json = await getJson(fetchImpl, `https://dev.azure.com/${encodeURIComponent(org)}/${encodeURIComponent(project)}/_apis/git/repositories?${ADO_API}`, auth, ADO_REPOS_TIMEOUT_MS);
    return adoRepoSummaries(json);
}

export interface AdoRepoPage {
    repos: RemoteRepoSummary[];
    /** Every repo matching the query. */
    total: number;
    /** Offset token for the next page; undefined on the last page. */
    nextPageToken?: string;
}

/**
 * One page of the repos in an Azure DevOps project, filtered by `query`
 * (case-insensitive substring, exact and prefix matches first). The REST API
 * has no paging or server-side filter for repos, so the full list is fetched
 * once and cached for a few minutes per account, org and project.
 */
export async function pageAdoRepos(
    dataDir: string,
    input: { login?: string; org?: string; project?: string; query?: string; pageSize?: number; pageToken?: string; refresh?: boolean },
    deps: RemoteRepoListingDeps = {},
): Promise<AdoRepoPage> {
    const org = checkAdoName('org', input.org);
    const project = checkAdoName('project', input.project);
    const offset = pageOffset(input.pageToken ?? '');
    if (offset === undefined) throw new RemoteRepoListingError('page_token is not valid', 400);
    const fetchImpl = deps.fetch ?? (fetch as unknown as AccountsFetch);
    const auth = await adoAuth(dataDir, org, input.login, deps);
    // Key on the token's tail too, so another account never sees this one's list.
    const key = [auth.slice(-24), org.toLowerCase(), project.toLowerCase()].join('\n');
    const now = Date.now();
    let cached = adoRepoCache.get(key);
    if (!cached || input.refresh || now - cached.at > ADO_REPO_CACHE_TTL_MS) {
        const repos = fetchAdoRepos(fetchImpl, org, project, auth);
        cached = { at: now, repos };
        adoRepoCache.set(key, cached);
        // A failed listing is not cached.
        repos.catch(() => { if (adoRepoCache.get(key) === cached) adoRepoCache.delete(key); });
        while (adoRepoCache.size > ADO_REPO_CACHE_MAX) adoRepoCache.delete(adoRepoCache.keys().next().value as string);
    }
    const matches = rankRemoteRepos(await cached.repos, input.query?.trim().toLowerCase() ?? '');
    const size = input.pageSize && input.pageSize > 0 ? input.pageSize : matches.length;
    const window = pageWindow(matches.length, offset, size);
    const repos = matches.slice(window.start, window.end);
    return { repos, total: matches.length, ...(window.nextPageToken ? { nextPageToken: window.nextPageToken } : {}) };
}

/** Repos in an Azure DevOps project, by name; disabled repos are left out. */
export async function listAdoRepos(
    dataDir: string,
    input: { login?: string; org?: string; project?: string; query?: string },
    deps: RemoteRepoListingDeps = {},
): Promise<RemoteRepoSummary[]> {
    return (await pageAdoRepos(dataDir, input, deps)).repos;
}
