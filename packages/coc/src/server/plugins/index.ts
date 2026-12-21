import * as fs from 'fs';
import * as path from 'path';
import { getAccountsService } from '../accounts/accounts-service';
import type { RepoTokenResolver } from './github-source';
import { GLOBAL_SKILLS_PLUGIN_ID, PluginService } from './plugin-service';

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

/** Whether the built-in Global skill plugin is enabled for a chat. */
export async function isGlobalSkillsPluginEnabled(
    dataDir: string,
    context: { projectId?: string; chatId?: string },
): Promise<boolean> {
    const state = await getPluginService(dataDir).read();
    return PluginService.isEnabled(state, GLOBAL_SKILLS_PLUGIN_ID, context);
}

/**
 * Skill folders for enabled plugins, independent of provider support.
 * Plugin skill directories are passed to the provider as skill sources while
 * the rest of each plugin continues to load through its native plugin folder.
 */
export async function chatPluginSkillDirectories(
    dataDir: string,
    context: { projectId?: string; chatId?: string },
): Promise<string[]> {
    return pluginSkillDirectories(getPluginService(dataDir), context);
}

export async function pluginSkillDirectories(
    service: PluginService,
    context: { projectId?: string; chatId?: string },
): Promise<string[]> {
    const state = await service.read();
    return skillDirectoriesForPlugins(state.plugins.filter(plugin => PluginService.isEnabled(state, plugin.id, context))
        .map(plugin => ({ dir: plugin.dir, hasSkills: plugin.manifest.components.skills.length > 0 })));
}

export async function skillDirectoriesForPlugins(plugins: ReadonlyArray<{ dir: string; hasSkills: boolean }>): Promise<string[]> {
    const dirs: string[] = [];
    for (const plugin of plugins) {
        if (!plugin.hasSkills) continue;
        const skillsDir = path.join(plugin.dir, 'skills');
        if (await fs.promises.access(skillsDir).then(() => true).catch(() => false)) {
            dirs.push(skillsDir);
            continue;
        }
        if (await fs.promises.access(path.join(plugin.dir, 'SKILL.md')).then(() => true).catch(() => false)) {
            dirs.push(plugin.dir);
        }
    }
    return dirs;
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
