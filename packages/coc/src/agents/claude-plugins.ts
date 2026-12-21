/**
 * Host-managed plugins for Claude Code sessions.
 *
 * When CoC passes `pluginDirectories`, a Claude turn loads exactly those
 * folders (`plugins: [{ type: 'local', path }]`) and turns off every plugin
 * Claude Code would otherwise load on its own: marketplace installs and
 * `enabledPlugins` entries from user, project and local settings, plus
 * claude.ai-synced plugins. Flag-level settings outrank user/project/local,
 * so `enabledPlugins: { id: false }` there wins; managed policy still wins
 * over everything, by design.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface ClaudePluginQueryOptions {
    plugins: Array<{ type: 'local'; path: string }>;
    settings: { enabledPlugins?: Record<string, false>; syncClaudeAiPlugins: false };
}

function readJson(file: string): unknown {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf-8'));
    } catch {
        return undefined;
    }
}

function objectKeys(value: unknown): string[] {
    return value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value) : [];
}

/** Claude Code's config folder: `CLAUDE_CONFIG_DIR`, else `~/.claude`. */
export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env): string {
    return env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

/**
 * `plugin@marketplace` ids Claude Code could load natively for a session in
 * `cwd`: installed marketplace plugins and every `enabledPlugins` key in the
 * user, project and local settings files.
 */
export function claudeNativePluginIds(cwd: string | undefined, configDir: string = claudeConfigDir()): string[] {
    const ids = new Set<string>();
    const installed = readJson(path.join(configDir, 'plugins', 'installed_plugins.json')) as { plugins?: unknown } | undefined;
    for (const id of objectKeys(installed?.plugins)) ids.add(id);
    const settingsFiles = [path.join(configDir, 'settings.json')];
    if (cwd) settingsFiles.push(path.join(cwd, '.claude', 'settings.json'), path.join(cwd, '.claude', 'settings.local.json'));
    for (const file of settingsFiles) {
        const settings = readJson(file) as { enabledPlugins?: unknown } | undefined;
        for (const id of objectKeys(settings?.enabledPlugins)) ids.add(id);
    }
    return [...ids].sort();
}

/** Query options that load only `pluginDirectories` and turn native plugins off. */
export function buildClaudePluginQueryOptions(
    pluginDirectories: string[],
    cwd: string | undefined,
    configDir?: string,
): ClaudePluginQueryOptions {
    const nativeIds = claudeNativePluginIds(cwd, configDir);
    return {
        plugins: pluginDirectories.map(dir => ({ type: 'local' as const, path: dir })),
        settings: {
            ...(nativeIds.length ? { enabledPlugins: Object.fromEntries(nativeIds.map(id => [id, false as const])) } : {}),
            syncClaudeAiPlugins: false,
        },
    };
}
