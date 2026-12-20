import { forgeSkillsExtractSection } from '@plusplusoneplusplus/coc-native';

/**
 * Skill Section Extractor
 *
 * Some bundled skills (e.g. `ultra-ralph`, `dream`) pack multiple named prompt
 * blocks into a single SKILL.md using `## Section: <name>` headers. This helper
 * extracts the body of one such section: the text between its header and the
 * next `## Section:` header (or end of file), trimmed.
 *
 * The match is exact on the (trimmed) section name and is line-anchored so a
 * `## Section:` appearing mid-paragraph is not treated as a header.
 */

/** Error thrown when a requested skill section is not present. */
export class SkillSectionNotFoundError extends Error {
    readonly sectionName: string;

    constructor(sectionName: string) {
        super(`Skill section "${sectionName}" not found`);
        this.name = 'SkillSectionNotFoundError';
        this.sectionName = sectionName;
    }
}

/**
 * Extract the body of a `## Section: <name>` block from SKILL.md content.
 *
 * @param content Raw SKILL.md content (frontmatter may or may not be present).
 * @param sectionName The section name to extract (matched exactly after trimming).
 * @returns The trimmed section body.
 * @throws SkillSectionNotFoundError if the section is absent.
 */
export function extractSkillSection(content: string, sectionName: string): string {
    const body = forgeSkillsExtractSection(content, sectionName);
    if (body === undefined) {
        throw new SkillSectionNotFoundError(sectionName.trim());
    }
    return body;
}
