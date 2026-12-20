import { forgeSkillsParseVersion } from '@plusplusoneplusplus/coc-native';

/**
 * Supports both top-level `version:` and nested `metadata:\n  version:`.
 * Top-level `version:` takes precedence when both are present.
 */
export function parseVersionFromFrontmatter(content: string): string | undefined {
    return forgeSkillsParseVersion(content);
}
