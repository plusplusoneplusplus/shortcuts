import * as path from 'path';
import * as os from 'os';
import { ParsedSource, SkillSourceType } from './types';
import { safeExists, httpDownload } from '../utils';
import {
    forgeSkillsFindGithubRepos, forgeSkillsIsLocalPath, forgeSkillsParseClawhubUrl, forgeSkillsParseGithubUrl,
} from '@plusplusoneplusplus/coc-native';

export const SourceDetectionErrors = {
    AMBIGUOUS: 'Could not determine source type. Use full GitHub URL or absolute/relative path.',
    INVALID_GITHUB_URL: 'Invalid GitHub URL. Expected: https://github.com/owner/repo/tree/branch/path',
    INVALID_CLAWHUB_URL: 'Invalid ClawHub URL. Expected: clawhub.ai/owner/skill-name',
    CLAWHUB_NO_GITHUB_URL: 'Could not find GitHub repository for this ClawHub skill. Please provide the GitHub URL directly.',
    PATH_NOT_FOUND: (p: string) => `Path not found: ${p}`,
} as const;

/**
 * @param workspaceRoot Workspace root for resolving relative paths
 */
export function detectSource(input: string, workspaceRoot?: string): { success: true; source: ParsedSource } | { success: false; error: string } {
    const trimmed = input.trim();

    if (!trimmed) {
        return { success: false, error: SourceDetectionErrors.AMBIGUOUS };
    }

    if (isClawHubUrl(trimmed)) {
        const parsed = parseClawHubUrl(trimmed);
        if (!parsed) {
            return { success: false, error: SourceDetectionErrors.INVALID_CLAWHUB_URL };
        }
        return {
            success: true,
            source: {
                type: 'clawhub',
                clawhub: parsed
            }
        };
    }

    if (isGitHubUrl(trimmed)) {
        const parsed = parseGitHubUrl(trimmed);
        if (!parsed) {
            return { success: false, error: SourceDetectionErrors.INVALID_GITHUB_URL };
        }
        return {
            success: true,
            source: {
                type: 'github',
                github: parsed
            }
        };
    }

    if (isLocalPath(trimmed)) {
        const resolved = resolveLocalPath(trimmed, workspaceRoot);
        if (!safeExists(resolved)) {
            return { success: false, error: SourceDetectionErrors.PATH_NOT_FOUND(trimmed) };
        }
        return {
            success: true,
            source: {
                type: 'local',
                localPath: resolved
            }
        };
    }

    return { success: false, error: SourceDetectionErrors.AMBIGUOUS };
}

function isGitHubUrl(input: string): boolean {
    return (
        input.startsWith('https://github.com') ||
        input.startsWith('http://github.com') ||
        input.startsWith('github.com')
    );
}

function isLocalPath(input: string): boolean {
    return forgeSkillsIsLocalPath(input);
}

/**
 * Parse a GitHub URL into its components
 * Supports formats:
 * - https://github.com/owner/repo/tree/branch/path/to/skills
 * - https://github.com/owner/repo (defaults to main branch, root path)
 * - github.com/owner/repo/tree/branch/path
 */
function parseGitHubUrl(url: string): { owner: string; repo: string; branch: string; path: string } | null {
    return forgeSkillsParseGithubUrl(url);
}

function resolveLocalPath(input: string, workspaceRoot?: string): string {
    let resolved = input;

    // Expand home directory
    if (resolved.startsWith('~')) {
        resolved = path.join(os.homedir(), resolved.slice(1));
    }

    // Resolve relative paths
    if (!path.isAbsolute(resolved)) {
        const base = workspaceRoot || process.cwd();
        resolved = path.resolve(base, resolved);
    }

    return path.normalize(resolved);
}

export function isClawHubUrl(input: string): boolean {
    return (
        input.startsWith('https://clawhub.ai') ||
        input.startsWith('http://clawhub.ai') ||
        input.startsWith('clawhub.ai')
    );
}

/**
 * Parse a ClawHub URL into owner and slug
 * Supports: clawhub.ai/owner/slug, https://clawhub.ai/owner/slug
 */
export function parseClawHubUrl(url: string): { owner: string; slug: string } | null {
    return forgeSkillsParseClawhubUrl(url);
}

type DetectResult = { success: true; source: ParsedSource } | { success: false; error: string };

/**
 * Resolve a ClawHub source to a GitHub source by fetching the ClawHub page
 * and extracting GitHub repository URLs from the content.
 *
 * @param source Parsed ClawHub source (must have clawhub field)
 * @param fetchFn Optional fetch function for testing (defaults to httpDownload)
 */
export async function resolveClawHubToGitHub(
    source: ParsedSource,
    fetchFn?: (url: string) => Promise<string>
): Promise<DetectResult> {
    if (!source.clawhub) {
        return { success: false, error: SourceDetectionErrors.INVALID_CLAWHUB_URL };
    }

    const { owner, slug } = source.clawhub;
    const pageUrl = `https://clawhub.ai/${owner}/${slug}`;
    const fetcher = fetchFn ?? httpDownload;

    let html: string;
    try {
        html = await fetcher(pageUrl);
    } catch (err: any) {
        return { success: false, error: `Failed to fetch ClawHub page: ${err.message}` };
    }

    const matches = forgeSkillsFindGithubRepos(html);

    if (matches.length === 0) {
        return { success: false, error: SourceDetectionErrors.CLAWHUB_NO_GITHUB_URL };
    }

    // Prefer match where repo name matches the skill slug
    const preferred = matches.find(m => m.repo.toLowerCase() === slug.toLowerCase());
    const best = preferred ?? matches[0];

    return {
        success: true,
        source: {
            type: 'github',
            github: {
                owner: best.owner,
                repo: best.repo,
                branch: 'main',
                path: ''
            }
        }
    };
}
