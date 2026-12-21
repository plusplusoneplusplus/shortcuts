/**
 * Staged "effective skills" folders.
 *
 * CoC's unified skill resolution stages the winning skill of each name as one
 * folder and passes it as the only `skillDirectories` entry. The folder holds
 * a marker file; providers that cannot read `skillDirectories` use it to find
 * the other delivery channel: Claude loads the `claudePlugin` it names, Codex
 * offers the folder itself as an extra skill root.
 */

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
 * project skill would still be listed. Give Claude a mirror of such a plugin
 * (links to everything in it) without the losing skills.
 */
export function withoutShadowedPluginSkills(
    pluginDirectories: readonly string[],
    folder: EffectiveSkillsFolder,
): string[] {
    if (folder.shadowedPluginSkills.length === 0 || !folder.claudePlugin) return [...pluginDirectories];
    const shadowed = new Set(folder.shadowedPluginSkills.map(dir => path.resolve(dir)));
    const mirrorRoot = `${folder.claudePlugin}-mirrors`;
    return pluginDirectories.map((pluginDir, index) => {
        const skillsDir = path.join(pluginDir, 'skills');
        try {
            const skills = fs.readdirSync(skillsDir);
            if (!skills.some(name => shadowed.has(path.resolve(skillsDir, name)))) return pluginDir;
            const mirror = path.join(mirrorRoot, `${index}-${path.basename(pluginDir)}`);
            fs.rmSync(mirror, { recursive: true, force: true });
            fs.mkdirSync(path.join(mirror, 'skills'), { recursive: true });
            for (const entry of fs.readdirSync(pluginDir)) {
                if (entry !== 'skills') fs.symlinkSync(path.join(pluginDir, entry), path.join(mirror, entry), 'dir');
            }
            for (const name of skills) {
                if (!shadowed.has(path.resolve(skillsDir, name))) {
                    fs.symlinkSync(path.join(skillsDir, name), path.join(mirror, 'skills', name), 'dir');
                }
            }
            return mirror;
        } catch {
            return pluginDir;
        }
    });
}
