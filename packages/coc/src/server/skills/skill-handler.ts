/**
 * HTTP API routes for managing skills in a workspace's .github/skills/ directory.
 * Provides listing, scanning, installing, and deleting skills.
 */

import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import {
    getBundledSkills,
    DEFAULT_SKILLS_SETTINGS,
} from '@plusplusoneplusplus/forge';
import {
    isWithinDirectory,
    normalizeExecutionPath,
    resolvePathForHostFilesystem,
    resolvePathInExecutionContext,
    resolveWorkspaceExecutionContext,
} from '@plusplusoneplusplus/coc-native';
import { readSkillDirectory, readSkillFolder } from '@plusplusoneplusplus/coc-native';
import { sendJSON } from '../core/api-handler';
import { handleAPIError, notFound, badRequest, internalError } from '../errors';
import { resolveWorkspaceOrFail } from '../shared/handler-utils';
import { getRepoDataPath } from '../paths';
import { loadConfigFile } from '../../config';
import {
    expandHomePath,
    expandSkillFolderCandidates,
    resolveDefaultOneDriveSkillDirs,
    resolveRepoGroupMemberSkillRoots,
    type SkillFolderOptions,
} from '../executors/skill-config-resolver';
import type { Route } from '../types';
import {
    ENDEV_XDPU_SKILL_NAME,
    getEffectiveEnDevExtraSkillFolders,
    isEnDevWrapperSkillVisible,
} from '../endev/endev-detector';

// ============================================================================
// Helpers
// ============================================================================

/** Skill names that collide with sub-routes and must be rejected. */
const RESERVED_SKILL_NAMES = new Set(['bundled', 'scan', 'install', 'all']);

/** Remove duplicate skills by name, keeping the first occurrence. */
function dedupByName<T extends { name: string }>(skills: T[]): T[] {
    const seen = new Set<string>();
    return skills.filter(s => {
        if (seen.has(s.name)) return false;
        seen.add(s.name);
        return true;
    });
}

export function getSkillsInstallPath(workspaceRoot: string): string {
    return resolvePathForHostFilesystem(workspaceRoot, [DEFAULT_SKILLS_SETTINGS.installPath]);
}

function getSkillsSourcePath(workspaceRoot: string): string {
    return resolvePathInExecutionContext(workspaceRoot, [DEFAULT_SKILLS_SETTINGS.installPath]);
}

function resolveExtraSkillFolderSourcePath(workspaceRoot: string, folder: string): string {
    if (path.isAbsolute(folder) || resolveWorkspaceExecutionContext(folder).kind === 'wsl') {
        return folder;
    }
    return resolvePathInExecutionContext(workspaceRoot, [folder]);
}

function resolveExtraSkillFolderInstallPath(workspaceRoot: string, folder: string): string {
    if (path.isAbsolute(folder) || resolveWorkspaceExecutionContext(folder).kind === 'wsl') {
        return resolvePathForHostFilesystem(folder);
    }
    return resolvePathForHostFilesystem(workspaceRoot, [folder]);
}

/**
 * Read configured global extra skill folders (`skills.globalExtraFolders`) from
 * the CLI config file. These are read-only skill sources applied across all
 * workspaces (CoC never installs/deletes into them). Never throws — a missing or
 * malformed config yields an empty list, and non-array/non-string shapes are
 * dropped. The config loader is injectable so callers/tests can supply a
 * hermetic config instead of reading the real `~/.coc/config.yaml`.
 */
export function readConfiguredGlobalExtraFolders(
    load: () => { skills?: { globalExtraFolders?: unknown } } | undefined = loadConfigFile,
): string[] {
    try {
        const folders = load()?.skills?.globalExtraFolders;
        return Array.isArray(folders)
            ? folders.filter((f): f is string => typeof f === 'string')
            : [];
    } catch {
        return [];
    }
}

/** Read the complete global skill-folder source configuration. */
export function readConfiguredSkillFolderOptions(
    load: () => { skills?: { globalExtraFolders?: unknown; autoDetectDefaultFolders?: unknown } } | undefined = loadConfigFile,
): SkillFolderOptions {
    try {
        const skills = load()?.skills;
        return {
            globalExtraFolders: Array.isArray(skills?.globalExtraFolders)
                ? skills.globalExtraFolders.filter((f): f is string => typeof f === 'string')
                : [],
            autoDetectDefaultFolders: typeof skills?.autoDetectDefaultFolders === 'boolean'
                ? skills.autoDetectDefaultFolders
                : true,
        };
    } catch {
        return { globalExtraFolders: [], autoDetectDefaultFolders: true };
    }
}

/**
 * Resolve a configured global extra skill folder to its source + host install
 * paths. Global extra folders are read-only sources that must be absolute (or a
 * WSL path) after `~` expansion — there is no repo root to anchor a relative
 * value to — so relative and malformed entries return null and are skipped,
 * mirroring the runtime resolver's handling.
 */
function resolveGlobalExtraSkillFolderPaths(
    folder: string,
): { sourcePath: string; installPath: string } | null {
    if (typeof folder !== 'string' || folder.trim().length === 0) {
        return null;
    }
    const expanded = expandHomePath(folder, os.homedir());
    const isAbsoluteOrWsl = path.isAbsolute(expanded)
        || resolveWorkspaceExecutionContext(expanded).kind === 'wsl';
    if (!isAbsoluteOrWsl) {
        return null;
    }
    try {
        return { sourcePath: expanded, installPath: resolvePathForHostFilesystem(expanded) };
    } catch {
        return null;
    }
}

/**
 * Sort skills by most-recently-used first, then alphabetically.
 * Skills with a usage timestamp are sorted most-recent-first;
 * unused skills follow in A→Z order.
 */
export function sortSkillsByUsage(
    skills: SkillInfo[],
    usageMap: Record<string, string>,
): SkillInfo[] {
    return [...skills].sort((a, b) => {
        const ta = usageMap[a.name];
        const tb = usageMap[b.name];
        if (ta && tb) return tb.localeCompare(ta);
        if (ta) return -1;
        if (tb) return 1;
        return a.name.localeCompare(b.name);
    });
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
 * List responses carry each skill's frontmatter, name and file lists only.
 * The SKILL.md body is fetched on demand from the detail route, so a chat pane
 * listing skills for its `/` menu does not download every skill's full text.
 */
export function toSkillSummaries<T extends { promptBody?: string }>(skills: T[]): Omit<T, 'promptBody'>[] {
    return skills.map(({ promptBody: _body, ...summary }) => summary);
}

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

/**
 * How long a skills list waits for an auto-detected OneDrive folder. Cloud
 * folders can take seconds to answer (4 s seen on a Mac right after a
 * restart); past this the list uses that folder's last known skills and the
 * read finishes in the background for the next list.
 */
export const SLOW_SKILL_FOLDER_WAIT_MS = 300;

/** Last finished read of each auto-detected OneDrive folder. */
const lastSlowFolderSkills = new Map<string, SkillInfo[]>();

/** Test hook: forget the last known OneDrive folder reads. */
export function resetSlowSkillFolderCache(): void {
    lastSlowFolderSkills.clear();
}

/**
 * Reads a folder that may sit on slow cloud storage, waiting at most
 * {@link SLOW_SKILL_FOLDER_WAIT_MS}. A read still running then keeps going and
 * is remembered when it lands.
 */
async function readSlowSkillFolder(folder: string, read: (folder: string) => Promise<SkillInfo[]>): Promise<SkillInfo[]> {
    const pending = read(folder).then(skills => {
        lastSlowFolderSkills.set(folder, skills.map(skill => ({ ...skill })));
        return skills;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>(resolve => {
        timer = setTimeout(resolve, SLOW_SKILL_FOLDER_WAIT_MS, undefined);
        timer.unref?.();
    });
    try {
        const skills = await Promise.race([pending, late]);
        if (skills) return skills;
    } catch {
        return [];
    } finally {
        clearTimeout(timer);
    }
    pending.catch(() => {});
    return (lastSlowFolderSkills.get(folder) ?? []).map(skill => ({ ...skill }));
}

/** Folder reads in flight, so concurrent loads for several repos share the global and OneDrive folders. */
const skillFolderReads = new Map<string, Promise<SkillInfo[]>>();

function readSkillFolderShared(installPath: string): Promise<SkillInfo[]> {
    let read = skillFolderReads.get(installPath);
    if (!read) {
        read = readInstalledSkills(installPath);
        skillFolderReads.set(installPath, read);
        const done = () => { if (skillFolderReads.get(installPath) === read) skillFolderReads.delete(installPath); };
        read.then(done, done);
    }
    return read;
}

export async function loadSkillsForWorkspace(
    ws: WorkspaceInfo,
    dataDir: string | undefined,
    store: ProcessStore,
    options?: LoadSkillsOptions,
): Promise<SkillInfo[]> {
    const id = ws.id;
    const installPath = getSkillsInstallPath(ws.rootPath);
    const sourceInstallPath = getSkillsSourcePath(ws.rootPath);

    // Every folder is read at once, then merged in precedence order below. The
    // folders can sit on slow storage (OneDrive, network shares); reading them
    // one after another made a cold list take seconds. Each caller gets its own
    // copies because the merge below tags them with their source.
    const reads = new Map<string, Promise<SkillInfo[]>>();
    const read = async (folder: string): Promise<SkillInfo[]> => {
        let pending = reads.get(folder);
        if (!pending) { pending = readSkillFolderShared(folder); reads.set(folder, pending); }
        return (await pending).map(skill => ({ ...skill }));
    };
    const prefetch = (folders: Iterable<string>) => { for (const folder of folders) void read(folder).catch(() => {}); };
    prefetch([installPath, ...(dataDir ? [path.join(dataDir, 'skills')] : [])]);
    const [memberRoots, extraSkillFolders, oneDriveSkillDirs] = await Promise.all([
        resolveRepoGroupMemberSkillRoots(store, dataDir, id),
        getEffectiveEnDevExtraSkillFolders(dataDir, ws),
        options?.autoDetectDefaultFolders !== false ? resolveDefaultOneDriveSkillDirs(os.homedir()) : Promise.resolve([] as string[]),
    ]);
    prefetch(memberRoots.map(member => getSkillsInstallPath(member.rootPath)));
    for (const folder of options?.globalExtraFolders ?? []) {
        const resolved = resolveGlobalExtraSkillFolderPaths(folder);
        if (resolved) prefetch(expandSkillFolderCandidates(resolved.installPath));
    }
    for (const folder of extraSkillFolders) {
        prefetch(expandSkillFolderCandidates(resolveExtraSkillFolderInstallPath(ws.rootPath, folder)));
    }
    prefetch(oneDriveSkillDirs);

    const localSkills = await read(installPath);
    for (const skill of localSkills) {
        skill.source = 'repo';
        skill.folderPath = sourceInstallPath;
    }

    // A repo-group workspace has an empty virtual root, so it inherits each live
    // member repo's `.github/skills` in the slot the repo-local folder occupies —
    // same ordering as `resolveSkillConfig`/`resolveEffectiveSkillPaths`. Returns
    // an empty list for every ordinary workspace, so this is a no-op there.
    const memberSkills: SkillInfo[] = [];
    const memberNames = new Set<string>();
    for (const member of memberRoots) {
        const memberInstallPath = getSkillsInstallPath(member.rootPath);
        const memberSourcePath = getSkillsSourcePath(member.rootPath);
        for (const skill of await read(memberInstallPath)) {
            if (memberNames.has(skill.name)) continue;
            skill.source = 'repo-group-member';
            skill.sourceRepoId = member.workspaceId;
            skill.folderPath = memberSourcePath;
            if (member.name) skill.folderLabel = member.name;
            memberSkills.push(skill);
            memberNames.add(skill.name);
        }
    }

    // Member skills win name collisions against every lower-precedence source.
    const localNames = new Set([...memberNames, ...localSkills.map(s => s.name)]);

    const globalSkills: SkillInfo[] = [];
    if (dataDir) {
        const globalSkillsPath = path.join(dataDir, 'skills');
        const globals = await read(globalSkillsPath);
        for (const skill of globals) {
            if (localNames.has(skill.name)) continue;
            skill.source = 'global';
            skill.folderPath = globalSkillsPath;
            globalSkills.push(skill);
        }
    }
    const globalNames = new Set(globalSkills.map(s => s.name));

    // Configured global extra folders (read-only, apply across all workspaces).
    // Ordered after managed-global skills and before per-workspace extra folders
    // to match the runtime resolver's priority. A skill already provided by the
    // repo, the managed global dir, or an earlier global extra folder wins.
    const globalExtraSkills: SkillInfo[] = [];
    const globalExtraNames = new Set<string>();
    for (const folder of options?.globalExtraFolders ?? []) {
        const resolved = resolveGlobalExtraSkillFolderPaths(folder);
        if (!resolved) continue;
        const sourceCandidates = expandSkillFolderCandidates(resolved.sourcePath);
        const installCandidates = expandSkillFolderCandidates(resolved.installPath);
        for (let i = 0; i < sourceCandidates.length; i++) {
            for (const skill of await read(installCandidates[i])) {
                if (localNames.has(skill.name) || globalNames.has(skill.name) || globalExtraNames.has(skill.name)) {
                    continue;
                }
                skill.source = 'global-extra-folder';
                skill.folderPath = sourceCandidates[i];
                globalExtraSkills.push(skill);
                globalExtraNames.add(skill.name);
            }
        }
    }

    let allWorkspaces: WorkspaceInfo[] | null = null;
    const extraSkills: SkillInfo[] = [];
    const extraNames = new Set<string>();
    for (const folder of extraSkillFolders) {
        const folderSourcePath = resolveExtraSkillFolderSourcePath(ws.rootPath, folder);
        const folderInstallPath = resolveExtraSkillFolderInstallPath(ws.rootPath, folder);
        const sourceCandidates = expandSkillFolderCandidates(folderSourcePath);
        const installCandidates = expandSkillFolderCandidates(folderInstallPath);
        for (let i = 0; i < sourceCandidates.length; i++) {
            const candidateSourcePath = sourceCandidates[i];
            let sourceRepoId: string | undefined;
            if (allWorkspaces === null) {
                try { allWorkspaces = await store.getWorkspaces(); } catch { allWorkspaces = []; }
            }
            for (const otherWs of allWorkspaces) {
                if (
                    otherWs.id !== id
                    && normalizeExecutionPath(getSkillsSourcePath(otherWs.rootPath)) === normalizeExecutionPath(candidateSourcePath)
                ) {
                    sourceRepoId = otherWs.id;
                    break;
                }
            }
            for (const skill of await read(installCandidates[i])) {
                if (
                    localNames.has(skill.name)
                    || globalNames.has(skill.name)
                    || globalExtraNames.has(skill.name)
                    || extraNames.has(skill.name)
                ) {
                    continue;
                }
                skill.folderPath = candidateSourcePath;
                if (sourceRepoId) {
                    skill.source = 'linked-repo';
                    skill.sourceRepoId = sourceRepoId;
                } else {
                    skill.source = 'extra-folder';
                }
                extraSkills.push(skill);
                extraNames.add(skill.name);
            }
        }
    }

    // Auto-detected OneDrive/CloudStorage folders have the lowest external
    // source precedence and use the same candidates as execution/diagnostics.
    const oneDriveSkills: SkillInfo[] = [];
    const seenNames = new Set([...localNames, ...globalNames, ...globalExtraSkills.map(s => s.name), ...extraSkills.map(s => s.name)]);
    if (options?.autoDetectDefaultFolders !== false) {
        // All folders wait out the same short deadline together.
        const oneDriveReads = oneDriveSkillDirs.map(dir => readSlowSkillFolder(dir, read));
        for (const [index, oneDriveSkillsDir] of oneDriveSkillDirs.entries()) {
            for (const skill of await oneDriveReads[index]) {
                if (seenNames.has(skill.name)) continue;
                seenNames.add(skill.name);
                skill.source = 'extra-folder';
                skill.folderPath = oneDriveSkillsDir;
                oneDriveSkills.push(skill);
            }
        }
    }

    let skills = dedupByName([...memberSkills, ...localSkills, ...globalSkills, ...globalExtraSkills, ...extraSkills, ...oneDriveSkills]);
    if (dataDir) {
        try {
            const repoPrefsPath = getRepoDataPath(dataDir, id, 'preferences.json');
            const raw = JSON.parse(await fs.promises.readFile(repoPrefsPath, 'utf-8'));
            const usageMap = raw?.skillUsageMap;
            if (usageMap && typeof usageMap === 'object') {
                skills = sortSkillsByUsage(skills, usageMap);
            }
        } catch {
            // ignore — fall back to unsorted
        }
    }

    return skills;
}
