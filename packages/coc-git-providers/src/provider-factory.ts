/**
 * Maps a git remote URL to the correct IPullRequestsService adapter (GitHub or ADO),
 * backed by credentials from ProvidersFileConfig.
 */

import type { IPullRequestsService } from './providers/interfaces';
import { ProviderType } from './providers/types';
import { createGitHubPullRequestsAdapter } from './github/create-github-adapter';
import { createAdoPullRequestsAdapter } from './ado/create-ado-adapter';
import { getOrResolveAdoUserId } from './ado/ado-identity-resolver';
import { resolveAdoAccessTokenValue, ADO_RESOURCE_ID, type AdoCliAccount } from './ado/ado-token-resolver';

/**
 * Provider credentials the factory reads. Structurally the `providers` part of
 * CoC's `<dataDir>/providers.json`; extra keys (other providers) are ignored.
 */
export interface GitProvidersCredentials {
    providers: {
        github?: { token: string };
        ado?: { orgUrl: string };
    };
}


/** Credentials a caller already picked for this remote (connected accounts). */
export interface PullRequestsServiceOptions {
    dataDir?: string;
    /** GitHub token of the chosen account; wins over `providers.github.token`. */
    githubToken?: string;
    /** Azure CLI account to ask tokens for; omitted = the active `az` account. */
    adoAccount?: AdoCliAccount;
}

/** Sentinel returned when an ADO remote is detected but no credentials are available. */
export interface AdoNoCredentialsSentinel {
    error: 'no-ado-credentials';
}

/**
 * Built services, reused per remote and credential. A service holds its SDK
 * client: for Azure DevOps that is a keep-alive connection plus the SDK's
 * resource-area and location lookups, which a fresh client repeats before its
 * first real request. A new token (renewal) builds a new service.
 */
const MAX_REUSED_SERVICES = 64;
const services = new Map<string, IPullRequestsService>();

function reuseService(key: string, build: () => IPullRequestsService): IPullRequestsService {
    let service = services.get(key);
    if (service) {
        // Refresh its place in the least-recently-used order.
        services.delete(key);
    } else {
        service = build();
    }
    services.set(key, service);
    if (services.size > MAX_REUSED_SERVICES) {
        services.delete(services.keys().next().value as string);
    }
    return service;
}

/** Drop reused services. Exported for tests. */
export function resetProviderServicesForTests(): void {
    services.clear();
}

export class ProviderFactory {
    /**
     * Detect the provider type from a git remote URL.
     * Pure/static — safe to call with no credentials.
     * Returns null for unknown hosts.
     */
    static detectProviderType(remoteUrl: string): ProviderType | null {
        if (/github\.com/i.test(remoteUrl)) {
            return ProviderType.GitHub;
        }
        if (/dev\.azure\.com|visualstudio\.com/i.test(remoteUrl)) {
            return ProviderType.ADO;
        }
        return null;
    }

    /**
     * Parse owner and repo from a GitHub remote URL.
     * Handles both HTTPS (https://github.com/owner/repo.git)
     * and SSH (git@github.com:owner/repo.git) forms.
     * Returns null if the URL cannot be parsed.
     */
    static parseGitHubRemote(url: string): { owner: string; repo: string } | null {
        // HTTPS: https://github.com/owner/repo or https://github.com/owner/repo.git
        const httpsMatch = url.match(/github\.com[/:]([^/]+)\/([^/.]+?)(?:\.git)?\s*$/);
        if (httpsMatch) {
            return { owner: httpsMatch[1], repo: httpsMatch[2] };
        }
        // SSH: git@github.com:owner/repo.git
        const sshMatch = url.match(/git@github\.com:([^/]+)\/([^/.]+?)(?:\.git)?\s*$/);
        if (sshMatch) {
            return { owner: sshMatch[1], repo: sshMatch[2] };
        }
        return null;
    }

    /**
     * Parse orgUrl, project, and repo from an Azure DevOps remote URL.
     * Handles both dev.azure.com and visualstudio.com forms.
     * Returns null if the URL cannot be parsed.
     */
    static parseAdoRemote(
        url: string,
    ): { orgUrl: string; project: string; repo: string } | null {
        // `_git/_optimized/repo` and `_git/_full/repo` are ref views of `_git/repo`.
        url = url.replace(/(\/_git)\/_(?:optimized|full)(?=\/[^/?#])/i, '$1');
        // https://dev.azure.com/org/project/_git/repo
        const devAzureMatch = url.match(
            /https:\/\/dev\.azure\.com\/([^/]+)\/([^/]+)\/_git\/([^/]+)/,
        );
        if (devAzureMatch) {
            return {
                orgUrl: `https://dev.azure.com/${devAzureMatch[1]}`,
                project: devAzureMatch[2],
                repo: devAzureMatch[3],
            };
        }
        // https://org.visualstudio.com/DefaultCollection/project/_git/repo
        const vsCollectionMatch = url.match(
            /https:\/\/([^.]+)\.visualstudio\.com\/[^/]+\/([^/]+)\/_git\/([^/]+)/,
        );
        if (vsCollectionMatch) {
            return {
                orgUrl: `https://${vsCollectionMatch[1]}.visualstudio.com`,
                project: vsCollectionMatch[2],
                repo: vsCollectionMatch[3],
            };
        }
        // https://org.visualstudio.com/project/_git/repo
        const vsMatch = url.match(
            /https:\/\/([^.]+)\.visualstudio\.com\/([^/]+)\/_git\/([^/]+)/,
        );
        if (vsMatch) {
            return {
                orgUrl: `https://${vsMatch[1]}.visualstudio.com`,
                project: vsMatch[2],
                repo: vsMatch[3],
            };
        }
        return null;
    }

    /**
     * Instantiate an IPullRequestsService for the given remote URL and config.
     *
     * For ADO remotes, uses the shared native ADO token provider.
     * Missing organization returns a sentinel; native authentication errors propagate.
     *
     * For other providers: returns `null` when credentials are absent or the URL
     * is unrecognized (does not throw).
     */
    static async createPullRequestsService(
        remoteUrl: string,
        config: GitProvidersCredentials,
        options?: PullRequestsServiceOptions,
    ): Promise<IPullRequestsService | AdoNoCredentialsSentinel | null> {
        const providerType = ProviderFactory.detectProviderType(remoteUrl);

        if (providerType === ProviderType.GitHub) {
            const token = options?.githubToken ?? config.providers.github?.token;
            if (!token) {
                return null;
            }
            const parsed = ProviderFactory.parseGitHubRemote(remoteUrl);
            if (!parsed) {
                return null;
            }
            return reuseService(`github|${parsed.owner}/${parsed.repo}|${token}`.toLowerCase(), () =>
                createGitHubPullRequestsAdapter({ token, owner: parsed.owner, repo: parsed.repo }));
        }

        if (providerType === ProviderType.ADO) {
            const adoConfig = config.providers.ado;
            const parsed = ProviderFactory.parseAdoRemote(remoteUrl);
            const orgUrl = adoConfig?.orgUrl ?? parsed?.orgUrl;
            if (!orgUrl) {
                return { error: 'no-ado-credentials' };
            }

            const bearerToken = await resolveAdoAccessTokenValue({ dataDir: options?.dataDir, account: options?.adoAccount });
            const key = `ado|${orgUrl}|${parsed?.project ?? ''}|${parsed?.repo ?? ''}`.toLowerCase() + `|${bearerToken}`;
            return reuseService(key, () => createAdoPullRequestsAdapter({
                orgUrl,
                token: bearerToken,
                project: parsed?.project,
                repo: parsed?.repo,
                // Only listing "my" PRs, review history and auto-complete need it.
                currentUserId: () => getOrResolveAdoUserId(orgUrl, bearerToken),
            }));
        }

        return null;
    }
}
