/**
 * Repos a connected account can reach, for the project "Add context" pickers.
 * GitHub over REST with the account's token; Azure DevOps over REST with the
 * Azure CLI token for the account (CoC stores no ADO token).
 */

import { githubApiBase, resolveAdoAccessTokenValue, type AccountsFetch, type AdoCliAccount } from '@plusplusoneplusplus/coc-git-providers';
import { AccountNotSignedInError, getAccountsService } from '../accounts/accounts-service';

export interface RemoteRepoSummary {
    /** `owner/repo` or the Azure DevOps repo name. */
    name: string;
    /** Clone URL (https). */
    url: string;
    webUrl?: string;
    defaultBranch?: string;
    private?: boolean;
    updatedAt?: string;
}

export interface RemoteRepoListingDeps {
    fetch?: AccountsFetch;
    adoToken?: (account: AdoCliAccount | undefined) => Promise<string>;
}

const ADO_API = 'api-version=7.1';
const MAX_GITHUB_REPOS = 100;

async function getJson(fetchImpl: AccountsFetch, url: string, authorization: string): Promise<unknown> {
    const res = await fetchImpl(url, {
        headers: { Authorization: authorization, Accept: 'application/json', 'User-Agent': 'coc' },
        signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
        const detail = (await res.text().catch(() => '')).slice(0, 200);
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

interface GitHubRepoJson {
    full_name?: string;
    clone_url?: string;
    html_url?: string;
    default_branch?: string;
    private?: boolean;
    pushed_at?: string;
}

function githubSummary(repo: GitHubRepoJson): RemoteRepoSummary | undefined {
    if (!repo.full_name || !repo.clone_url) return undefined;
    return {
        name: repo.full_name,
        url: repo.clone_url,
        ...(repo.html_url ? { webUrl: repo.html_url } : {}),
        ...(repo.default_branch ? { defaultBranch: repo.default_branch } : {}),
        ...(typeof repo.private === 'boolean' ? { private: repo.private } : {}),
        ...(repo.pushed_at ? { updatedAt: repo.pushed_at } : {}),
    };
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
    if (!credential) throw new AccountNotSignedInError(host, login, 'its token is missing');
    const fetchImpl = deps.fetch ?? (fetch as unknown as AccountsFetch);
    const auth = `Bearer ${credential.token}`;
    const base = githubApiBase(host);
    const query = input.query?.trim().toLowerCase() ?? '';
    const list = await getJson(fetchImpl, `${base}/user/repos?per_page=${MAX_GITHUB_REPOS}&sort=pushed`, auth) as GitHubRepoJson[];
    const repos = (Array.isArray(list) ? list : []).map(githubSummary).filter((r): r is RemoteRepoSummary => !!r);
    const matches = query ? repos.filter(r => r.name.toLowerCase().includes(query)) : repos;
    if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(query) && !matches.some(r => r.name.toLowerCase() === query)) {
        try {
            const exact = githubSummary(await getJson(fetchImpl, `${base}/repos/${query}`, auth) as GitHubRepoJson);
            if (exact) matches.unshift(exact);
        } catch (err) {
            if (!(err instanceof RemoteRepoListingError && err.status === 404)) throw err;
        }
    }
    return matches;
}

async function adoAuth(dataDir: string, org: string | undefined, login: string | undefined, deps: RemoteRepoListingDeps): Promise<string> {
    const service = getAccountsService(dataDir);
    let account: AdoCliAccount | undefined;
    if (login) {
        const found = (await service.store.read()).accounts
            .find(a => a.provider === 'ado' && a.login.toLowerCase() === login.toLowerCase());
        if (!found) throw new AccountNotSignedInError('dev.azure.com', login, 'not connected');
        account = found.tenant && found.subscription ? { upn: found.login, tenant: found.tenant, subscription: found.subscription } : undefined;
    } else {
        account = (await service.credentialsFor({ remoteUrl: `https://dev.azure.com/${org ?? ''}` })).adoAccount;
    }
    const token = await (deps.adoToken ?? (a => resolveAdoAccessTokenValue({ dataDir, account: a })))(account);
    return `Bearer ${token}`;
}

function values(json: unknown): Array<Record<string, unknown>> {
    const list = (json as { value?: unknown })?.value;
    return Array.isArray(list) ? list as Array<Record<string, unknown>> : [];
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
    return values(accounts).map(a => a.accountName).filter((n): n is string => typeof n === 'string').sort((a, b) => a.localeCompare(b));
}

/** Projects in an Azure DevOps organization, by name. */
export async function listAdoProjects(dataDir: string, input: { login?: string; org?: string }, deps: RemoteRepoListingDeps = {}): Promise<string[]> {
    const org = checkAdoName('org', input.org);
    const fetchImpl = deps.fetch ?? (fetch as unknown as AccountsFetch);
    const auth = await adoAuth(dataDir, org, input.login, deps);
    const json = await getJson(fetchImpl, `https://dev.azure.com/${encodeURIComponent(org)}/_apis/projects?$top=500&${ADO_API}`, auth);
    return values(json).map(p => p.name).filter((n): n is string => typeof n === 'string').sort((a, b) => a.localeCompare(b));
}

/** Repos in an Azure DevOps project, by name; disabled repos are left out. */
export async function listAdoRepos(
    dataDir: string,
    input: { login?: string; org?: string; project?: string; query?: string },
    deps: RemoteRepoListingDeps = {},
): Promise<RemoteRepoSummary[]> {
    const org = checkAdoName('org', input.org);
    const project = checkAdoName('project', input.project);
    const fetchImpl = deps.fetch ?? (fetch as unknown as AccountsFetch);
    const auth = await adoAuth(dataDir, org, input.login, deps);
    const json = await getJson(fetchImpl, `https://dev.azure.com/${encodeURIComponent(org)}/${encodeURIComponent(project)}/_apis/git/repositories?${ADO_API}`, auth);
    const query = input.query?.trim().toLowerCase() ?? '';
    return values(json)
        .filter(r => r.isDisabled !== true && typeof r.name === 'string' && typeof r.remoteUrl === 'string')
        .map(r => ({
            name: r.name as string,
            // Clone URLs carry the org as a user name (https://org@dev.azure.com/...); drop it.
            url: (r.remoteUrl as string).replace(/^https:\/\/[^@/]+@/, 'https://'),
            ...(typeof r.webUrl === 'string' ? { webUrl: r.webUrl } : {}),
            ...(typeof r.defaultBranch === 'string' ? { defaultBranch: (r.defaultBranch as string).replace(/^refs\/heads\//, '') } : {}),
        }))
        .filter(r => !query || r.name.toLowerCase().includes(query))
        .sort((a, b) => a.name.localeCompare(b.name));
}
