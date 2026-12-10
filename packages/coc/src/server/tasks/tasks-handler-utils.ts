/**
 * Tasks REST API Handler — shared helpers and constants.
 */

import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { scanDocumentsRecursively, scanFoldersRecursively, groupTaskDocuments } from '@plusplusoneplusplus/forge';
import { isWithinDirectory } from '@plusplusoneplusplus/coc-agent-sdk/platform';
import { getWslUncRoot } from '@plusplusoneplusplus/coc-agent-sdk/platform/path-utils';
import type { ProcessStore, TasksViewerSettings, TaskFolder } from '@plusplusoneplusplus/forge';
import { getRepoDataPath } from '../paths';
import { isRepoGroupWorkspaceId, resolveRepoGroupMembers } from '../workspaces/repo-group-workspace';

/**
 * Directories outside the workspace that are trusted for **read-only** access.
 * Writes to these directories are always denied.
 */
export const TRUSTED_READ_ONLY_DIRS: string[] = [
    path.join(os.homedir(), '.copilot'),
    // The OS temp directory holds tool-output and other transient files the
    // dashboard needs to read back (e.g. copilot-tool-output-*.txt).
    os.tmpdir(),
];

/** Return true when `target` is inside any of the trusted read-only directories or the server data directory. */
export function isWithinTrustedReadOnlyDir(target: string, dataDir?: string): boolean {
    return (
        TRUSTED_READ_ONLY_DIRS.some(dir => isWithinDirectory(target, dir)) ||
        !!(dataDir && isWithinDirectory(target, dataDir))
    );
}

/**
 * Resolve a requested file path against a workspace root for read access.
 *
 * Relative paths anchor at the workspace root. Absolute paths resolve as-is,
 * except on Windows: a WSL workspace (root `\\wsl$\<distro>\...`) is also
 * addressed by the plain Linux paths its agents emit (`/home/u/repo/foo.ts`),
 * which `path.resolve` would otherwise turn into a bogus drive-relative path.
 * Those are re-rooted at the workspace's UNC share so they point at the file
 * the user clicked.
 *
 * `isWindows` is injected so the behavior is testable on any host.
 */
export function resolveRequestedFilePath(
    filePath: string,
    wsRoot: string,
    isWindows: boolean = process.platform === 'win32',
): string {
    const p = isWindows ? path.win32 : path.posix;
    if (!p.isAbsolute(filePath)) {
        return p.resolve(wsRoot, filePath);
    }
    if (isWindows && filePath.startsWith('/') && !filePath.startsWith('//')) {
        const wslRoot = getWslUncRoot(wsRoot);
        if (wslRoot) {
            return p.resolve(`${wslRoot}${filePath}`);
        }
    }
    return p.resolve(filePath);
}

export interface RepoGroupReadRoot {
    workspaceId: string;
    rootPath: string;
}

/** Probe in member order, but authorize and attribute each path to its containing member. */
export function resolveRepoGroupRelativeFileTargets(
    filePath: string,
    roots: readonly RepoGroupReadRoot[],
    isWindows: boolean = process.platform === 'win32',
): { member: RepoGroupReadRoot; path: string }[] {
    const owners = [...roots].sort((a, b) => b.rootPath.length - a.rootPath.length);
    return roots.flatMap(root => {
        const candidatePath = resolveRequestedFilePath(filePath, root.rootPath, isWindows);
        const member = owners.find(owner => isWithinDirectory(candidatePath, owner.rootPath));
        return member ? [{ member, path: candidatePath }] : [];
    });
}

/**
 * Resolve the ordered live member roots that a repo-group read may access.
 * Non-group workspaces and stale members contribute no roots.
 */
export async function resolveRepoGroupReadRoots(
    dataDir: string,
    store: ProcessStore,
    workspaceId: string,
): Promise<RepoGroupReadRoot[]> {
    if (!isRepoGroupWorkspaceId(workspaceId)) {
        return [];
    }

    const members = await resolveRepoGroupMembers(dataDir, store, workspaceId);
    return members.flatMap(member => (
        !member.stale && member.rootPath
            ? [{ workspaceId: member.workspaceId, rootPath: path.resolve(member.rootPath) }]
            : []
    ));
}

// ============================================================================
// Default Settings
// ============================================================================

export const DEFAULT_SETTINGS: TasksViewerSettings = {
    enabled: true,
    folderPath: '.vscode/tasks',
    showArchived: false,
    showFuture: false,
    sortBy: 'name',
    groupRelatedDocuments: true,
    discovery: {
        enabled: false,
        defaultScope: {
            includeSourceFiles: true,
            includeDocs: true,
            includeConfigFiles: false,
            includeGitHistory: false,
            maxCommits: 50,
        },
        showRelatedInTree: true,
        groupByCategory: true,
    },
};

// ============================================================================
// Archive Folder Helper
// ============================================================================

/**
 * Build a TaskFolder node for the archive/ subfolder so it appears
 * as a navigable folder in the SPA's Miller columns.
 * Files inside get relativePath prefixed with 'archive/'.
 */
export async function buildArchiveFolderNode(archiveDir: string): Promise<TaskFolder> {
    const docs = await scanDocumentsRecursively(archiveDir, 'archive', true);
    const { groups, singles } = groupTaskDocuments(docs);

    const archiveNode: TaskFolder = {
        name: 'archive',
        folderPath: archiveDir,
        relativePath: 'archive',
        isArchived: true,
        children: [],
        tasks: [],
        documentGroups: groups,
        singleDocuments: singles,
    };

    // Scan sub-folders inside archive
    const folderMap = new Map<string, TaskFolder>();
    folderMap.set('archive', archiveNode);
    await scanFoldersRecursively(archiveDir, 'archive', true, folderMap, archiveNode);

    return archiveNode;
}

// ============================================================================
// Multi-Folder Merge Helper
// ============================================================================

/**
 * Merge multiple TaskFolder trees under a synthetic virtual root.
 * Each folder becomes a top-level child with its label used as the name.
 * Single-folder case should NOT use this — return the folder directly.
 */
export function mergeTaskFoldersAsVirtualRoot(
    folders: { folder: TaskFolder; label: string }[],
): TaskFolder {
    return {
        name: 'Tasks',
        folderPath: '',
        relativePath: '',
        isArchived: false,
        children: folders.map(({ folder, label }) => ({
            ...folder,
            name: label,
        })),
        tasks: [],
        documentGroups: [],
        singleDocuments: [],
    };
}

// ============================================================================
// Tasks Settings Persistence
// ============================================================================

export interface TasksSettings {
    folderPaths: string[];
    /** True when the settings were read from an existing file on disk. */
    persisted?: boolean;
}

const TASKS_SETTINGS_FILE = 'tasks-settings.json';

function parseTasksSettings(raw: string): TasksSettings | undefined {
    try {
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.folderPaths)
            && parsed.folderPaths.every((folderPath: unknown) => typeof folderPath === 'string')) {
            return { folderPaths: parsed.folderPaths, persisted: true };
        }
    } catch {
        // Invalid settings use the same empty fallback as a missing file.
    }
    return undefined;
}

/**
 * Read per-workspace tasks settings (folderPaths).
 * Returns default (empty folderPaths) if file doesn't exist.
 * `persisted` is true when the result was read from an existing settings file.
 */
export async function readTasksSettings(dataDir: string, workspaceId: string): Promise<TasksSettings> {
    const filePath = getRepoDataPath(dataDir, workspaceId, TASKS_SETTINGS_FILE);
    try {
        const raw = await fs.promises.readFile(filePath, 'utf-8');
        return parseTasksSettings(raw) ?? { folderPaths: [], persisted: false };
    } catch { /* file doesn't exist or invalid — return default */ }
    return { folderPaths: [], persisted: false };
}

/**
 * Synchronous settings read for request-time root resolution. Notes root
 * resolution is synchronous, so this keeps task settings as the single source
 * of truth without caching or copying folder paths into Notes preferences.
 */
export function readTasksSettingsSync(dataDir: string, workspaceId: string): TasksSettings {
    const filePath = getRepoDataPath(dataDir, workspaceId, TASKS_SETTINGS_FILE);
    try {
        return parseTasksSettings(fs.readFileSync(filePath, 'utf-8')) ?? { folderPaths: [], persisted: false };
    } catch {
        return { folderPaths: [], persisted: false };
    }
}

/**
 * Write per-workspace tasks settings.
 */
export async function writeTasksSettings(dataDir: string, workspaceId: string, settings: TasksSettings): Promise<void> {
    const filePath = getRepoDataPath(dataDir, workspaceId, TASKS_SETTINGS_FILE);
    const dir = path.dirname(filePath);
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(filePath, JSON.stringify(settings, null, 2), 'utf-8');
}

// ============================================================================
// Path Security Helper
// ============================================================================

/**
 * Resolve a user-supplied path against a tasks folder and validate
 * that the result is inside (or equal to) the tasks folder.
 * Returns the resolved absolute path, or null if the check fails.
 */
export function resolveAndValidatePath(tasksFolder: string, userPath: string): string | null {
    const resolved = path.resolve(tasksFolder, userPath);
    if (isWithinDirectory(resolved, tasksFolder)) {
        return resolved;
    }
    return null;
}

/**
 * Recursively copy a file or directory from `src` to `dest`.
 * Used as a fallback for cross-device moves (EXDEV).
 */
export async function copyRecursive(src: string, dest: string): Promise<void> {
    const stat = await fs.promises.stat(src);
    if (stat.isDirectory()) {
        await fs.promises.mkdir(dest, { recursive: true });
        for (const entry of await fs.promises.readdir(src)) {
            await copyRecursive(path.join(src, entry), path.join(dest, entry));
        }
    } else {
        await fs.promises.copyFile(src, dest);
    }
}
