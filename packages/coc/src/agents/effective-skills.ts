/**
 * Staged "effective skills" folders.
 *
 * CoC's unified skill resolution stages the winning skill of each name as one
 * folder and passes it as the only `skillDirectories` entry. The folder holds
 * a marker file; providers that cannot read `skillDirectories` use it to find
 * the other delivery channel: Claude loads the `claudePlugin` it names, Codex
 * offers the folder itself as an extra skill root.
 *
 * The marker read and the plugin mirrors live in coc-native
 * (`core::skills::effective`).
 */

import {
    EFFECTIVE_SKILLS_MARKER as NATIVE_EFFECTIVE_SKILLS_MARKER,
    findEffectiveSkillsFolder as findNativeEffectiveSkillsFolder,
    withoutShadowedPluginSkills as withoutNativeShadowedPluginSkills,
    type EffectiveSkillsFolder as NativeEffectiveSkillsFolder,
} from '@plusplusoneplusplus/coc-native';

export const EFFECTIVE_SKILLS_MARKER = NATIVE_EFFECTIVE_SKILLS_MARKER;

export type EffectiveSkillsFolder = NativeEffectiveSkillsFolder;

/** The staged folder among `skillDirectories`, if there is one. */
export function findEffectiveSkillsFolder(skillDirectories: readonly string[] | undefined): EffectiveSkillsFolder | undefined {
    return findNativeEffectiveSkillsFolder(skillDirectories);
}

/**
 * Claude loads a plugin whole, so a plugin skill that lost its name to a
 * higher layer would still be listed: each such plugin is swapped for a copy
 * without those skills. Throws when the copy fails, since the original would
 * show the skills that must stay hidden.
 */
export function withoutShadowedPluginSkills(pluginDirectories: readonly string[], folder: EffectiveSkillsFolder): string[] {
    return withoutNativeShadowedPluginSkills(pluginDirectories, folder);
}
