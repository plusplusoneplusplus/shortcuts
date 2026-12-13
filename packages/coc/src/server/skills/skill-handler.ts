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
} from '@plusplusoneplusplus/coc-core/platform';
import { sendJSON } from '../core/api-handler';
import { handleAPIError, notFound, badRequest, internalError } from '../errors';
import { resolveWorkspaceOrFail } from '../shared/handler-utils';
import { createSkillRouteHandlers } from './skill-route-handlers';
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

function getSkillsInstallPath(workspaceRoot: string): string {
    return resolvePathForHostFilesystem(workspaceRoot, DEFAULT_SKILLS_SETTINGS.installPath);
}

function getSkillsSourcePath(workspaceRoot: string): string {
    return resolvePathInExecutionContext(workspaceRoot, DEFAULT_SKILLS_SETTINGS.installPath);
}

function resolveExtraSkillFolderSourcePath(workspaceRoot: string, folder: string): string {
    if (path.isAbsolute(folder) || resolveWorkspaceExecutionContext(folder).kind === 'wsl') {
        return folder;
    }
    return resolvePathInExecutionContext(workspaceRoot, folder);
}

function resolveExtraSkillFolderInstallPath(workspaceRoot: string, folder: string): string {
    if (path.isAbsolute(folder) || resolveWorkspaceExecutionContext(folder).kind === 'wsl') {
        return resolvePathForHostFilesystem(folder);
    }
    return resolvePathForHostFilesystem(workspaceRoot, folder);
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

/** Per-workspace skill list cache. Keyed by workspace id. Exported for testing and global invalidation. */
export const skillCache = new Map<string, SkillCacheEntry>();

/** Cold loads in flight, by workspace id, so concurrent first requests share one scan. */
const skillLoads = new Map<string, Promise<SkillInfo[]>>();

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
    const cached = skillCache.get(ws.id);
    if (cached) {
        if (Date.now() - cached.lastUpdated > SKILL_CACHE_TTL_MS && !cached.refreshing) {
            cached.refreshing = true;
            loadSkillsForWorkspace(ws, dataDir, store, options)
                .then(skills => skillCache.set(ws.id, { skills, refreshing: false, lastUpdated: Date.now() }))
                .catch(() => { cached.refreshing = false; });
        }
        return cached.skills;
    }
    let load = skillLoads.get(ws.id);
    if (!load) {
        load = loadSkillsForWorkspace(ws, dataDir, store, options);
        skillLoads.set(ws.id, load);
        load.then(skills => {
            if (!skillCache.has(ws.id)) skillCache.set(ws.id, { skills, refreshing: false, lastUpdated: Date.now() });
        }, () => { /* the caller sees the error */ }).finally(() => skillLoads.delete(ws.id));
    }
    return load;
}

// ============================================================================
// Parsing helpers
// ============================================================================

export const VERSION_REGEX = /^version:\s*["']?(.+?)["']?\s*$/m;
export const VARIABLES_REGEX = /^variables:\s*\[([^\]]+)\]/m;
export const OUTPUT_REGEX = /^output:\s*\[([^\]]+)\]/m;

export function parseSkillMd(content: string): {
    description?: string;
    version?: string;
    variables?: string[];
    output?: string[];
    promptBody?: string;
} {
    let description: string | undefined;
    let version: string | undefined;
    let variables: string[] | undefined;
    let output: string[] | undefined;
    let promptBody: string | undefined;

    const fmMatch = content.match(FRONTMATTER_REGEX);
    if (fmMatch) {
        const fm = fmMatch[1];
        description = parseYamlDescription(fm);
        const verMatch = fm.match(VERSION_REGEX);
        if (verMatch) version = verMatch[1];
        const varMatch = fm.match(VARIABLES_REGEX);
        if (varMatch) {
            variables = varMatch[1].split(',').map(v => v.trim().replace(/["']/g, '')).filter(v => v.length > 0);
        }
        const outMatch = fm.match(OUTPUT_REGEX);
        if (outMatch) {
            output = outMatch[1].split(',').map(v => v.trim().replace(/["']/g, '')).filter(v => v.length > 0);
        }
        // Prompt body = everything after frontmatter
        promptBody = content.slice(fmMatch[0].length).trim() || undefined;
    } else {
        description = extractDescriptionFromMarkdown(content);
        promptBody = content.trim() || undefined;
    }

    return { description, version, variables, output, promptBody };
}

export function listDirectoryFiles(dirPath: string): string[] {
    if (!fs.existsSync(dirPath)) return [];
    try {
        return fs.readdirSync(dirPath).filter(f => {
            try { return fs.statSync(path.join(dirPath, f)).isFile(); } catch { return false; }
        }).sort();
    } catch { return []; }
}

function applyParsedSkill(skill: SkillInfo, parsed: ReturnType<typeof parseSkillMd>): void {
    skill.description = parsed.description;
    skill.version = parsed.version;
    skill.variables = parsed.variables;
    skill.output = parsed.output;
    skill.promptBody = parsed.promptBody;
}

function buildSkillFromDir(skillDir: string, skillName: string): SkillInfo {
    const skill: SkillInfo = { name: skillName };
    const skillMdPath = path.join(skillDir, 'SKILL.md');
    try {
        const content = fs.readFileSync(skillMdPath, 'utf-8');
        const parsed = parseSkillMd(content);
        applyParsedSkill(skill, parsed);
    } catch {
        // ignore
    }
    skill.references = listDirectoryFiles(path.join(skillDir, 'references'));
    skill.scripts    = listDirectoryFiles(path.join(skillDir, 'scripts'));
    return skill;
}

/**
 * List responses carry each skill's frontmatter, name and file lists only.
 * The SKILL.md body is fetched on demand from the detail route, so a chat pane
 * listing skills for its `/` menu does not download every skill's full text.
 */
export function toSkillSummaries<T extends { promptBody?: string }>(skills: T[]): Omit<T, 'promptBody'>[] {
    return skills.map(({ promptBody: _body, ...summary }) => summary);
}

export function listInstalledSkills(installPath: string): SkillInfo[] {
    if (!fs.existsSync(installPath)) {
        return [];
    }

    const skills: SkillInfo[] = [];

    try {
        const entries = fs.readdirSync(installPath, { withFileTypes: true });
        for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            const skillDir = path.join(installPath, entry.name);
            const skillMdPath = path.join(skillDir, 'SKILL.md');
            if (!fs.existsSync(skillMdPath)) continue;

            skills.push(buildSkillFromDir(skillDir, entry.name));
        }
    } catch {
        // ignore
    }

    return skills;
}

/**
 * Async {@link listInstalledSkills}: the same result, read without blocking the
 * event loop. Skill folders can sit on slow storage (OneDrive, network shares),
 * where a synchronous scan stalls every other request on the server.
 */
export async function readInstalledSkills(installPath: string): Promise<SkillInfo[]> {
    let entries: fs.Dirent[];
    try {
        entries = await fs.promises.readdir(installPath, { withFileTypes: true });
    } catch {
        return [];
    }
    const skills = await Promise.all(entries.filter(entry => entry.isDirectory()).map(async (entry): Promise<SkillInfo | null> => {
        const skillDir = path.join(installPath, entry.name);
        let content: string;
        try {
            content = await fs.promises.readFile(path.join(skillDir, 'SKILL.md'), 'utf-8');
        } catch (err) {
            // Missing SKILL.md: not a skill. Unreadable: listed without details, like the sync reader.
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
            content = '';
        }
        const skill: SkillInfo = { name: entry.name };
        if (content) applyParsedSkill(skill, parseSkillMd(content));
        const [references, scripts] = await Promise.all([
            readDirectoryFiles(path.join(skillDir, 'references')),
            readDirectoryFiles(path.join(skillDir, 'scripts')),
        ]);
        skill.references = references;
        skill.scripts = scripts;
        return skill;
    }));
    return skills.filter((skill): skill is SkillInfo => skill !== null);
}

async function readDirectoryFiles(dirPath: string): Promise<string[]> {
    try {
        const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
        const files = await Promise.all(entries.map(async entry => {
            if (entry.isFile()) return entry.name;
            if (!entry.isSymbolicLink()) return null;
            try { return (await fs.promises.stat(path.join(dirPath, entry.name))).isFile() ? entry.name : null; } catch { return null; }
        }));
        return files.filter((name): name is string => name !== null).sort();
    } catch {
        return [];
    }
}

export function getSkillDetail(installPath: string, skillName: string): SkillInfo | null {
    const skillDir = path.join(installPath, skillName);
    const skillMdPath = path.join(skillDir, 'SKILL.md');
    if (!fs.existsSync(skillMdPath)) return null;

    return buildSkillFromDir(skillDir, skillName);
}

export const FRONTMATTER_REGEX = /^---\r?\n([\s\S]*?)\r?\n---/;
export const DESCRIPTION_REGEX = /^description:\s*["']?(.+?)["']?\s*$/m;

/**
 * Parse the `description` field from YAML frontmatter, handling both
 * single-line values and YAML block scalars (`|` and `>`).
 */
export function parseYamlDescription(frontmatter: string): string | undefined {
    // Try block scalar (| or >) first
    const blockMatch = frontmatter.match(/^description:\s*([|>])[-+]?\s*$/m);
    if (blockMatch) {
        const style = blockMatch[1]; // '|' or '>'
        const startIdx = blockMatch.index! + blockMatch[0].length;
        const rest = frontmatter.slice(startIdx).replace(/^\r?\n/, '');
        const lines = rest.split(/\r?\n/);
        const descLines: string[] = [];
        for (const line of lines) {
            if (/^\s+\S/.test(line)) {
                descLines.push(line.replace(/^\s+/, ''));
            } else if (line.trim() === '' && descLines.length > 0) {
                descLines.push('');
            } else {
                break;
            }
        }
        while (descLines.length > 0 && descLines[descLines.length - 1] === '') {
            descLines.pop();
        }
        if (descLines.length === 0) return undefined;
        return style === '|' ? descLines.join('\n') : descLines.join(' ');
    }

    // Fall back to single-line match
    const singleMatch = frontmatter.match(DESCRIPTION_REGEX);
    return singleMatch ? singleMatch[1] : undefined;
}

export function extractDescriptionFromMarkdown(content: string): string | undefined {
    // Try YAML frontmatter first
    const fmMatch = content.match(FRONTMATTER_REGEX);
    if (fmMatch) {
        const desc = parseYamlDescription(fmMatch[1]);
        if (desc) {
            return desc;
        }
    }

    // Fallback: first non-heading, non-fence, non-delimiter line after optional heading
    const lines = content.split('\n').map(l => l.trim()).filter(l => l.length > 0);
    if (lines.length === 0) return undefined;

    let startIndex = 0;
    if (lines[0].startsWith('#')) startIndex = 1;

    for (let i = startIndex; i < lines.length; i++) {
        const line = lines[i];
        if (!line.startsWith('#') && !line.startsWith('---') && !line.startsWith('```')) {
            return line.length > 100 ? line.substring(0, 97) + '...' : line;
        }
    }

    return undefined;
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

export async function loadSkillsForWorkspace(
    ws: WorkspaceInfo,
    dataDir: string | undefined,
    store: ProcessStore,
    options?: LoadSkillsOptions,
): Promise<SkillInfo[]> {
    const id = ws.id;
    const installPath = getSkillsInstallPath(ws.rootPath);
    const sourceInstallPath = getSkillsSourcePath(ws.rootPath);
    const localSkills = await readInstalledSkills(installPath);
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
    for (const member of await resolveRepoGroupMemberSkillRoots(store, dataDir, id)) {
        const memberInstallPath = getSkillsInstallPath(member.rootPath);
        const memberSourcePath = getSkillsSourcePath(member.rootPath);
        for (const skill of await readInstalledSkills(memberInstallPath)) {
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
        const globals = await readInstalledSkills(globalSkillsPath);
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
            for (const skill of await readInstalledSkills(installCandidates[i])) {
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
    const extraSkillFolders = await getEffectiveEnDevExtraSkillFolders(dataDir, ws);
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
            for (const skill of await readInstalledSkills(installCandidates[i])) {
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
        for (const oneDriveSkillsDir of await resolveDefaultOneDriveSkillDirs(os.homedir())) {
            for (const skill of await readInstalledSkills(oneDriveSkillsDir)) {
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

// ============================================================================
// Route Registration
// ============================================================================

/**
 * Register skill management API routes on the given route table.
 * @param dataDir - Optional data directory for reading preferences (skill usage ordering).
 * @param readSkillFolderOptions - Reader for the complete global folder-source
 *   config. A legacy string-array return is accepted for existing embedders.
 */
export function registerSkillRoutes(
    routes: Route[],
    store: ProcessStore,
    dataDir?: string,
    readSkillFolderOptions: () => SkillFolderOptions | string[] = readConfiguredSkillFolderOptions,
): void {

    const readOptions = (): SkillFolderOptions => {
        const value = readSkillFolderOptions();
        return Array.isArray(value) ? { globalExtraFolders: value } : value;
    };

    // GET /api/workspaces/:id/skills — List installed skills (including global and extra folders)
    routes.push({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/skills$/,
        handler: async (_req, res, match) => {
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;
            const folderOptions = readOptions();
            const rawSkills = await getCachedWorkspaceSkills(ws, dataDir, store, folderOptions);
            const skills = await filterVisibleSkillsForWorkspace(rawSkills, ws, dataDir);
            sendJSON(res, 200, { skills: toSkillSummaries(skills) });
        },
    });

    // GET /api/workspaces/:id/skills/bundled — List bundled skills
    routes.push({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/skills\/bundled$/,
        handler: async (_req, res, match) => {
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;

            const installPath = getSkillsInstallPath(ws.rootPath);
            const bundledSkills = getBundledSkills(installPath);
            sendJSON(res, 200, { skills: bundledSkills });
        },
    });

    // POST /api/workspaces/:id/skills/scan — Scan a GitHub URL for skills
    routes.push({
        method: 'POST',
        pattern: /^\/api\/workspaces\/([^/]+)\/skills\/scan$/,
        handler: async (req, res, match) => {
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;

            const installPath = getSkillsInstallPath(ws.rootPath);
            const { handleScan } = createSkillRouteHandlers({ installPath, sourceRoot: ws.rootPath });
            await handleScan(req, res);
            skillCache.delete(ws.id);
        },
    });

    // GET /api/workspaces/:id/skills-path — Resolve skills folder path and skill count for a workspace
    routes.push({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/skills-path$/,
        handler: async (_req, res, match) => {
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;

            const skillsPath = getSkillsInstallPath(ws.rootPath);
            const accessible = fs.existsSync(skillsPath);
            const skillCount = accessible ? listInstalledSkills(skillsPath).length : 0;
            sendJSON(res, 200, { path: skillsPath, skillCount, accessible });
        },
    });

    // POST /api/workspaces/:id/skills/install — Install skills
    routes.push({
        method: 'POST',
        pattern: /^\/api\/workspaces\/([^/]+)\/skills\/install$/,
        handler: async (req, res, match) => {
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;

            const installPath = getSkillsInstallPath(ws.rootPath);
            const { handleInstall } = createSkillRouteHandlers({ installPath, sourceRoot: ws.rootPath });
            await handleInstall(req, res);
            skillCache.delete(ws.id);
        },
    });

    // GET /api/workspaces/:id/skills/:name/file?path=<rel> — Read a single file
    // inside a skill's folder (works for repo, global, linked-repo, extra-folder).
    // The relative path is resolved against the skill's folder and must remain
    // within it; the file size is capped at 1 MiB and returned as utf-8 text.
    routes.push({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/skills\/([^/]+)\/file$/,
        handler: async (req, res, match) => {
            const skillName = decodeURIComponent(match![2]);
            if (RESERVED_SKILL_NAMES.has(skillName)) {
                return handleAPIError(res, badRequest(`Invalid skill name: ${skillName}`));
            }
            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;

            const url = new URL(req.url ?? '', 'http://localhost');
            const relPath = url.searchParams.get('path');
            if (!relPath) {
                return handleAPIError(res, badRequest('`path` query parameter is required'));
            }

            const skills = await loadSkillsForWorkspace(ws, dataDir, store, readOptions());
            const skill = skills.find(s => s.name === skillName);
            if (!skill || !skill.folderPath) {
                return handleAPIError(res, notFound('Skill'));
            }

            const skillDir = path.join(skill.folderPath, skillName);
            const absFilePath = path.resolve(skillDir, relPath);
            if (!isWithinDirectory(absFilePath, skillDir)) {
                return handleAPIError(res, badRequest('Invalid file path'));
            }

            try {
                if (!fs.existsSync(absFilePath)) {
                    return handleAPIError(res, notFound('File'));
                }
                const stat = fs.statSync(absFilePath);
                if (!stat.isFile()) {
                    return handleAPIError(res, badRequest('Not a file'));
                }
                if (stat.size > 1024 * 1024) {
                    return handleAPIError(res, badRequest('File too large (max 1 MiB)'));
                }
                const content = fs.readFileSync(absFilePath, 'utf-8');
                sendJSON(res, 200, { path: relPath, content, size: stat.size });
            } catch (err: any) {
                return handleAPIError(res, internalError(`Failed to read file: ${err.message}`));
            }
        },
    });

    // GET /api/workspaces/:id/skills/:name — Get single skill detail
    routes.push({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/skills\/([^/]+)$/,
        handler: async (_req, res, match) => {
            const skillName = decodeURIComponent(match![2]);

            // Reject route-collision names
            if (RESERVED_SKILL_NAMES.has(skillName)) {
                return handleAPIError(res, badRequest(`Invalid skill name: ${skillName}`));
            }

            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;

            if (path.basename(skillName) !== skillName) {
                return handleAPIError(res, badRequest('Invalid skill name'));
            }
            const skills = await loadSkillsForWorkspace(ws, dataDir, store, readOptions());
            const skill = skills.find(candidate => candidate.name === skillName);
            if (!skill) {
                return handleAPIError(res, notFound('Skill'));
            }
            skill.relativePath = skill.source === 'repo'
                ? path.join(DEFAULT_SKILLS_SETTINGS.installPath, skillName)
                : path.join(skill.folderPath ?? '', skillName);
            sendJSON(res, 200, { skill });
        },
    });

    // DELETE /api/workspaces/:id/skills/:name — Delete an installed skill
    routes.push({
        method: 'DELETE',
        pattern: /^\/api\/workspaces\/([^/]+)\/skills\/([^/]+)$/,
        handler: async (_req, res, match) => {
            const skillName = decodeURIComponent(match![2]);

            // Reject route-collision names
            if (RESERVED_SKILL_NAMES.has(skillName)) {
                return handleAPIError(res, badRequest(`Invalid skill name: ${skillName}`));
            }

            const ws = await resolveWorkspaceOrFail(store, match!, res);
            if (!ws) return;

            const installPath = getSkillsInstallPath(ws.rootPath);
            const { handleDelete } = createSkillRouteHandlers({ installPath, sourceRoot: ws.rootPath });
            await handleDelete(res, skillName);
            skillCache.delete(ws.id);
        },
    });
}
