/**
 * The plugins and Global skills a remote sandbox runs with. The snapshot's
 * rules, saving and unpacking are native (coc-native's
 * `rust/core/src/sandboxes/plugins.rs`); downloads use this server's accounts.
 */

import { runSandboxOp, runSandboxOpSync } from '@plusplusoneplusplus/coc-native';
import type { SandboxPluginSnapshot } from '@plusplusoneplusplus/coc-shared/coc';
import { accountsTokenResolver, getPluginService, GLOBAL_SKILLS_PLUGIN_ID } from '../plugins';
import { GitHubSource } from '../plugins/github-source';
import type { PluginManifestSummary } from '../plugins/plugin-manifest';
import { extractGitHubTarball } from '../plugins/tar-extract';

export const SANDBOX_PLUGIN_SNAPSHOT_MAX_BYTES = 4 * 1024 * 1024;

/** The snapshot itself, once it is known to be small enough and safe to unpack. */
export function parseSandboxPluginSnapshot(value: unknown): SandboxPluginSnapshot {
    runSandboxOpSync('plugins.validate', { snapshot: value });
    return value as SandboxPluginSnapshot;
}

export function parseSandboxPluginSnapshotJson(json: string): SandboxPluginSnapshot {
    if (Buffer.byteLength(json) > SANDBOX_PLUGIN_SNAPSHOT_MAX_BYTES) {
        throw new Error('Sandbox plugin snapshot exceeds the 4 MB limit');
    }
    return parseSandboxPluginSnapshot(JSON.parse(json));
}

/** Save the first request's snapshot; retries must not replace its policy. */
export function saveSandboxPluginSnapshot(dataDir: string, workspaceId: string, value: unknown): Promise<void> {
    return runSandboxOp('plugins.save', { dataDir, workspaceId, snapshot: value });
}

export interface PreparedSandboxPlugins {
    globalEnabled: boolean;
    globalDisabledSkills: string[];
    globalSkillsDir: string;
    plugins: Array<{ id: string; dir: string; manifest: PluginManifestSummary; hasSkills: boolean }>;
}

type GitHubPluginSource = Extract<SandboxPluginSnapshot['plugins'][number]['source'], { kind: 'github' }>;

const pending = new Map<string, Promise<PreparedSandboxPlugins | undefined>>();

/** Materialize a remote sandbox's snapshot once, without changing the host's plugin store. */
export async function sandboxPlugins(dataDir: string, workspaceId: string | undefined): Promise<PreparedSandboxPlugins | undefined> {
    if (!workspaceId?.startsWith('sandbox-')) return undefined;
    const key = `${dataDir}\0${workspaceId}`;
    const existing = pending.get(key);
    if (existing) return existing;
    const work = runSandboxOp<PreparedSandboxPlugins | undefined>('plugins.prepare', { dataDir, workspaceId }, {
        'plugins.download': async ({ host, owner, repo, sha, path: subdir }: GitHubPluginSource, dir: string) => {
            const github = new GitHubSource(accountsTokenResolver(dataDir));
            await extractGitHubTarball(await github.tarball({ host, owner, repo }, sha), dir, { subdir });
        },
    }).finally(() => pending.delete(key));
    pending.set(key, work);
    return work;
}

/** Apply sandbox and chat overrides without inheriting the host's global plugin choices. */
export async function enabledSandboxPlugins(
    dataDir: string,
    workspaceId: string | undefined,
    chatId: string | undefined,
): Promise<PreparedSandboxPlugins | undefined> {
    const snapshot = await sandboxPlugins(dataDir, workspaceId);
    if (!snapshot) return undefined;
    const enablement = await getPluginService(dataDir).enablement();
    const setting = (id: string) => (chatId ? enablement.chats[chatId]?.[id] : undefined)
        ?? (workspaceId ? enablement.projects[workspaceId]?.[id] : undefined);
    return {
        ...snapshot,
        globalEnabled: snapshot.globalEnabled && setting(GLOBAL_SKILLS_PLUGIN_ID) !== false,
        plugins: snapshot.plugins.filter(plugin => setting(plugin.id) !== false),
    };
}
