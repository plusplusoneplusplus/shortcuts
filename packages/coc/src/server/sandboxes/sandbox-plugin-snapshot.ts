import * as fs from 'fs/promises';
import * as path from 'path';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { SandboxPluginFile, SandboxPluginSnapshot } from '@plusplusoneplusplus/coc-shared/coc';
import { resolveSkillConfig, type SkillFolderOptions } from '../executors/skill-config-resolver';
import { getPluginService, GLOBAL_SKILLS_PLUGIN_ID, PluginService } from '../plugins';
import { inspectGlobalSkill } from '../skills/skill-handler';
import { parseSandboxPluginSnapshot, SANDBOX_PLUGIN_SNAPSHOT_MAX_BYTES } from './sandbox-plugins';

/** Snapshot enabled plugins and Global skills in their source order. */
export async function pluginSnapshotForSandbox(
    store: ProcessStore,
    dataDir: string,
    projectId: string,
    folders: SkillFolderOptions,
): Promise<SandboxPluginSnapshot> {
    const state = await getPluginService(dataDir).read();
    const context = { projectId };
    const globalEnabled = PluginService.isEnabled(state, GLOBAL_SKILLS_PLUGIN_ID, context);
    let bytes = 0;
    function forwardingError(root: string, error: unknown, skillName?: string): Error {
        const link = skillName ? ` See skill: #skills/installed/${encodeURIComponent(skillName)}` : '';
        return new Error(`Cannot forward skill or plugin files from "${root}": ${error instanceof Error ? error.message : String(error)}. Make the files available locally or disable the skill or plugin; no remote sandbox was started.${link}`);
    }
    async function filesIn(root: string, skillName?: string): Promise<SandboxPluginFile[]> {
        const files: SandboxPluginFile[] = [];
        async function walk(dir: string, prefix: string): Promise<void> {
            const entries = await fs.readdir(dir, { withFileTypes: true });
            entries.sort((a, b) => a.name.localeCompare(b.name));
            for (const entry of entries) {
                if (entry.name === '.git') continue;
                const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
                const filePath = path.join(dir, entry.name);
                if (entry.isDirectory()) {
                    await walk(filePath, rel);
                } else if (entry.isFile()) {
                    const stat = await fs.stat(filePath);
                    if (bytes + stat.size > SANDBOX_PLUGIN_SNAPSHOT_MAX_BYTES) {
                        throw new Error('Sandbox plugin snapshot exceeds the 4 MB limit');
                    }
                    const content = await fs.readFile(filePath);
                    bytes += content.length;
                    if (bytes > SANDBOX_PLUGIN_SNAPSHOT_MAX_BYTES) throw new Error('Sandbox plugin snapshot exceeds the 4 MB limit');
                    files.push({
                        path: rel,
                        content: content.toString('base64'),
                        ...(stat.mode & 0o111 ? { executable: true } : {}),
                    });
                } else {
                    throw new Error(`Sandbox plugin snapshot cannot include a symbolic link or special file: ${rel}`);
                }
            }
        }
        try {
            if (skillName) {
                const skill = await inspectGlobalSkill(path.dirname(root), path.basename(root));
                if (!skill) throw new Error('SKILL.md is missing');
                if (skill.readError) throw new Error(skill.readError);
            }
            await walk(root, '');
        } catch (error) {
            throw forwardingError(root, error, skillName);
        }
        return files;
    }

    const globalSkills: SandboxPluginSnapshot['globalSkills'] = [];
    const seen = new Set<string>();
    async function isSkillFile(file: string): Promise<boolean> {
        try {
            return (await fs.stat(file)).isFile();
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
            const root = path.dirname(file);
            throw forwardingError(root, error, path.basename(root));
        }
    }
    const globalConfig = await resolveSkillConfig(store, dataDir, undefined, undefined, { ...folders, strict: true });
    const disabled = new Set(globalConfig.disabledSkills ?? []);
    if (globalEnabled) {
        for (const root of globalConfig.skillDirectories ?? []) {
            const isSkill = await isSkillFile(path.join(root, 'SKILL.md'));
            if (isSkill) {
                const name = path.basename(root);
                if (!seen.has(name) && !disabled.has(name)) {
                    globalSkills.push({ name, files: await filesIn(root, name) });
                    seen.add(name);
                }
                continue;
            }
            const entries = await fs.readdir(root, { withFileTypes: true });
            for (const entry of entries) {
                if (!entry.isDirectory() || seen.has(entry.name) || disabled.has(entry.name)) continue;
                const skillRoot = path.join(root, entry.name);
                const present = await isSkillFile(path.join(skillRoot, 'SKILL.md'));
                if (!present) continue;
                globalSkills.push({ name: entry.name, files: await filesIn(skillRoot, entry.name) });
                seen.add(entry.name);
            }
        }
    }
    const globalDisabledSkills = globalConfig.disabledSkills ?? [];

    const plugins: SandboxPluginSnapshot['plugins'] = [];
    for (const plugin of state.plugins) {
        if (!PluginService.isEnabled(state, plugin.id, context)) continue;
        if (plugin.source.kind === 'local') {
            plugins.push({ id: plugin.id, source: { kind: 'files', files: await filesIn(plugin.dir) } });
        } else if (plugin.source.kind === 'github') {
            const { host, owner, repo, sha, path: subdir } = plugin.source;
            plugins.push({ id: plugin.id, source: { kind: 'github', host, owner, repo, sha, ...(subdir ? { path: subdir } : {}) } });
        } else {
            const marketplace = state.marketplaces.find(item => item.name === plugin.marketplace);
            if (!marketplace || marketplace.source.kind !== 'github') {
                throw new Error(`Cannot forward ${plugin.id}: its marketplace is unavailable`);
            }
            const { host, owner, repo } = marketplace.source;
            plugins.push({ id: plugin.id, source: {
                kind: 'github', host, owner, repo, sha: plugin.source.sha, ...(plugin.source.path ? { path: plugin.source.path } : {}),
            } });
        }
    }
    return parseSandboxPluginSnapshot({ globalEnabled, globalDisabledSkills, globalSkills, plugins });
}
