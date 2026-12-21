/**
 * Staged "effective skills" folders.
 *
 * CoC's unified skill resolution stages the winning skill of each name as one
 * folder and passes it as the only `skillDirectories` entry. The folder holds
 * a marker file; providers that cannot read `skillDirectories` use it to find
 * the other delivery channel: Claude loads the `claudePlugin` it names, Codex
 * offers the folder itself as an extra skill root.
 */

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

export const EFFECTIVE_SKILLS_MARKER = '.coc-effective-skills.json';

export interface EffectiveSkillsFolder {
    /** The staged folder: one subfolder per winning skill. */
    root: string;
    /** Claude plugin folder holding the project and Global winners, when there are any. */
    claudePlugin?: string;
    /** Skill folders of plugins that lost a name to a higher layer. */
    shadowedPluginSkills: string[];
}

/** The staged folder among `skillDirectories`, if there is one. */
export function findEffectiveSkillsFolder(skillDirectories: readonly string[] | undefined): EffectiveSkillsFolder | undefined {
    for (const root of skillDirectories ?? []) {
        try {
            const marker = JSON.parse(fs.readFileSync(path.join(root, EFFECTIVE_SKILLS_MARKER), 'utf-8')) as { claudePlugin?: unknown; shadowedPluginSkills?: unknown };
            return {
                root,
                shadowedPluginSkills: Array.isArray(marker.shadowedPluginSkills)
                    ? marker.shadowedPluginSkills.filter((dir): dir is string => typeof dir === 'string')
                    : [],
                ...(typeof marker.claudePlugin === 'string' && marker.claudePlugin ? { claudePlugin: marker.claudePlugin } : {}),
            };
        } catch {
            // Not a staged folder.
        }
    }
    return undefined;
}

/**
 * Claude loads a plugin whole, so a plugin skill that lost its name to a
 * project skill, or that is disabled, would still be listed. Give Claude a
 * copy of such a plugin without those skills. Copies work the same on every
 * platform. When the copy fails this throws: handing Claude the original
 * plugin would show the skills that must stay hidden.
 */
export function withoutShadowedPluginSkills(
    pluginDirectories: readonly string[],
    folder: EffectiveSkillsFolder,
): string[] {
    if (folder.shadowedPluginSkills.length === 0 || !folder.claudePlugin) return [...pluginDirectories];
    const shadowed = new Set(folder.shadowedPluginSkills.map(dir => path.resolve(dir)));
    const mirrorRoot = `${folder.claudePlugin}-mirrors`;
    return pluginDirectories.map(pluginDir => {
        const skillsDir = path.join(pluginDir, 'skills');
        let skills: string[];
        try {
            skills = fs.readdirSync(skillsDir);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return pluginDir; // No skills folder, nothing to hide.
            throw new Error(
                `Cannot read the skills of plugin "${pluginDir}"; refusing to load it unfiltered: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
        if (!skills.some(name => shadowed.has(path.resolve(skillsDir, name)))) return pluginDir;
        // Keyed by the plugin, its content signature and the hidden skills; never
        // rewritten, since another live turn may be reading the same mirror.
        const key = createHash('sha256')
            .update(path.resolve(pluginDir))
            .update('\0')
            .update(pluginContentSignature(pluginDir))
            .update('\0')
            .update([...shadowed].filter(dir => skills.some(name => path.resolve(skillsDir, name) === dir)).sort().join('\0'))
            .digest('hex')
            .slice(0, 16);
        const mirror = path.join(mirrorRoot, `${key}-${path.basename(pluginDir)}`);
        if (fs.existsSync(mirror)) return mirror;
        const temp = `${mirror}.tmp-${process.pid}-${Date.now()}`;
        try {
            fs.mkdirSync(mirrorRoot, { recursive: true });
            fs.cpSync(pluginDir, temp, {
                recursive: true,
                dereference: true,
                filter: source => !shadowed.has(path.resolve(source)),
            });
            try {
                fs.renameSync(temp, mirror);
            } catch (renameError) {
                // Another turn won the race; its mirror is identical.
                if (!fs.existsSync(mirror)) throw renameError;
                fs.rmSync(temp, { recursive: true, force: true });
            }
        } catch (error) {
            fs.rmSync(temp, { recursive: true, force: true });
            throw new Error(
                `Cannot build the skill-filtered copy of plugin "${pluginDir}"; refusing to load it unfiltered: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
        return mirror;
    });
}

/** Cheap change signal: plugin.json text, file count and the newest mtime under the plugin. */
function pluginContentSignature(pluginDir: string): string {
    let manifest = '';
    try {
        manifest = fs.readFileSync(path.join(pluginDir, '.claude-plugin', 'plugin.json'), 'utf-8');
    } catch {
        // No manifest to read.
    }
    let newest = 0;
    let count = 0;
    const pending = [pluginDir];
    while (pending.length > 0) {
        const dir = pending.pop() as string;
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries) {
            if (entry.name === '.git' || entry.name === 'node_modules') continue;
            const full = path.join(dir, entry.name);
            try {
                const stat = fs.statSync(full);
                count += 1;
                newest = Math.max(newest, stat.mtimeMs);
                if (stat.isDirectory()) pending.push(full);
            } catch {
                // Entry vanished; the copy step reports real problems.
            }
        }
    }
    return `${manifest}\0${count}\0${newest}`;
}
