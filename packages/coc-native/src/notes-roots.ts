/**
 * Notes roots and task roots of a workspace, computed in Rust
 * (`rust/core/src/notes_roots`).
 *
 * - Task roots: the managed `<dataDir>/repos/<id>/tasks` folder, the legacy
 *   `<repo>/.vscode/tasks` folder and the folders task settings add.
 * - Notes roots: the default managed root (`<dataDir>/repos/<id>/notes`),
 *   protected collections derived from the existing task roots (opaque
 *   `task:<sha256>` ids), and repository folders added as roots (the
 *   `additionalNotesRoots` preference), served by {@link createNotesRootOps}.
 *
 * Every rule, error string and path comparison (case-insensitive keys on
 * Windows) lives in Rust; pinned by
 * `rust/core/tests/fixtures/notes_roots/golden.json`. Path functions follow
 * this host's `path` flavour; the optional `platform` argument picks another,
 * for tests. There is no JavaScript fallback.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

export type NativeNotesRootsAddon = Pick<
    typeof Bindings,
    | 'resolveTaskRoot'
    | 'resolveAllTaskRoots'
    | 'taskRootPathComparisonKey'
    | 'resolveExistingTaskRoots'
    | 'discoverTaskDerivedNotesRoots'
    | 'canonicalizeExistingNotesDirectory'
    | 'resolveNotesRoot'
    | 'validateNotesRootPath'
    | 'encodeRootPath'
    | 'maxAdditionalNotesRoots'
    | 'listNotesRoots'
    | 'addNotesRoot'
    | 'removeNotesRoot'
>;

/** Load the notes roots capability, or throw a {@link NativeAddonLoadError}. */
export function loadNativeNotesRoots(): NativeNotesRootsAddon {
    const addon = loadNativeAddon() as Partial<NativeNotesRootsAddon> | null;
    if (typeof addon?.resolveNotesRoot === 'function' && typeof addon.removeNotesRoot === 'function') {
        return addon as NativeNotesRootsAddon;
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the notes roots capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

function flavour(platform: NodeJS.Platform | undefined): boolean | undefined {
    return platform === undefined ? undefined : platform === 'win32';
}

// ── Task roots ──────────────────────────────────────────────────────────────

export interface TaskRootInfo {
    /** Absolute path to the tasks directory, e.g. `<dataDir>/repos/ws-kss6a7/tasks`. */
    absolutePath: string;
    /** Workspace ID used as the repo identifier, e.g. "ws-kss6a7". */
    repoId: string;
    /** Value to pass as TasksViewerSettings.folderPath (same as absolutePath; task scans take absolute paths). */
    relativeFolderPath: string;
}

export interface TaskRootOptions {
    /** CoC data directory, typically ~/.coc */
    dataDir: string;
    /** Repository root path */
    rootPath: string;
    /** Workspace ID, e.g. "ws-kss6a7" */
    workspaceId: string;
}

export type ExistingTaskRootSource = 'primary' | 'legacy' | 'configured';

export interface ExistingTaskRoot {
    /** Canonical absolute directory path after resolving symlinks. */
    absolutePath: string;
    /** User-facing Notes collection label. */
    label: string;
    /** Source used to derive this root. */
    source: ExistingTaskRootSource;
}

function taskRootOptions(options: TaskRootOptions): Bindings.NativeTaskRootOptions {
    return { dataDir: options.dataDir, rootPath: options.rootPath, workspaceId: options.workspaceId };
}

/** The repo-scoped task root `<dataDir>/repos/<workspaceId>/tasks`. Performs no file I/O. */
export function resolveTaskRoot(options: TaskRootOptions, platform?: NodeJS.Platform): TaskRootInfo {
    return loadNativeNotesRoots().resolveTaskRoot(taskRootOptions(options), flavour(platform));
}

/**
 * All task roots: the primary repo-scoped root plus every additional path
 * (absolute, or relative to the repository root), labelled `parent/basename`.
 */
export function resolveAllTaskRoots(
    options: TaskRootOptions,
    additionalPaths: string[],
    platform?: NodeJS.Platform,
): { absolutePath: string; label: string }[] {
    return loadNativeNotesRoots().resolveAllTaskRoots(taskRootOptions(options), additionalPaths, flavour(platform));
}

/**
 * The comparison key of a canonical path: `path.normalize`, lowercased when
 * `platform` is win32 (Windows paths compare case-insensitively).
 */
export function taskRootPathComparisonKey(
    canonicalPath: string,
    platform: NodeJS.Platform = process.platform,
): string {
    return loadNativeNotesRoots().taskRootPathComparisonKey(canonicalPath, platform === 'win32');
}

/**
 * Task roots that currently exist as directories, canonical and deduplicated
 * so the primary and legacy labels win when task settings reach the same
 * directory through another path.
 */
export function resolveExistingTaskRoots(
    options: TaskRootOptions,
    additionalPaths: string[],
    platform?: NodeJS.Platform,
): ExistingTaskRoot[] {
    return loadNativeNotesRoots()
        .resolveExistingTaskRoots(taskRootOptions(options), additionalPaths, flavour(platform))
        .map(root => ({ ...root, source: root.source as ExistingTaskRootSource }));
}

// ── Notes roots ─────────────────────────────────────────────────────────────

/** Maximum number of additional notes roots per workspace. */
export const MAX_ADDITIONAL_NOTES_ROOTS = 10;

/** Sentinel value representing the default managed notes root. */
export const DEFAULT_ROOT_ID = 'default';

/** Prefix for opaque roots derived from the workspace's task settings. */
export const TASK_DERIVED_ROOT_ID_PREFIX = 'task:';

export interface TaskDerivedNotesRoot {
    /** Opaque root identity accepted by Notes file operations. */
    rootId: string;
    /** Canonical absolute directory path. */
    absolutePath: string;
    /** Display label derived from the task-root source. */
    label: string;
}

export interface ResolvedNotesRoot {
    /** Absolute path to the notes root directory. */
    absolutePath: string;
    /** Whether this is the default managed root (under ~/.coc). */
    isDefault: boolean;
    /** Whether this root is a protected collection derived from task settings. */
    isTaskDerived?: boolean;
    /** The root identifier: 'default' for the managed root, or the relative path for repo-folder roots. */
    rootId: string;
}

export interface NotesRootResolveError {
    error: string;
    statusCode: number;
}

/**
 * The existing task folders of one workspace (tasks-settings.json folder
 * paths included) with stable opaque ids. Client paths are never decoded.
 */
export function discoverTaskDerivedNotesRoots(
    dataDir: string,
    workspaceId: string,
    workspaceRoot: string | undefined,
    platform?: NodeJS.Platform,
): TaskDerivedNotesRoot[] {
    return loadNativeNotesRoots().discoverTaskDerivedNotesRoots(dataDir, workspaceId, workspaceRoot, flavour(platform));
}

/** The canonical path of an existing directory, or undefined. */
export function canonicalizeExistingNotesDirectory(directoryPath: string): string | undefined {
    return loadNativeNotesRoots().canonicalizeExistingNotesDirectory(directoryPath) ?? undefined;
}

/**
 * Resolve the notes root for a workspace.
 *
 * @param dataDir - The CoC data directory (~/.coc)
 * @param workspaceRoot - Absolute path to the workspace git root
 * @param rootParam - The `root` query parameter value (undefined or 'default' = default root)
 * @param additionalRoots - The configured additional roots from preferences
 * @returns The resolved root info, or an error with its HTTP status (400 / 403)
 */
export function resolveNotesRoot(
    dataDir: string,
    workspaceId: string,
    workspaceRoot: string | undefined,
    rootParam: string | undefined,
    additionalRoots: string[] | undefined,
    platform?: NodeJS.Platform,
): ResolvedNotesRoot | NotesRootResolveError {
    const r = loadNativeNotesRoots().resolveNotesRoot(
        dataDir, workspaceId, workspaceRoot, rootParam, additionalRoots, flavour(platform),
    );
    if (r.error !== undefined && r.error !== null) return { error: r.error, statusCode: r.statusCode ?? 400 };
    return {
        absolutePath: r.absolutePath!,
        isDefault: r.isDefault!,
        isTaskDerived: r.isTaskDerived!,
        rootId: r.rootId!,
    };
}

export function isRootResolveError(
    result: ResolvedNotesRoot | NotesRootResolveError,
): result is NotesRootResolveError {
    return 'error' in result;
}

/** Why a candidate notes root path cannot be added to preferences, or undefined. */
export function validateNotesRootPath(rootPath: string): string | undefined {
    if (!rootPath || typeof rootPath !== 'string') return 'Root path must be a non-empty string.';
    return loadNativeNotesRoots().validateNotesRootPath(rootPath) ?? undefined;
}

/** A filesystem-safe directory name: the sanitized path plus a short sha256 prefix. */
export function encodeRootPath(rootPath: string): string {
    return loadNativeNotesRoots().encodeRootPath(rootPath);
}

// ── Root list operations ────────────────────────────────────────────────────

export interface NotesRootEntry {
    /** 'default' for the managed root, a task-derived id, or the relative path for repo-folder roots. */
    rootId: string;
    label: string;
    /** The default managed root (always present, cannot be removed). */
    isDefault: boolean;
    /** Task-derived collections are managed through task settings. */
    isProtected?: boolean;
}

export type NotesRootErrorKind = 'not-found' | 'invalid' | 'exists';

export class NotesRootError extends Error {
    constructor(readonly kind: NotesRootErrorKind, message: string) {
        super(message);
        this.name = 'NotesRootError';
    }
}

export interface NotesRootOps {
    list(workspaceId: string): Promise<{ roots: NotesRootEntry[]; maxAdditionalRoots: number }>;
    add(workspaceId: string, rootPath: string): Promise<NotesRootEntry>;
    remove(workspaceId: string, rootPath: string): Promise<void>;
}

/** Where the workspaces come from. */
export interface NotesRootWorkspaceSource {
    getWorkspaces(): Promise<ReadonlyArray<{ id: string; rootPath: string }>>;
}

/** The per-workspace preferences holding `additionalNotesRoots`. */
export interface NotesRootPreferences<P extends { additionalNotesRoots?: string[] }> {
    readRepoPreferences(dataDir: string, workspaceId: string): P;
    updateRepoPreferences(dataDir: string, workspaceId: string, change: (current: P) => P): Promise<unknown>;
}

function changed(change: Bindings.NativeNotesRootChange): string {
    if (change.rootPath === undefined || change.rootPath === null) {
        throw new NotesRootError(change.errorKind as NotesRootErrorKind, change.errorMessage ?? '');
    }
    return change.rootPath;
}

/**
 * Notes roots of a workspace over its `additionalNotesRoots` preference:
 * list (default, task-derived, configured), add and remove.
 */
export function createNotesRootOps<P extends { additionalNotesRoots?: string[] }>(
    store: NotesRootWorkspaceSource,
    dataDir: string,
    preferences: NotesRootPreferences<P>,
): NotesRootOps {
    const workspace = async (id: string) => {
        const ws = (await store.getWorkspaces()).find(w => w.id === id);
        if (!ws) throw new NotesRootError('not-found', 'Workspace not found');
        return ws;
    };

    return {
        async list(workspaceId) {
            const ws = await workspace(workspaceId);
            const additional = preferences.readRepoPreferences(dataDir, ws.id).additionalNotesRoots ?? [];
            const roots: NotesRootEntry[] = loadNativeNotesRoots()
                .listNotesRoots(dataDir, ws.id, ws.rootPath, additional)
                .map(({ rootId, label, isDefault, isProtected }) => (isProtected
                    ? { rootId, label, isDefault, isProtected }
                    : { rootId, label, isDefault }));
            return { roots, maxAdditionalRoots: MAX_ADDITIONAL_NOTES_ROOTS };
        },

        async add(workspaceId, rootPath) {
            const ws = await workspace(workspaceId);
            let normalized = '';
            await preferences.updateRepoPreferences(dataDir, ws.id, prefs => {
                const existing = prefs.additionalNotesRoots ?? [];
                normalized = changed(loadNativeNotesRoots().addNotesRoot(rootPath, existing));
                return { ...prefs, additionalNotesRoots: [...existing, normalized] };
            });
            return { rootId: normalized, label: normalized, isDefault: false };
        },

        async remove(workspaceId, rootPath) {
            const ws = await workspace(workspaceId);
            await preferences.updateRepoPreferences(dataDir, ws.id, prefs => {
                const existing = prefs.additionalNotesRoots ?? [];
                const normalized = changed(
                    loadNativeNotesRoots().removeNotesRoot(dataDir, ws.id, ws.rootPath, rootPath, existing),
                );
                return { ...prefs, additionalNotesRoots: existing.filter(r => r !== normalized) };
            });
        },
    };
}
