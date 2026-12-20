import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

const FUNCTIONS = [
    'forgeSkillsParseVersion', 'forgeSkillsExtractSection', 'forgeSkillsStripFrontmatter',
    'forgeSkillsParseMetadata', 'forgeSkillsDescribeMarkdown', 'forgeSkillsParseGithubUrl',
    'forgeSkillsParseClawhubUrl', 'forgeSkillsIsLocalPath', 'forgeSkillsFindGithubRepos',
] as const;

export type NativeForgeSkillsAddon = Pick<typeof Bindings, typeof FUNCTIONS[number]>;

function isForgeSkillsAddon(addon: unknown): addon is NativeForgeSkillsAddon {
    const candidate = addon as NativeForgeSkillsAddon | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

export function loadNativeForgeSkills(): NativeForgeSkillsAddon {
    const addon = loadNativeAddon();
    if (isForgeSkillsAddon(addon)) return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the forge skills capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export function nativeForgeSkillsStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded || isForgeSkillsAddon(loadNativeAddon())) return status;
    return { loaded: false, binaryPath: status.binaryPath, reason: 'Missing forge skills capability' };
}

/** Top-level `version:` or `metadata:\n  version:` from SKILL.md frontmatter. */
export function forgeSkillsParseVersion(content: string): string | undefined {
    return loadNativeForgeSkills().forgeSkillsParseVersion(content) ?? undefined;
}

/** Trimmed body of a `## Section: <name>` block; undefined when absent. */
export function forgeSkillsExtractSection(content: string, sectionName: string): string | undefined {
    return loadNativeForgeSkills().forgeSkillsExtractSection(content, sectionName) ?? undefined;
}

export function forgeSkillsStripFrontmatter(content: string): { content: string; hadFrontmatter: boolean } {
    const [body, hadFrontmatter] = JSON.parse(loadNativeForgeSkills().forgeSkillsStripFrontmatter(content));
    return { content: body, hadFrontmatter };
}

export interface ForgeSkillFrontmatter {
    name?: string;
    description?: string;
    version?: string;
    variables?: string[];
    output?: string[];
}

/** Frontmatter fields found in SKILL.md content. */
export function forgeSkillsParseMetadata(content: string): ForgeSkillFrontmatter {
    return JSON.parse(loadNativeForgeSkills().forgeSkillsParseMetadata(content));
}

/** First prose line of a markdown file, cut to 100 characters. */
export function forgeSkillsDescribeMarkdown(content: string): string | undefined {
    return loadNativeForgeSkills().forgeSkillsDescribeMarkdown(content) ?? undefined;
}

export function forgeSkillsParseGithubUrl(url: string): { owner: string; repo: string; branch: string; path: string } | null {
    const parts = loadNativeForgeSkills().forgeSkillsParseGithubUrl(url);
    return parts ? { owner: parts[0], repo: parts[1], branch: parts[2], path: parts[3] } : null;
}

export function forgeSkillsParseClawhubUrl(url: string): { owner: string; slug: string } | null {
    const parts = loadNativeForgeSkills().forgeSkillsParseClawhubUrl(url);
    return parts ? { owner: parts[0], slug: parts[1] } : null;
}

export function forgeSkillsIsLocalPath(input: string): boolean {
    return loadNativeForgeSkills().forgeSkillsIsLocalPath(input);
}

/** GitHub repositories linked in a page, in order, minus ClawHub's own repo. */
export function forgeSkillsFindGithubRepos(html: string): Array<{ owner: string; repo: string }> {
    const pairs: Array<[string, string]> = JSON.parse(loadNativeForgeSkills().forgeSkillsFindGithubRepos(html));
    return pairs.map(([owner, repo]) => ({ owner, repo }));
}
