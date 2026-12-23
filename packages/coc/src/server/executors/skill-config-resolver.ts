/**
 * Skill Config Resolver
 *
 * Resolves per-workspace skill configuration: disabled skills (from workspace
 * config + global preferences) and skill directory paths (repo-local, global
 * ~/.coc/skills, and extra). The folder walks, the effective-skills staging and
 * the skill path diagnostics run natively (coc-native `executor-prompts`); this
 * module reads the stores and decides which folders are sources.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { getBundledSkillsPath } from '@plusplusoneplusplus/forge';
import {
    DEFAULT_SKILLS_SETTINGS,
    describeEffectiveSkillPaths,
    expandHomePath,
    expandSkillFolderCandidates,
    listOneDriveCloudStorageRoots,
    oneDriveCloudStorageDir,
    oneDriveSkillCandidates,
    resolvePathForHostFilesystem,
    resolveUnifiedSkills,
    resolveWorkspaceExecutionContext,
    type EffectiveSkillPathEntry,
    type ShadowedSkillCandidate,
} from '@plusplusoneplusplus/coc-native';
import { getEffectiveEnDevExtraSkillFolders } from '../endev/endev-detector';
import { isRepoGroupWorkspaceId, resolveRepoGroupMembers } from '../workspaces/repo-group-workspace';
import { projectSkillsDir, sandboxProjectExtensions } from '../workspaces/project-extensions';

// The skills routes still import these from here.
export { expandHomePath, expandSkillFolderCandidates, type EffectiveSkillPathEntry };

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
 * Default OneDrive/CloudStorage skill-folder candidates for a home directory:
 * both conventional containers of `~/OneDrive`, `~/OneDrive - Microsoft` and
 * each `~/Library/CloudStorage/OneDrive*` root, `.github/skills` before
 * `skills`. Existence is not checked. With `onUnavailable`, listing the
 * CloudStorage folder is bounded and a failure other than a missing folder
 * is reported.
 */
export async function resolveDefaultOneDriveSkillDirs(
    homedir: string,
    onUnavailable?: (folder: string, error: unknown) => void,
): Promise<string[]> {
    const cloudStorageDir = oneDriveCloudStorageDir(homedir);
    let roots: string[] = [];
    try {
        const listing = listOneDriveCloudStorageRoots(cloudStorageDir);
        roots = await (onUnavailable ? withAutoDetectedSourceTimeout(listing) : listing);
    } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) onUnavailable?.(cloudStorageDir, error);
        // A missing CloudStorage directory is normal on hosts without OneDrive.
    }
    return oneDriveSkillCandidates(homedir, roots);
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
        // Providers differ: Copilot treats `disabledSkills` as a name deny-list
        // (which would also hide a collision's winner), and Claude and Codex
        // ignore it. So every provider gets a staged folder of only the enabled
        // winners whenever any layer holds a skill.
        const { staged, shadowed } = await resolveUnifiedSkills({
            dataDir: dataDir ?? process.env.COC_DATA_DIR ?? path.join(homedir, '.coc'),
            projectDirs,
            pluginDirs,
            globalDirs: effectiveGlobalDirs,
            disabledSkills: disabledSkills ?? [],
        });
        return {
            skillDirectories: staged ? [staged] : (unifiedDirs.length > 0 ? unifiedDirs : undefined),
            disabledSkills,
            ...(options?.includeShadowed ? { shadowed } : {}),
        };
    }

    return {
        skillDirectories: dirs.length > 0 ? dirs : undefined,
        disabledSkills,
    };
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
    let bundledDir: string | undefined;
    try {
        bundledDir = getBundledSkillsPath();
    } catch {
        // Non-fatal: no bundled entry.
    }
    return describeEffectiveSkillPaths({
        dataDir: args.dataDir,
        homedir: args.homedir ?? os.homedir(),
        repoGroupMembers: args.repoGroupMembers,
        workspaceRootPath: args.workspaceRootPath,
        extraSkillFolders: args.extraSkillFolders,
        globalExtraFolders: args.globalExtraFolders,
        autoDetectDefaultFolders: args.autoDetectDefaultFolders,
        bundledDir,
    });
}
