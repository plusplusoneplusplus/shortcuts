/**
 * The skills a workspace's chats can use, cached per workspace, and single
 * skills read from an installed folder. Folders are read and merged natively.
 */

import * as path from 'path';
import * as os from 'os';
import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import {
    DEFAULT_SKILLS_SETTINGS,
    listWorkspaceSkills,
    readSkillDirectory,
    readSkillFolder,
    resolvePathForHostFilesystem,
} from '@plusplusoneplusplus/coc-native';
import { resolveDefaultOneDriveSkillDirs, resolveRepoGroupMemberSkillRoots } from '../executors/skill-config-resolver';
import {
    ENDEV_XDPU_SKILL_NAME,
    getEffectiveEnDevExtraSkillFolders,
    isEnDevWrapperSkillVisible,
} from '../endev/endev-detector';

// ============================================================================
// Helpers
// ============================================================================

export function getSkillsInstallPath(workspaceRoot: string): string {
    return resolvePathForHostFilesystem(workspaceRoot, [DEFAULT_SKILLS_SETTINGS.installPath]);
}

/** Enriched skill info returned by the list/detail endpoints */
export interface SkillInfo {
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

/** How long (ms) a cached skill list is considered fresh before a background refresh is triggered. */
export const SKILL_CACHE_TTL_MS = 60_000;

/** Skill lists scoped by installation data directory, workspace id and repository root. */
export const skillCache = new Map<string, SkillCacheEntry>();

/** Cold loads in flight with the same scope as resolved skill lists. */
const skillLoads = new Map<string, Promise<SkillInfo[]>>();

export function workspaceSkillCacheKey(ws: Pick<WorkspaceInfo, 'id' | 'rootPath'>, dataDir?: string): string {
    return JSON.stringify([dataDir, ws.id, ws.rootPath]);
}

/**
 * A workspace's skills from {@link skillCache}: served at once when cached
 * (a stale entry refreshes in the background), else loaded once and cached.
 * Concurrent cold requests for one workspace share a single scan.
 */
export async function getCachedWorkspaceSkills(
    ws: WorkspaceInfo,
    dataDir: string | undefined,
    store: ProcessStore,
    options?: LoadSkillsOptions,
): Promise<SkillInfo[]> {
    const key = workspaceSkillCacheKey(ws, dataDir);
    const cached = skillCache.get(key);
    if (cached) {
        if (Date.now() - cached.lastUpdated > SKILL_CACHE_TTL_MS && !cached.refreshing) {
            cached.refreshing = true;
            loadSkillsForWorkspace(ws, dataDir, store, options)
                .then(skills => skillCache.set(key, { skills, refreshing: false, lastUpdated: Date.now() }))
                .catch(() => { cached.refreshing = false; });
        }
        return cached.skills;
    }
    let load = skillLoads.get(key);
    if (!load) {
        load = loadSkillsForWorkspace(ws, dataDir, store, options);
        skillLoads.set(key, load);
        load.then(skills => {
            if (!skillCache.has(key)) skillCache.set(key, { skills, refreshing: false, lastUpdated: Date.now() });
        }, () => { /* the caller sees the error */ }).finally(() => skillLoads.delete(key));
    }
    return load;
}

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

export async function filterVisibleSkillsForWorkspace(
    skills: SkillInfo[],
    ws: WorkspaceInfo,
    dataDir: string | undefined,
): Promise<SkillInfo[]> {
    if (!skills.some(skill => skill.name === ENDEV_XDPU_SKILL_NAME)) {
        return skills;
    }
    const showEnDevWrapper = await isEnDevWrapperSkillVisible(dataDir, ws);
    return showEnDevWrapper
        ? skills
        : skills.filter(skill => skill.name !== ENDEV_XDPU_SKILL_NAME);
}

/** Options for {@link loadSkillsForWorkspace}. */
export interface LoadSkillsOptions {
    /**
     * Configured global extra skill folders (`skills.globalExtraFolders`),
     * already read from config. Read-only sources listed across all workspaces.
     */
    globalExtraFolders?: string[];
    /** Whether default OneDrive/CloudStorage roots should be scanned. */
    autoDetectDefaultFolders?: boolean;
}

/** The skills a workspace's chats can use, merged natively from every folder they are read from. */
export async function loadSkillsForWorkspace(
    ws: WorkspaceInfo,
    dataDir: string | undefined,
    store: ProcessStore,
    options?: LoadSkillsOptions,
): Promise<SkillInfo[]> {
    const homeDir = os.homedir();
    const [members, extraFolders, oneDriveDirs] = await Promise.all([
        resolveRepoGroupMemberSkillRoots(store, dataDir, ws.id),
        getEffectiveEnDevExtraSkillFolders(dataDir, ws),
        options?.autoDetectDefaultFolders !== false ? resolveDefaultOneDriveSkillDirs(homeDir) : [],
    ]);
    // Only an extra folder can turn out to be another workspace's skills.
    const workspaces = extraFolders.length > 0 ? await store.getWorkspaces().catch(() => []) : [];
    return listWorkspaceSkills({
        workspaceId: ws.id,
        rootPath: ws.rootPath,
        dataDir,
        homeDir,
        members: members.map(({ workspaceId, name, rootPath }) => ({ workspaceId, name, rootPath })),
        extraFolders,
        // Straight from the config file, so not always text.
        globalExtraFolders: (options?.globalExtraFolders ?? []).filter(folder => typeof folder === 'string'),
        oneDriveDirs,
        workspaces: workspaces.map(({ id, rootPath }) => ({ id, rootPath })),
    });
}
