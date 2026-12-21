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
    return pluginDirectories.map((pluginDir, index) => {
        const skillsDir = path.join(pluginDir, 'skills');
        let skills: string[];
        try {
            skills = fs.readdirSync(skillsDir);
        } catch {
            return pluginDir; // No skills folder, nothing to hide.
        }
        if (!skills.some(name => shadowed.has(path.resolve(skillsDir, name)))) return pluginDir;
        const mirror = path.join(mirrorRoot, `${index}-${path.basename(pluginDir)}`);
        try {
            fs.rmSync(mirror, { recursive: true, force: true });
            fs.cpSync(pluginDir, mirror, {
                recursive: true,
                dereference: true,
                filter: source => !shadowed.has(path.resolve(source)),
            });
        } catch (error) {
            throw new Error(
                `Cannot build the skill-filtered copy of plugin "${pluginDir}"; refusing to load it unfiltered: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
        return mirror;
    });
}
