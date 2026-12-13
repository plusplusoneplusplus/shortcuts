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

/**
 * Plugin folders a chat turn loads when `plugins.enabled` is on: the
 * CoC-managed plugins enabled for this provider, project and chat. Providers
 * that take part load only these (natively installed CLI plugins stay off),
 * so a store read error yields `[]` rather than the provider's own plugins.
 * Returns `undefined` for providers outside plugin support (Codex, ...).
 */
export async function chatPluginDirectories(
    dataDir: string,
    provider: string,
    context: { projectId?: string; chatId?: string },
    onError: (err: unknown) => void = () => {},
): Promise<string[] | undefined> {
    if (provider !== 'claude' && provider !== 'copilot') return undefined;
    try {
        return (await getPluginService(dataDir).enabledFor(provider, context)).map(p => p.dir);
    } catch (err) {
        onError(err);
        return [];
    }
}

export const PLUGIN_UPDATE_JOB_ID = 'plugins:update-check';
export const PLUGIN_UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * Background update check while `plugins.enabled` is on: refreshes the
 * marketplaces of installed plugins and applies updates where auto-update is
 * on (globally or per marketplace). Updates that add hooks, MCP or LSP
 * servers, or `bin/` are only recorded, never applied here.
 */
export function registerPluginUpdateJob(
    scheduler: { register(spec: { id: string; when: { every: number }; run: () => Promise<void>; enabled?: () => boolean; backoff?: { baseMs: number; maxMs: number } }): void },
    dataDir: string,
    isEnabled: () => boolean,
    everyMs: number = PLUGIN_UPDATE_INTERVAL_MS,
): void {
    scheduler.register({
        id: PLUGIN_UPDATE_JOB_ID,
        when: { every: everyMs },
        enabled: isEnabled,
        backoff: { baseMs: 15 * 60 * 1000, maxMs: everyMs },
        run: async () => { await getPluginService(dataDir).checkUpdates(); },
    });
}
