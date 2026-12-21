/**
 * Skill Config Resolver
 *
 * Standalone function that resolves per-workspace skill configuration:
 * disabled skills (from workspace config + global preferences) and
 * skill directory paths (repo-local, global ~/.coc/skills, and extra).
 *
 * Extracted from CLITaskExecutor to keep the bridge as a thin facade.
 */

import { createHash, randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import {
    DEFAULT_SKILLS_SETTINGS,
    getBundledSkillsPath,
} from '@plusplusoneplusplus/forge';
import {
    resolvePathForHostFilesystem,
    resolveWorkspaceExecutionContext,
} from '@plusplusoneplusplus/coc-native';
import { getEffectiveEnDevExtraSkillFolders } from '../endev/endev-detector';
import { isRepoGroupWorkspaceId, resolveRepoGroupMembers } from '../workspaces/repo-group-workspace';
import { projectSkillsDir, sandboxProjectExtensions } from '../workspaces/project-extensions';
import { EFFECTIVE_SKILLS_MARKER } from '@plusplusoneplusplus/coc-agent-sdk';
import { resolveEffectiveSkills, type EffectiveSkillCandidate, type ShadowedSkillCandidate } from './effective-skills-resolver';

/** Conventional subfolders probed under a user-supplied skill container. */
export const SKILL_ROOT_SUBDIRS = ['.github/skills', 'skills'] as const;

/**
 * Return candidate skill roots in precedence order without checking existence.
 * The base directory stays first so folders that already are skill roots keep
 * their current behavior and win name collisions.
 */
export function expandSkillFolderCandidates(baseDir: string): string[] {
    return [baseDir, ...SKILL_ROOT_SUBDIRS.map(subdir => path.join(baseDir, subdir))];
}

/**
 * Enumerate default OneDrive/CloudStorage skill-folder candidates for a home
 * directory. Returns both supported candidate containers for every detected
 * root in stable priority order (`.github/skills` before `skills`); callers
 * are responsible for filtering to those that actually exist (existence is not
 * checked here so the result stays deterministic and cheap to test).
 *
 * Covers:
 *  - Windows-style OneDrive roots: `~/OneDrive`, `~/OneDrive - Microsoft`
 *  - macOS CloudStorage roots: `~/Library/CloudStorage/OneDrive-*`
 *    (dynamically named, e.g. `OneDrive-Personal`, `OneDrive-Microsoft`)
 */
/**
 * Options controlling default and globally-configured skill folder sources.
 * Sourced from the `skills` config namespace and plumbed in at the call site
 * (queue-executor-bridge). Kept optional so the resolver stays testable in
 * isolation and backward-compatible for callers that don't supply config.
 */
export interface SkillFolderOptions {
    /**
     * Configured global extra skill folders applied across all workspaces.
     * Read-only sources (never installed/deleted into). Absolute paths or
     * `~`-prefixed home paths; relative and malformed entries are skipped.
     */
    globalExtraFolders?: string[];
    /**
     * Auto-detect default skill folders (OneDrive/CloudStorage). Defaults to
     * true when undefined; pass `false` to skip all default auto-detection.
     */
    autoDetectDefaultFolders?: boolean;
}

export interface SkillConfigOptions extends SkillFolderOptions {
    /** Reject unreadable policy or configured sources rather than resolving a partial configuration. */
    strict?: boolean;
    /** In a sandbox snapshot, a user-configured extra folder must still exist. */
    requireExplicitSkillFolders?: boolean;
    /** Identify automatically discovered sources without changing explicit-source precedence. */
    onAutoDetectedSource?: (folder: string) => void;
    /** Report an auto-detected source that exists but cannot be inspected. */
    onUnavailableAutoDetectedSource?: (folder: string, error: unknown) => void;
    /** Resolve project, plugin and Global skills in project > plugin > Global order. */
    unifiedSkills?: boolean;
    /** Skill folders from enabled plugins. */
    pluginSkillDirectories?: string[];
    /** Whether the built-in Global skill plugin is enabled. Defaults to true. */
    globalEnabled?: boolean;
    /** A remote sandbox uses its origin's Global skills, not the host's. */
    forwardedGlobal?: { skillDirectory: string; disabledSkills: string[] };
    /** Include shadowed candidates for settings diagnostics. */
    includeShadowed?: boolean;
}

/** Bound a filesystem operation on an optional auto-detected source. */
export async function withAutoDetectedSourceTimeout<T>(operation: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            operation,
            new Promise<T>((_, reject) => {
                timer = setTimeout(() => reject(Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' })), 750);
            }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/**
 * Expand a leading `~` (home directory) in a folder path. `~` alone maps to the
 * home directory; `~/x` and `~\x` map beneath it. Any other value is returned
 * unchanged so absolute paths pass through untouched.
 */
export function expandHomePath(folder: string, homedir: string): string {
    if (folder === '~') return homedir;
    if (folder.startsWith('~/') || folder.startsWith('~\\')) {
        return path.join(homedir, folder.slice(2));
    }
    return folder;
}

export async function resolveDefaultOneDriveSkillDirs(
    homedir: string,
    onUnavailable?: (folder: string, error: unknown) => void,
): Promise<string[]> {
    const roots: string[] = [];

    // Windows-style fixed OneDrive roots.
    for (const variant of ['OneDrive', 'OneDrive - Microsoft']) {
        roots.push(path.join(homedir, variant));
    }

    // macOS CloudStorage OneDrive roots (dynamically named under Library/CloudStorage).
    const cloudStorageDir = path.join(homedir, 'Library', 'CloudStorage');
    try {
        const listing = fs.promises.readdir(cloudStorageDir, { withFileTypes: true });
        const entries = await (onUnavailable ? withAutoDetectedSourceTimeout(listing) : listing);
        for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
            if ((entry.isDirectory() || entry.isSymbolicLink()) && entry.name.startsWith('OneDrive')) {
                roots.push(path.join(cloudStorageDir, entry.name));
            }
        }
    } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) onUnavailable?.(cloudStorageDir, error);
        // A missing CloudStorage directory is normal on hosts without OneDrive.
    }

    const seen = new Set<string>();
    const candidates: string[] = [];
    for (const root of roots) {
        for (const subdir of SKILL_ROOT_SUBDIRS) {
            const candidate = path.normalize(path.join(root, subdir));
            const key = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
            if (seen.has(key)) continue;
            seen.add(key);
            candidates.push(candidate);
        }
    }
    return candidates;
}

/**
 * A repo-group member repo whose `.github/skills` folder the group inherits.
 * Only live members appear; stale ones (workspace removed / path missing)
 * contribute nothing.
 */
export interface RepoGroupMemberSkillRoot {
    /** Member repo workspace ID. */
    workspaceId: string;
    /** Member repo display name, for attributing the inherited folder. */
    name?: string;
    /** Member repo checkout root (the container, not the skill folder itself). */
    rootPath: string;
}

/**
 * Resolve the member repos a repo-group workspace inherits skill folders from.
 *
 * Returns an empty array for every non-group workspace, so callers can invoke
 * this unconditionally without changing existing behavior. Only
 * `<rootPath>/.github/skills` is ever inherited — the member root itself and
 * `<rootPath>/skills` are deliberately not probed, because a checkout root is
 * not a skill container.
 */
export async function resolveRepoGroupMemberSkillRoots(
    store: ProcessStore,
    dataDir: string | undefined,
    workspaceId: string | undefined,
    options?: { strict?: boolean },
): Promise<RepoGroupMemberSkillRoot[]> {
    if (!workspaceId || !isRepoGroupWorkspaceId(workspaceId)) return [];
    const effectiveDataDir = dataDir ?? path.join(os.homedir(), '.coc');
    try {
        const members = await resolveRepoGroupMembers(effectiveDataDir, store, workspaceId, options);
        return members
            .filter(m => !m.stale && typeof m.rootPath === 'string' && m.rootPath.length > 0)
            .map(m => ({ workspaceId: m.workspaceId, name: m.name, rootPath: m.rootPath as string }));
    } catch (error) {
        if (options?.strict) throw error;
        // Non-fatal: a group with an unreadable membership file inherits nothing.
        return [];
    }
}

const CLAUDE_PLUGIN_SUFFIX = '-claude-plugin';
const MAX_STAGED_SKILL_FOLDERS = 20;

/** Link (Unix) or copy (Windows, where scanners skip junctions) into a path that does not exist yet. */
async function linkOrCopy(target: string, link: string): Promise<void> {
    if (process.platform === 'win32') {
        await fs.promises.cp(target, link, { recursive: true });
        return;
    }
    await fs.promises.symlink(target, link, 'dir');
}

/** Content hash of skill folders; copies on Windows do not follow later edits, so the staged key must. */
async function hashSkillFolders(targets: readonly string[]): Promise<string> {
    const hash = createHash('sha256');
    const walk = async (dir: string, relative: string): Promise<void> => {
        const entries = (await fs.promises.readdir(dir, { withFileTypes: true }))
            .sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            const rel = `${relative}/${entry.name}`;
            if ((await fs.promises.stat(full)).isDirectory()) {
                hash.update(`d:${rel}\0`);
                await walk(full, rel);
            } else {
                hash.update(`f:${rel}\0`).update(await fs.promises.readFile(full)).update('\0');
            }
        }
    };
    for (const target of targets) await walk(target, target);
    return hash.digest('hex');
}

/**
 * Publish `build`'s result at `finalPath` unless it already exists. Built in a
 * temp sibling and renamed in, so a folder other turns may be reading is never
 * edited; losing the rename race means using the winner's identical folder.
 */
async function publishOnce(finalPath: string, build: (tempPath: string) => Promise<void>): Promise<void> {
    const exists = (target: string) => fs.promises.access(target).then(() => true, () => false);
    if (await exists(finalPath)) return;
    const tempPath = `${finalPath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    try {
        await build(tempPath);
        try {
            await fs.promises.rename(tempPath, finalPath);
        } catch (error) {
            if (!(await exists(finalPath))) throw error;
        }
    } finally {
        await fs.promises.rm(tempPath, { recursive: true, force: true });
    }
}

/**
 * Stage the winning skill of each name as one folder (a link per skill), keyed
 * by a hash of the winners so equal resolutions share it. A published folder is
 * never edited in place: concurrent turns with the same resolution reuse it. Providers read it
 * through the skill channel they support: Copilot as a skill directory, Codex
 * as an extra skill root, Claude as a plugin made from the project and Global
 * winners (enabled plugins already reach Claude natively). Staging also runs
 * when no skill is enabled: the marker is what hides disabled and shadowed
 * plugin skills from Claude. When staging fails this throws; falling back to
 * the original folders would expose the skills the staging exists to hide.
 */
async function stageEffectiveSkills(
    dataDir: string,
    winners: readonly EffectiveSkillCandidate[],
    shadowedPluginSkills: readonly string[],
): Promise<string> {
    const entries = winners.map(winner => ({
        name: winner.name,
        layer: winner.layer,
        target: path.dirname(winner.skillFilePath),
    }));
    const contentKey = process.platform === 'win32' ? await hashSkillFolders(entries.map(entry => entry.target)) : '';
    const hash = createHash('sha256')
        .update(JSON.stringify([entries.map(entry => [entry.name, entry.layer, entry.target]), shadowedPluginSkills, contentKey]))
        .digest('hex')
        .slice(0, 16);
    const root = path.join(dataDir, 'skills-effective');
    const stagedDir = path.join(root, hash);
    const claudeDir = path.join(root, `${hash}${CLAUDE_PLUGIN_SUFFIX}`);
    try {
        await fs.promises.mkdir(root, { recursive: true });
        const claudeEntries = entries.filter(entry => entry.layer !== 'plugin');
        if (claudeEntries.length > 0) {
            await publishOnce(claudeDir, async temp => {
                await fs.promises.mkdir(path.join(temp, '.claude-plugin'), { recursive: true });
                await fs.promises.mkdir(path.join(temp, 'skills'), { recursive: true });
                await fs.promises.writeFile(
                    path.join(temp, '.claude-plugin', 'plugin.json'),
                    JSON.stringify({ name: 'coc-skills', description: 'Project and Global skills selected by CoC', version: '1.0.0' }),
                );
                for (const { name, target } of claudeEntries) {
                    await linkOrCopy(target, path.join(temp, 'skills', name));
                }
            });
        }
        // The marker is written last, inside the temp folder, so a published folder is complete.
        await publishOnce(stagedDir, async temp => {
            await fs.promises.mkdir(temp, { recursive: true });
            for (const { name, target } of entries) {
                await linkOrCopy(target, path.join(temp, name));
            }
            await fs.promises.writeFile(
                path.join(temp, EFFECTIVE_SKILLS_MARKER),
                JSON.stringify({
                    version: 1,
                    ...(claudeEntries.length > 0 ? { claudePlugin: claudeDir } : {}),
                    ...(shadowedPluginSkills.length > 0 ? { shadowedPluginSkills } : {}),
                }),
            );
        });

        const now = new Date();
        await fs.promises.utimes(stagedDir, now, now).catch(() => undefined);
        await pruneStagedSkills(root, hash);
        return stagedDir;
    } catch (error) {
        throw new Error(
            `Cannot stage the effective skills in "${stagedDir}"; refusing to fall back to the unfiltered skill folders: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
}

/** Keep only the most recently used staged folders (and their Claude plugins). */
async function pruneStagedSkills(root: string, keep: string): Promise<void> {
    try {
        const dirs = await Promise.all((await fs.promises.readdir(root, { withFileTypes: true }))
            .filter(entry => entry.isDirectory() && !entry.name.includes(CLAUDE_PLUGIN_SUFFIX) && entry.name !== keep)
            .map(async entry => ({ name: entry.name, mtime: (await fs.promises.stat(path.join(root, entry.name))).mtimeMs })));
        dirs.sort((a, b) => b.mtime - a.mtime);
        for (const old of dirs.slice(MAX_STAGED_SKILL_FOLDERS - 1)) {
            await fs.promises.rm(path.join(root, old.name), { recursive: true, force: true });
            await fs.promises.rm(path.join(root, `${old.name}${CLAUDE_PLUGIN_SUFFIX}`), { recursive: true, force: true });
            await fs.promises.rm(path.join(root, `${old.name}${CLAUDE_PLUGIN_SUFFIX}-mirrors`), { recursive: true, force: true });
        }
    } catch {
        // Cleanup is best effort.
    }
}

export async function resolveSkillConfig(
    store: ProcessStore,
    dataDir: string | undefined,
    workspaceId: string | undefined,
    workingDirectory: string | undefined,
    options?: SkillConfigOptions,
): Promise<{ skillDirectories?: string[]; disabledSkills?: string[]; shadowed?: ShadowedSkillCandidate[] }> {
    let disabledSkills: string[] | undefined;
    let extraSkillFolders: string[] | undefined;

    if (workspaceId) {
        try {
            const workspaces = await store.getWorkspaces();
            const ws = workspaces.find(w => w.id === workspaceId);
            if (options?.strict && (!ws || (ws.virtual && !isRepoGroupWorkspaceId(workspaceId))
                || (workingDirectory && ws.rootPath !== workingDirectory))) {
                throw new Error('Skill execution workspace is unavailable or changed.');
            }
            if (ws?.disabledSkills && ws.disabledSkills.length > 0) {
                disabledSkills = [...ws.disabledSkills];
            }
            if (ws) {
                const effectiveExtraSkillFolders = await getEffectiveEnDevExtraSkillFolders(dataDir, ws);
                if (effectiveExtraSkillFolders.length > 0) {
                    extraSkillFolders = effectiveExtraSkillFolders;
                }
            }
        } catch (error) {
            if (options?.strict) throw error;
            // Non-fatal: continue without workspace config
        }
    }

    if (options?.forwardedGlobal) {
        disabledSkills = [...new Set([...(disabledSkills ?? []), ...options.forwardedGlobal.disabledSkills])];
    } else if (dataDir) {
        try {
            const prefsPath = path.join(dataDir, 'preferences.json');
            const prefsExists = await fs.promises.access(prefsPath).then(() => true).catch(error => {
                if (options?.strict && error.code !== 'ENOENT') throw error;
                return false;
            });
            if (prefsExists) {
                const prefs = JSON.parse(await fs.promises.readFile(prefsPath, 'utf-8'));
                const globalDisabled: string[] = prefs?.globalDisabledSkills;
                if (options?.strict && (prefs === null || typeof prefs !== 'object' || Array.isArray(prefs)
                    || (globalDisabled !== undefined
                        && (!Array.isArray(globalDisabled) || globalDisabled.some(name => typeof name !== 'string'))))) {
                    throw new Error('Invalid global disabled skill configuration.');
                }
                if (Array.isArray(globalDisabled) && globalDisabled.length > 0) {
                    disabledSkills = [...new Set([...(disabledSkills ?? []), ...globalDisabled])];
                }
            }
        } catch (error) {
            if (options?.strict) throw error;
            // Non-fatal
        }
    }

    const dirs: string[] = [];
    const projectDirs: string[] = [];
    const globalDirs: string[] = [];
    const root = workingDirectory;

    async function tryAddSkillDirectory(
        hostPath: string,
        unifiedLayer: 'project' | 'global' = 'global',
        autoDetected = false,
        required = false,
    ): Promise<void> {
        try {
            if (options?.strict) {
                const stat = fs.promises.stat(hostPath);
                if (!(await (autoDetected ? withAutoDetectedSourceTimeout(stat) : stat)).isDirectory()) throw new Error('Skill source is not a directory.');
            } else if (!await fs.promises.access(hostPath).then(() => true).catch(() => false)) {
                return;
            }
        } catch (error) {
            if (autoDetected && options?.onUnavailableAutoDetectedSource) {
                if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
                    options.onUnavailableAutoDetectedSource(hostPath, error);
                }
                return;
            }
            if (required && options?.strict) {
                throw new Error(`Cannot read configured skill source "${hostPath}": ${error instanceof Error ? error.message : String(error)}`);
            }
            if (options?.strict && !(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
            return;
        }

        if (autoDetected && !dirs.includes(hostPath)) options?.onAutoDetectedSource?.(hostPath);
        dirs.push(hostPath);
        if (unifiedLayer === 'project') projectDirs.push(hostPath);
        else globalDirs.push(hostPath);
    }

    // Repo-group members inherit each live member's `.github/skills`, taking the
    // slot the (empty, virtual) group root's repo-local folder would occupy.
    for (const member of await resolveRepoGroupMemberSkillRoots(store, dataDir, workspaceId, options)) {
        try {
            const hostMemberSkillsDir = resolvePathForHostFilesystem(member.rootPath, [DEFAULT_SKILLS_SETTINGS.installPath]);
            await tryAddSkillDirectory(hostMemberSkillsDir, 'project');
        } catch (error) {
            if (options?.strict) throw error;
            // Non-fatal: skip a member whose path cannot be translated for this session.
        }
    }

    if (root) {
        try {
            const hostSkillsDir = resolvePathForHostFilesystem(root, [DEFAULT_SKILLS_SETTINGS.installPath]);
            await tryAddSkillDirectory(hostSkillsDir, 'project');
        } catch (error) {
            if (options?.strict) throw error;
            // Non-fatal: skip repo-local skills when path translation fails (e.g. Linux path on Windows without WSL)
        }
    }

    // The project's own skills: a project chat that runs in a member folder
    // reads them from the project root, a sandbox thread through its project.
    if (workspaceId && isRepoGroupWorkspaceId(workspaceId)) {
        const ws = (await store.getWorkspaces().catch(() => [])).find(w => w.id === workspaceId);
        if (ws?.rootPath && ws.rootPath !== root) await tryAddSkillDirectory(projectSkillsDir(ws.rootPath), 'project');
    } else {
        const project = await sandboxProjectExtensions(store, dataDir, workspaceId).catch(() => undefined);
        if (project?.skillsDir) await tryAddSkillDirectory(project.skillsDir, 'project');
        if (project?.skillsOff.length) disabledSkills = [...new Set([...(disabledSkills ?? []), ...project.skillsOff])];
    }

    if (options?.forwardedGlobal) {
        await tryAddSkillDirectory(options.forwardedGlobal.skillDirectory, 'global');
    } else if (dataDir) {
        const globalSkillsDir = path.join(dataDir, 'skills');
        await tryAddSkillDirectory(globalSkillsDir, 'global');
    }

    const homedir = os.homedir();

    // Configured global extra skill folders (read-only, apply across all
    // workspaces). Ordered before per-workspace and auto-detected folders.
    // Absolute or `~`-prefixed; relative/malformed entries skip.
    if (!options?.forwardedGlobal && Array.isArray(options?.globalExtraFolders)) {
        for (const folder of options.globalExtraFolders) {
            if (typeof folder !== 'string' || folder.trim().length === 0) {
                continue;
            }
            try {
                const expanded = expandHomePath(folder, homedir);
                const isAbsoluteOrWsl = path.isAbsolute(expanded)
                    || resolveWorkspaceExecutionContext(expanded).kind === 'wsl';
                if (!isAbsoluteOrWsl) {
                    continue; // global folders must be absolute (no repo root to anchor to)
                }
                const hostPath = resolvePathForHostFilesystem(expanded);
                for (const [index, candidate] of expandSkillFolderCandidates(hostPath).entries()) {
                    await tryAddSkillDirectory(candidate, 'global', false, index === 0 && options?.requireExplicitSkillFolders === true);
                }
            } catch (error) {
                if (options?.strict) throw error;
                // Non-fatal: skip global extra folders when path translation fails
            }
        }
    }

    if (extraSkillFolders) {
        for (const folder of extraSkillFolders) {
            try {
                const hostPath = (path.isAbsolute(folder) || resolveWorkspaceExecutionContext(folder).kind === 'wsl')
                    ? resolvePathForHostFilesystem(folder)
                    : (root ? resolvePathForHostFilesystem(root, [folder]) : null);
                if (hostPath) {
                    for (const candidate of expandSkillFolderCandidates(hostPath)) {
                        await tryAddSkillDirectory(candidate, 'project');
                    }
                }
            } catch (error) {
                if (options?.strict) throw error;
                // Non-fatal: skip extra skill folders when path translation fails
            }
        }
    }

    // Default OneDrive skill directories have lower precedence than explicit
    // global and per-workspace folders, and are omitted when auto-detection is
    // disabled.
    if (!options?.forwardedGlobal && options?.autoDetectDefaultFolders !== false) {
        for (const oneDriveSkillsDir of await resolveDefaultOneDriveSkillDirs(homedir, options?.onUnavailableAutoDetectedSource)) {
            await tryAddSkillDirectory(oneDriveSkillsDir, 'global', true);
        }
    }

    // Bundled skills (lowest priority — shipped with forge)
    if (!options?.forwardedGlobal) {
        const bundledDir = getBundledSkillsPath();
        try {
            if (await fs.promises.access(bundledDir).then(() => true).catch(() => false)) {
                dirs.push(bundledDir);
                globalDirs.push(bundledDir);
            }
        } catch {
            // Non-fatal
        }
    }

    if (options?.unifiedSkills) {
        const pluginDirs = (options.pluginSkillDirectories ?? []).filter((dir, index, all) =>
            dir.length > 0 && all.indexOf(dir) === index,
        );
        const effectiveGlobalDirs = options.globalEnabled === false ? [] : globalDirs;
        const unifiedDirs = [...projectDirs, ...pluginDirs, ...effectiveGlobalDirs]
            .filter((dir, index, all) => all.indexOf(dir) === index);
        const candidates: EffectiveSkillCandidate[] = [];
        const visitedDirectories = new Set<string>();

        async function addCandidates(dir: string, layer: 'project' | 'plugin' | 'global', source: string): Promise<void> {
            if (visitedDirectories.has(dir)) return;
            visitedDirectories.add(dir);
            try {
                if (await fs.promises.stat(path.join(dir, 'SKILL.md')).then(stat => stat.isFile()).catch(() => false)) {
                    candidates.push({ name: path.basename(dir), skillFilePath: path.join(dir, 'SKILL.md'), layer, source });
                    return;
                }
                const entries = await fs.promises.readdir(dir, { withFileTypes: true });
                for (const entry of entries) {
                    if (!entry.isDirectory()) continue;
                    const skillFilePath = path.join(dir, entry.name, 'SKILL.md');
                    if (await fs.promises.access(skillFilePath).then(() => true).catch(() => false)) {
                        candidates.push({ name: entry.name, skillFilePath, layer, source });
                    }
                }
            } catch {
                // Missing or unreadable skill roots contribute no candidates.
            }
        }

        for (const dir of projectDirs) await addCandidates(dir, 'project', dir);
        for (const dir of pluginDirs) await addCandidates(dir, 'plugin', dir);
        for (const dir of effectiveGlobalDirs) await addCandidates(dir, 'global', dir);

        const disabled = new Set(disabledSkills ?? []);
        const resolution = resolveEffectiveSkills(candidates);
        const shadowed = resolution.shadowed;
        const winners = resolution.effective.filter(winner => !disabled.has(winner.name));
        // Plugin skills that lost a name or are disabled stay inside their plugin, which Claude loads whole.
        const shadowedPluginSkills = [...resolution.shadowed, ...candidates]
            .filter(candidate => candidate.layer === 'plugin' && (disabled.has(candidate.name)
                || resolution.shadowed.some(shadowed => shadowed.skillFilePath === candidate.skillFilePath)))
            .map(candidate => path.dirname(candidate.skillFilePath))
            .filter((dir, index, all) => all.indexOf(dir) === index);
        // Providers differ: Copilot treats `disabledSkills` as a name deny-list
        // (which would also hide a collision's winner), and Claude and Codex
        // ignore it. So every provider gets a folder of only the enabled winners.
        if (candidates.length > 0) {
            const staged = await stageEffectiveSkills(dataDir ?? process.env.COC_DATA_DIR ?? path.join(homedir, '.coc'), winners, shadowedPluginSkills);
            return {
                skillDirectories: [staged],
                disabledSkills,
                ...(options?.includeShadowed ? { shadowed } : {}),
            };
        }

        return {
            skillDirectories: unifiedDirs.length > 0 ? unifiedDirs : undefined,
            disabledSkills,
            ...(options?.includeShadowed ? { shadowed } : {}),
        };
    }

    return {
        skillDirectories: dirs.length > 0 ? dirs : undefined,
        disabledSkills,
    };
}

/**
 * A single directory in the agent's effective skill search order, annotated for
 * diagnostic display. Unlike {@link resolveSkillConfig} — which drops any
 * directory that does not exist — this enumeration keeps declared-but-missing
 * sources so the UI can explain what the agent will (and will not) use.
 */
export interface EffectiveSkillPathEntry {
    /** Where the path comes from; drives the UI source badge. */
    source: 'repo' | 'repo-group-member' | 'managed-global' | 'auto-detected' | 'configured' | 'repo-extra' | 'bundled';
    /** Whether the path applies globally or only to a specific workspace. */
    scope: 'global' | 'workspace';
    /** Availability of the path; drives the UI status badge. */
    status: 'available' | 'no-skills' | 'missing' | 'skipped';
    /** Absolute host-filesystem path (or the raw configured value when skipped). */
    path: string;
    /** Installed skill count found in the directory (present only when it exists). */
    skillCount?: number;
    /** Optional human-readable note (e.g. why a declared folder was skipped). */
    note?: string;
    /** The configured extra-folder value the path comes from (`configured` / `repo-extra` only). */
    configured?: string;
    /** Member repo workspace id the path was inherited from (`repo-group-member` only). */
    sourceRepoId?: string;
    /** Member repo display name the path was inherited from (`repo-group-member` only). */
    sourceRepoName?: string;
}

/** Inputs for {@link resolveEffectiveSkillPaths}. */
export interface ResolveEffectiveSkillPathsArgs {
    /** CoC data directory (`~/.coc`); managed global skills live at `<dataDir>/skills`. */
    dataDir?: string;
    /** Home directory used for OneDrive/CloudStorage detection. Defaults to `os.homedir()`. */
    homedir?: string;
    /**
     * Live repo-group members whose `.github/skills` the workspace inherits, in
     * group member order. Callers resolve these with
     * {@link resolveRepoGroupMemberSkillRoots}; non-group workspaces pass nothing.
     */
    repoGroupMembers?: RepoGroupMemberSkillRoot[];
    /** Active workspace root; when set, repo-local + per-repo extra folders are included (scope: workspace). */
    workspaceRootPath?: string;
    /** Per-repo extra skill folders for the active workspace (already resolved from workspace config). */
    extraSkillFolders?: string[];
    /** Configured global extra skill folders (`skills.globalExtraFolders`). */
    globalExtraFolders?: string[];
    /** Whether OneDrive/CloudStorage auto-detection is enabled. Defaults to true. */
    autoDetectDefaultFolders?: boolean;
}

/** Count installed skills (subdirectories containing SKILL.md) in a directory. */
async function countInstalledSkills(dir: string): Promise<number> {
    try {
        const entries = await fs.promises.readdir(dir, { withFileTypes: true });
        let count = 0;
        for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            const hasSkillMd = await fs.promises
                .access(path.join(dir, entry.name, 'SKILL.md'))
                .then(() => true)
                .catch(() => false);
            if (hasSkillMd) count++;
        }
        return count;
    } catch {
        return 0;
    }
}

/**
 * Probe a declared skill directory on the host filesystem and classify it as
 * available/no-skills/missing with a skill count.
 */
async function describeSkillDir(
    hostPath: string,
    source: EffectiveSkillPathEntry['source'],
    scope: EffectiveSkillPathEntry['scope'],
): Promise<EffectiveSkillPathEntry> {
    const exists = await fs.promises.access(hostPath).then(() => true).catch(() => false);
    if (!exists) {
        return { source, scope, status: 'missing', path: hostPath };
    }
    const skillCount = await countInstalledSkills(hostPath);
    return {
        source,
        scope,
        status: skillCount > 0 ? 'available' : 'no-skills',
        path: hostPath,
        skillCount,
    };
}

/**
 * Describe the existing candidate roots under a manually supplied folder.
 * Missing nested conventions stay silent. If a populated candidate exists,
 * empty container candidates are omitted; when no candidate exists, only the
 * base missing entry is retained.
 */
async function describeSkillFolderCandidates(
    baseHostPath: string,
    source: EffectiveSkillPathEntry['source'],
    scope: EffectiveSkillPathEntry['scope'],
): Promise<EffectiveSkillPathEntry[]> {
    const described = await Promise.all(
        expandSkillFolderCandidates(baseHostPath).map(candidate => describeSkillDir(candidate, source, scope)),
    );
    const existing = described.filter(entry => entry.status !== 'missing');
    const available = existing.filter(entry => entry.status === 'available');
    if (available.length > 0) {
        return available;
    }
    return existing.length > 0 ? existing : [described[0]];
}

/**
 * Enumerate the agent's effective skill search order as structured diagnostic
 * data, in priority order:
 *
 *   repo-group members → repo-local → managed global → configured global extra → per-repo extra →
 *   auto-detected OneDrive/CloudStorage → bundled
 *
 * Global-scoped sources are always included; workspace-scoped sources
 * (repo-local, per-repo extra) are included only when `workspaceRootPath` is
 * supplied — so the global Config tab can render global-only paths and repo
 * settings can render workspace-specific paths. Auto-detected OneDrive folders
 * are surfaced only when they actually exist, keeping the diagnostic view from
 * being flooded with missing default paths (AC #7).
 */
export async function resolveEffectiveSkillPaths(
    args: ResolveEffectiveSkillPathsArgs,
): Promise<EffectiveSkillPathEntry[]> {
    const homedir = args.homedir ?? os.homedir();
    const entries: EffectiveSkillPathEntry[] = [];

    // 0. Repo-group member `.github/skills` (workspace-scoped). These take the
    // slot the group's own (virtual, empty) repo-local folder would occupy, so
    // this ordering matches resolveSkillConfig.
    for (const member of args.repoGroupMembers ?? []) {
        try {
            const hostPath = resolvePathForHostFilesystem(member.rootPath, [DEFAULT_SKILLS_SETTINGS.installPath]);
            entries.push({
                ...(await describeSkillDir(hostPath, 'repo-group-member', 'workspace')),
                sourceRepoId: member.workspaceId,
                ...(member.name ? { sourceRepoName: member.name } : {}),
            });
        } catch {
            // Non-fatal: skip a member whose path cannot be translated.
        }
    }

    // 1. Repo-local .github/skills (workspace-scoped).
    if (args.workspaceRootPath) {
        try {
            const hostPath = resolvePathForHostFilesystem(args.workspaceRootPath, [DEFAULT_SKILLS_SETTINGS.installPath]);
            entries.push(await describeSkillDir(hostPath, 'repo', 'workspace'));
        } catch {
            // Non-fatal: skip repo-local when path translation fails.
        }
    }

    // 2. Managed global ~/.coc/skills (global-scoped).
    if (args.dataDir) {
        const hostPath = path.join(args.dataDir, 'skills');
        entries.push(await describeSkillDir(hostPath, 'managed-global', 'global'));
    }

    // 3. Configured global extra folders (global-scoped, read-only).
    if (Array.isArray(args.globalExtraFolders)) {
        for (const folder of args.globalExtraFolders) {
            if (typeof folder !== 'string' || folder.trim().length === 0) continue;
            const expanded = expandHomePath(folder, homedir);
            const isAbsoluteOrWsl = path.isAbsolute(expanded)
                || resolveWorkspaceExecutionContext(expanded).kind === 'wsl';
            if (!isAbsoluteOrWsl) {
                entries.push({
                    source: 'configured',
                    scope: 'global',
                    status: 'skipped',
                    path: folder,
                    configured: folder,
                    note: 'Global extra folders must be absolute paths',
                });
                continue;
            }
            try {
                const hostPath = resolvePathForHostFilesystem(expanded);
                entries.push(...(await describeSkillFolderCandidates(hostPath, 'configured', 'global')).map(e => ({ ...e, configured: folder })));
            } catch {
                entries.push({ source: 'configured', scope: 'global', status: 'skipped', path: folder, configured: folder, note: 'Path could not be resolved' });
            }
        }
    }

    // 4. Per-repo extra folders (workspace-scoped).
    if (args.workspaceRootPath && Array.isArray(args.extraSkillFolders)) {
        for (const folder of args.extraSkillFolders) {
            if (typeof folder !== 'string' || folder.trim().length === 0) continue;
            try {
                const isAbsoluteOrWsl = path.isAbsolute(folder)
                    || resolveWorkspaceExecutionContext(folder).kind === 'wsl';
                const hostPath = isAbsoluteOrWsl
                    ? resolvePathForHostFilesystem(folder)
                    : resolvePathForHostFilesystem(args.workspaceRootPath, [folder]);
                entries.push(...(await describeSkillFolderCandidates(hostPath, 'repo-extra', 'workspace')).map(e => ({ ...e, configured: folder })));
            } catch {
                entries.push({ source: 'repo-extra', scope: 'workspace', status: 'skipped', path: folder, configured: folder, note: 'Path could not be resolved' });
            }
        }
    }

    // 5. Auto-detected OneDrive/CloudStorage. Report every existing supported
    // container. If a detected root has neither convention, report one skipped
    // entry at the higher-priority conventional path.
    if (args.autoDetectDefaultFolders !== false) {
        const candidates = await resolveDefaultOneDriveSkillDirs(homedir);
        for (let i = 0; i < candidates.length; i += SKILL_ROOT_SUBDIRS.length) {
            const rootCandidates = candidates.slice(i, i + SKILL_ROOT_SUBDIRS.length);
            const root = path.dirname(rootCandidates[rootCandidates.length - 1]);
            const existing: EffectiveSkillPathEntry[] = [];
            for (const candidate of rootCandidates) {
                const described = await describeSkillDir(candidate, 'auto-detected', 'global');
                if (described.status !== 'missing') existing.push(described);
            }
            if (existing.length > 0) {
                entries.push(...existing);
            } else if (await fs.promises.access(root).then(() => true).catch(() => false)) {
                entries.push({
                    source: 'auto-detected',
                    scope: 'global',
                    status: 'skipped',
                    path: rootCandidates[0],
                    note: 'OneDrive root exists but has neither .github/skills nor skills folder',
                });
            }
        }
    }

    // 6. Bundled skills (global-scoped, lowest priority).
    try {
        const bundledDir = getBundledSkillsPath();
        entries.push(await describeSkillDir(bundledDir, 'bundled', 'global'));
    } catch {
        // Non-fatal
    }

    return entries;
}
