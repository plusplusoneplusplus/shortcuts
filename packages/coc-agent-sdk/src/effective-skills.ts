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

export {
    EFFECTIVE_SKILLS_MARKER,
    findEffectiveSkillsFolder,
    withoutShadowedPluginSkills,
} from '@plusplusoneplusplus/coc-native';
export type { EffectiveSkillsFolder } from '@plusplusoneplusplus/coc-native';
