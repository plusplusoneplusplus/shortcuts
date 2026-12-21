import * as fs from 'fs/promises';
import type { Dirent } from 'fs';
import * as path from 'path';
import { getBundledSkillsPath, type ProcessStore } from '@plusplusoneplusplus/forge';
import { skillFileReadError } from '@plusplusoneplusplus/coc-native';
import type { SandboxPluginFile, SandboxPluginSnapshot } from '@plusplusoneplusplus/coc-shared/coc';
import { resolveSkillConfig, withAutoDetectedSourceTimeout, type SkillFolderOptions } from '../executors/skill-config-resolver';
import { getServerLogger } from '../logging/server-logger';
import { getPluginService, GLOBAL_SKILLS_PLUGIN_ID, PluginService } from '../plugins';
import { inspectGlobalSkill } from '../skills/skill-handler';
import { parseSandboxPluginSnapshot, SANDBOX_PLUGIN_SNAPSHOT_MAX_BYTES } from './sandbox-plugins';

class UnavailableSkillFiles extends Error {}

function isUnavailable(error: unknown): boolean {
    return error instanceof UnavailableSkillFiles
        || (error instanceof Error && 'code' in error && typeof error.code === 'string'
            && ['ENOENT', 'ENOTDIR', 'ETIMEDOUT', 'EIO', 'EACCES', 'EPERM', 'ESTALE'].includes(error.code));
}

/** Snapshot enabled plugins and Global skills in their source order. */
export async function pluginSnapshotForSandbox(
    store: ProcessStore,
    dataDir: string,
    projectId: string,
    folders: SkillFolderOptions,
    skipped: string[] = [],
): Promise<SandboxPluginSnapshot> {
    const state = await getPluginService(dataDir).read();
    const context = { projectId };
    const globalEnabled = PluginService.isEnabled(state, GLOBAL_SKILLS_PLUGIN_ID, context);
    let bytes = 0;
    function forwardingError(root: string, error: unknown, skillName?: string): Error {
        const link = skillName ? ` See skill: #skills/installed/${encodeURIComponent(skillName)}` : '';
        return new Error(`Cannot forward skill or plugin files from "${root}": ${error instanceof Error ? error.message : String(error)}. Make the files available locally or disable the skill or plugin; no remote sandbox was started.${link}`);
    }
    function skip(root: string, error: unknown): void {
        const reason = error instanceof Error ? error.message : String(error);
        const warning = `${root} (${reason})`;
        skipped.push(warning);
        getServerLogger().warn({ folder: root, error: reason }, 'Skipping unavailable auto-detected skill source');
    }
    async function ensureReadable(file: string, autoDetected: boolean): Promise<void> {
        const check = skillFileReadError(file);
        const readError = await (autoDetected ? withAutoDetectedSourceTimeout(check) : check);
        if (readError) throw new UnavailableSkillFiles(`${file}: ${readError}`);
    }
    async function filesIn(root: string, skillName?: string, autoDetected = false): Promise<SandboxPluginFile[]> {
        const files: SandboxPluginFile[] = [];
        const read = <T>(operation: Promise<T>) => autoDetected ? withAutoDetectedSourceTimeout(operation) : operation;
        async function walk(dir: string, prefix: string): Promise<void> {
            await ensureReadable(dir, autoDetected);
            const entries = await read(fs.readdir(dir, { withFileTypes: true }));
            entries.sort((a, b) => a.name.localeCompare(b.name));
            for (const entry of entries) {
                if (entry.name === '.git') continue;
                const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
                const filePath = path.join(dir, entry.name);
                if (entry.isDirectory()) {
                    await walk(filePath, rel);
                } else if (entry.isFile()) {
                    const stat = await read(fs.stat(filePath));
                    if (bytes + stat.size > SANDBOX_PLUGIN_SNAPSHOT_MAX_BYTES) {
                        throw new Error('Sandbox plugin snapshot exceeds the 4 MB limit');
                    }
                    await ensureReadable(filePath, autoDetected);
                    const content = await read(fs.readFile(filePath));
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
        if (skillName) {
            const skill = await inspectGlobalSkill(path.dirname(root), path.basename(root));
            if (!skill) throw new UnavailableSkillFiles('SKILL.md is missing');
            if (skill.readError) throw new UnavailableSkillFiles(skill.readError);
        }
        await walk(root, '');
        return files;
    }

    const globalSkills: SandboxPluginSnapshot['globalSkills'] = [];
    const seen = new Set<string>();
    async function isSkillFile(file: string, autoDetected: boolean): Promise<boolean> {
        try {
            const stat = fs.stat(file);
            return (await (autoDetected ? withAutoDetectedSourceTimeout(stat) : stat)).isFile();
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
            throw error;
        }
    }
    const autoSources = new Set<string>();
    const globalConfig = await resolveSkillConfig(store, dataDir, undefined, undefined, {
        ...folders, strict: true, requireExplicitSkillFolders: true,
        onAutoDetectedSource: folder => autoSources.add(folder),
        onUnavailableAutoDetectedSource: (folder, error) => { if (globalEnabled) skip(folder, error); },
    });
    autoSources.delete(getBundledSkillsPath());
    const disabled = new Set(globalConfig.disabledSkills ?? []);
    if (globalEnabled) {
        for (const root of globalConfig.skillDirectories ?? []) {
            const autoDetected = autoSources.has(root);
            const snapshotSkill = async (skillRoot: string, name: string) => {
                const startBytes = bytes;
                try {
                    globalSkills.push({ name, files: await filesIn(skillRoot, name, autoDetected) });
                } catch (error) {
                    if (!autoDetected || !isUnavailable(error)) throw forwardingError(skillRoot, error, name);
                    bytes = startBytes;
                    skip(skillRoot, error);
                }
                seen.add(name);
            };
            let isSkill: boolean;
            try {
                await ensureReadable(root, autoDetected);
                isSkill = await isSkillFile(path.join(root, 'SKILL.md'), autoDetected);
            } catch (error) {
                if (!autoDetected || !isUnavailable(error)) throw forwardingError(root, error, path.basename(root));
                skip(root, error);
                continue;
            }
            if (isSkill) {
                const name = path.basename(root);
                if (!seen.has(name) && !disabled.has(name)) {
                    await snapshotSkill(root, name);
                }
                continue;
            }
            let entries: Dirent[];
            try {
                const listing = fs.readdir(root, { withFileTypes: true });
                entries = await (autoDetected ? withAutoDetectedSourceTimeout(listing) : listing);
            } catch (error) {
                if (!autoDetected || !isUnavailable(error)) throw forwardingError(root, error);
                skip(root, error);
                continue;
            }
            for (const entry of entries) {
                if (!entry.isDirectory() || seen.has(entry.name) || disabled.has(entry.name)) continue;
                const skillRoot = path.join(root, entry.name);
                let present: boolean;
                try {
                    await ensureReadable(skillRoot, autoDetected);
                    present = await isSkillFile(path.join(skillRoot, 'SKILL.md'), autoDetected);
                } catch (error) {
                    if (!autoDetected || !isUnavailable(error)) throw forwardingError(skillRoot, error, entry.name);
                    skip(skillRoot, error);
                    seen.add(entry.name);
                    continue;
                }
                if (!present) continue;
                await snapshotSkill(skillRoot, entry.name);
            }
        }
    }
    const globalDisabledSkills = globalConfig.disabledSkills ?? [];

    const plugins: SandboxPluginSnapshot['plugins'] = [];
    for (const plugin of state.plugins) {
        if (!PluginService.isEnabled(state, plugin.id, context)) continue;
        if (plugin.source.kind === 'local') {
            try {
                plugins.push({ id: plugin.id, source: { kind: 'files', files: await filesIn(plugin.dir) } });
            } catch (error) {
                throw forwardingError(plugin.dir, error);
            }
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
