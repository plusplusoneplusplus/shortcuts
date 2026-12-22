/**
 * A project's shared files, run natively (`rust/core/src/workspaces/project_files.rs`):
 * the `files/` folder in the project's own CoC folder
 * (`<dataDir>/repos/<groupId>/files/`). Every chat in the project can read and
 * write it, it outlives threads, and the user manages it from the Projects
 * look Context tab. Pinned files (`group.json` `pinnedFiles`) are named by path
 * in every chat's context.
 *
 * Paths here are always relative to the folder, with forward slashes, and are
 * checked so that nothing (`..`, absolute paths or a symlink pointing out)
 * reaches outside it. Was coc `server/workspaces/project-files.ts` and
 * `project-file-ops.ts`.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { projectFilesRoot, readRepoGroup, updateRepoGroupPinnedFiles } from './repo-groups';
import { readAnswer } from './workspace-answer';

/** The slice of the addon this capability needs. */
export interface NativeProjectFilesAddon {
    projectFilesRun: typeof Bindings.projectFilesRun;
    projectFilesWrite: typeof Bindings.projectFilesWrite;
    projectFileContentType: typeof Bindings.projectFileContentType;
}

const ADDON_FUNCTIONS: readonly (keyof NativeProjectFilesAddon)[] = ['projectFilesRun', 'projectFilesWrite', 'projectFileContentType'];

let cached: NativeProjectFilesAddon | undefined;

/** Required capability; a missing or stale addon is a hard error. */
export function loadNativeProjectFiles(): NativeProjectFilesAddon {
    if (cached) return cached;
    const addon = loadNativeAddon() as Record<string, unknown> | null;
    if (addon && ADDON_FUNCTIONS.every(name => typeof addon[name] === 'function')) {
        return (cached = addon as unknown as NativeProjectFilesAddon);
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the project files capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** One entry of a folder listing. */
export interface ProjectFileEntry {
    /** Path relative to the files folder. */
    path: string;
    name: string;
    type: 'file' | 'folder';
    /** Bytes (files only). */
    size?: number;
    /** Last change, ISO time. */
    modifiedAt: string;
}

/** Space the files use and what the disk has left (when the platform can tell). */
export interface ProjectFilesStorage {
    usedBytes: number;
    freeBytes?: number;
}

/** A path that is not a plain relative path inside the folder, or a change the folder refuses. */
export class ProjectFilePathError extends Error {}

export class ProjectFileNotFoundError extends Error {
    constructor() {
        super('File not found');
    }
}

/** The project does not exist. */
export class ProjectNotFoundError extends Error {
    constructor(id: string) {
        super(`Project not found: ${id}`);
        this.name = 'ProjectNotFoundError';
    }
}

function answer<T>(json: string): T {
    return readAnswer<T>(json, ({ kind, message }) =>
        kind === 'path' ? new ProjectFilePathError(message) : kind === 'missing' ? new ProjectFileNotFoundError() : undefined);
}

function run<T>(root: string, op: string, args: object = {}): T {
    return answer<T>(loadNativeProjectFiles().projectFilesRun(root, JSON.stringify({ op, ...args })));
}

/** The Content-Type a project file is served with (by extension; unknown = octet-stream). */
export function projectFileContentType(file: string): string {
    return loadNativeProjectFiles().projectFileContentType(file);
}

/** {@link projectFileContentType} without parameters. */
export function projectFileMimeType(file: string): string {
    return projectFileContentType(file).split(';')[0].trim();
}

/**
 * Resolve a relative project file path to an absolute one inside `root`.
 * Throws {@link ProjectFilePathError} for anything that is not a plain
 * relative path, or whose nearest existing ancestor resolves (through
 * symlinks) outside the folder. An empty path is the folder itself.
 */
export function resolveProjectFilePath(root: string, relative: string): { absolute: string; relative: string } {
    return run(root, 'resolve', { path: relative });
}

/** Bytes used under the folder (walk capped) and free bytes on its disk. */
export function projectFilesStorage(root: string): ProjectFilesStorage {
    return run(root, 'storage');
}

/** A file's absolute path for reading; throws when it is missing or a folder. */
export function projectFileForRead(root: string, relative: string): { absolute: string; size: number } {
    return run(root, 'read', { path: relative });
}

/**
 * The chat context section for a project's files: where the folder is and
 * which files are pinned (named by path; the agent reads them, they are never
 * inlined). No listing, so the block only changes when the pins do.
 */
export function projectFilesContextSection(root: string, pinned: readonly string[]): string {
    return run(root, 'contextSection', { pinned });
}

export interface ProjectFileOpsDeps {
    dataDir: string;
    /** Tell dashboards the project changed (pins live in group.json). */
    onPinsChanged?: (groupId: string) => void;
}

export interface ProjectFolderListing {
    /** The files folder on this server (shown, never opened). */
    root: string;
    path: string;
    entries: ProjectFileEntry[];
    pinnedFiles: string[];
    storage: ProjectFilesStorage;
}

export interface ProjectFileOps {
    list(groupId: string, folder: string): ProjectFolderListing;
    /** Every entry under `folder`, depth first (a folder before its contents). */
    walk(groupId: string, folder: string): { entries: ProjectFileEntry[]; pinnedFiles: string[] };
    /** One entry, or undefined when nothing is at `path`. */
    entry(groupId: string, path: string): { entry: ProjectFileEntry; pinned: boolean } | undefined;
    read(groupId: string, path: string): { absolute: string; size: number };
    /** Writes a file (at most 50 MB), creating its folders. Refuses the folder itself and existing folders. */
    write(groupId: string, path: string, data: Buffer): ProjectFileEntry;
    createFolder(groupId: string, path: string): ProjectFileEntry;
    /** Refuses to overwrite and to move a folder into itself. */
    move(groupId: string, from: string, to: string): Promise<{ from: string; to: string; pinnedFiles: string[] }>;
    pin(groupId: string, path: string, pinned: boolean): Promise<string[]>;
    remove(groupId: string, path: string): Promise<{ removed: string; pinnedFiles: string[] }>;
}

/**
 * Project files operations as FileService's PROJECT_FILES root serves them.
 * Pins live in `group.json` and follow moves and deletes; `onPinsChanged`
 * tells dashboards when they change.
 */
export function createProjectFileOps({ dataDir, onPinsChanged }: ProjectFileOpsDeps): ProjectFileOps {
    function rootFor(id: string): string {
        if (!id || !readRepoGroup(dataDir, id)) throw new ProjectNotFoundError(id);
        return projectFilesRoot(dataDir, id);
    }

    const pinsOf = (id: string) => readRepoGroup(dataDir, id)?.pinnedFiles ?? [];

    /** Carry the pins along with a move or delete; tell dashboards only when they changed. */
    async function followPins(id: string, change: { from: string; to: string } | { removed: string }): Promise<string[]> {
        const before = pinsOf(id).join('\n');
        const after = await updateRepoGroupPinnedFiles(dataDir, id, change) ?? [];
        if (after.join('\n') !== before) onPinsChanged?.(id);
        return after;
    }

    return {
        list(id, folder) {
            const root = rootFor(id);
            const { relative } = resolveProjectFilePath(root, folder);
            return { root, path: relative, entries: run(root, 'list', { path: relative }), pinnedFiles: pinsOf(id), storage: projectFilesStorage(root) };
        },
        walk(id, folder) {
            return { entries: run(rootFor(id), 'walk', { path: folder }), pinnedFiles: pinsOf(id) };
        },
        entry(id, path) {
            const entry = run<ProjectFileEntry | undefined>(rootFor(id), 'find', { path });
            return entry && { entry, pinned: pinsOf(id).includes(entry.path) };
        },
        read(id, path) {
            return projectFileForRead(rootFor(id), path);
        },
        write(id, path, data) {
            return answer(loadNativeProjectFiles().projectFilesWrite(rootFor(id), path, data));
        },
        createFolder(id, path) {
            return run(rootFor(id), 'createFolder', { path });
        },
        async move(id, from, to) {
            const moved = run<{ from: string; to: string }>(rootFor(id), 'move', { from, to });
            return { ...moved, pinnedFiles: await followPins(id, moved) };
        },
        async pin(id, path, pinned) {
            const root = rootFor(id);
            const { relative } = resolveProjectFilePath(root, path);
            // Only an existing file can be pinned; unpinning works for anything already pinned.
            if (pinned) projectFileForRead(root, relative);
            const pinnedFiles = await updateRepoGroupPinnedFiles(dataDir, id, { pin: relative, pinned });
            onPinsChanged?.(id);
            return pinnedFiles ?? [];
        },
        async remove(id, path) {
            const removed = run<string>(rootFor(id), 'remove', { path });
            return { removed, pinnedFiles: await followPins(id, { removed }) };
        },
    };
}
