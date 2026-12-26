/**
 * The skills a workspace's chats can use, cached per workspace, and single
 * skills read from an installed folder. Folders are read and merged natively.
 */

import * as path from 'path';
import {
    DEFAULT_SKILLS_SETTINGS,
    readSkillDirectory,
    readSkillFolder,
    resolvePathForHostFilesystem,
} from '@plusplusoneplusplus/coc-native';

// ============================================================================
// Helpers
// ============================================================================

export function getSkillsInstallPath(workspaceRoot: string): string {
    return resolvePathForHostFilesystem(workspaceRoot, [DEFAULT_SKILLS_SETTINGS.installPath]);
}

/** Enriched skill info returned by the list/detail endpoints */
interface SkillInfo {
    name: string;
    description?: string;
    readError?: string;
    version?: string;
    variables?: string[];
    output?: string[];
    promptBody?: string;
    references?: string[];
    scripts?: string[];
    relativePath?: string;
    source?: 'global' | 'repo' | 'bundled' | 'linked-repo' | 'repo-group-member' | 'extra-folder' | 'global-extra-folder';
    /** Workspace ID of the repo this skill was loaded from (source = 'linked-repo' or 'repo-group-member'). */
    sourceRepoId?: string;
    /** Absolute path of the directory containing this skill. */
    folderPath?: string;
    /** Human-readable label for the folder: 'global' | 'repo' | path-or-repo-name. */
    folderLabel?: string;
}

// ============================================================================
// Cache
// ============================================================================

interface SkillCacheEntry {
    skills: SkillInfo[];
    refreshing: boolean;
    lastUpdated: number;
}

/** Skill lists scoped by installation data directory, workspace id and repository root. */
export const skillCache = new Map<string, SkillCacheEntry>();


// ============================================================================
// Skill folder reads (native)
// ============================================================================

/**
 * The skills in one folder: every directory (not a link) holding a SKILL.md,
 * with its frontmatter fields and `references/` and `scripts/` files. Read
 * natively off the event loop — skill folders can sit on slow storage
 * (OneDrive, network shares). A missing or unreadable folder lists nothing;
 * an unreadable SKILL.md carries a read error.
 */
export async function readInstalledSkills(installPath: string): Promise<SkillInfo[]> {
    return readSkillFolder(installPath);
}

/** One installed skill, or null when `<installPath>/<skillName>/SKILL.md` does not exist. */
export async function getSkillDetail(installPath: string, skillName: string): Promise<SkillInfo | null> {
    return readSkillDirectory(path.join(installPath, skillName), skillName);
}

const pendingGlobalSkillReads = new Map<string, Promise<SkillInfo | null>>();

/** Bound the wait and share a stalled native read across refreshes. */
export async function inspectGlobalSkill(folder: string, name: string): Promise<SkillInfo | null> {
    const key = path.join(folder, name);
    let read = pendingGlobalSkillReads.get(key);
    if (!read) {
        read = getSkillDetail(folder, name);
        pendingGlobalSkillReads.set(key, read);
        void read.then(() => pendingGlobalSkillReads.delete(key), () => pendingGlobalSkillReads.delete(key));
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            read,
            new Promise<SkillInfo>(resolve => {
                timer = setTimeout(() => resolve({ name, readError: 'ETIMEDOUT' }), 750);
            }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

// ============================================================================
// Skill loading helper (used by GET handler and background refresh)
// ============================================================================

