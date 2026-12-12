import { getAccountsService } from '../accounts/accounts-service';
import type { RepoTokenResolver } from './github-source';
import { PluginService } from './plugin-service';

export * from './plugin-service';
export { PluginSourceAccessError } from './github-source';
export type { PluginManifestSummary, PluginProvider, MarketplaceEntry } from './plugin-manifest';

/**
 * GitHub token for a repo from connected accounts: the resolver's choice
 * (repo/project/rule/host default). Nothing configured = anonymous, so public
 * repos still work; a chosen account that is not signed in is an error.
 */
export function accountsTokenResolver(dataDir: string): RepoTokenResolver {
    return async remoteUrl => {
        const { githubToken, account } = await getAccountsService(dataDir).credentialsFor({ remoteUrl });
        return { ...(githubToken ? { token: githubToken } : {}), ...(account ? { login: account.login } : {}) };
    };
}

const services = new Map<string, PluginService>();

/** One plugin service per data dir, shared by routes and the CLI. */
export function getPluginService(dataDir: string): PluginService {
    let service = services.get(dataDir);
    if (!service) {
        service = new PluginService(dataDir, { tokenFor: accountsTokenResolver(dataDir) });
        services.set(dataDir, service);
    }
    return service;
}

export function resetPluginServicesForTests(): void {
    services.clear();
}
