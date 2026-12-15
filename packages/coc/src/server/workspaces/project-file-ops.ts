/**
 * Project files operations: a project's shared `files/` folder and its pinned
 * files, as FileService's PROJECT_FILES root serves them. Pins live in
 * `group.json` and follow moves and deletes; `onPinsChanged` tells dashboards
 * when they change. The raw bytes route (`GET /api/repo-groups/:id/files/content`)
 * stays REST so the browser can open and download files by URL.
 */

import {
    createProjectFolder,
    deleteProjectFile,
    listProjectFiles,
    moveProjectFile,
    projectFileForRead,
    projectFilesStorage,
    resolveProjectFilePath,
    writeProjectFile,
    type ProjectFileEntry,
    type ProjectFilesStorage,
} from './project-files';
import { projectFilesRoot, readRepoGroup, updateRepoGroupPinnedFiles } from './repo-group-workspace';

export { ProjectFileNotFoundError, ProjectFilePathError } from './project-files';

/** The project does not exist. */
export class ProjectNotFoundError extends Error {
    constructor(id: string) {
        super(`Project not found: ${id}`);
        this.name = 'ProjectNotFoundError';
    }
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
    write(groupId: string, path: string, data: Buffer): ProjectFileEntry;
    createFolder(groupId: string, path: string): ProjectFileEntry;
    move(groupId: string, from: string, to: string): Promise<{ from: string; to: string; pinnedFiles: string[] }>;
    pin(groupId: string, path: string, pinned: boolean): Promise<string[]>;
    remove(groupId: string, path: string): Promise<{ removed: string; pinnedFiles: string[] }>;
}

const parentOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

export function createProjectFileOps(deps: ProjectFileOpsDeps): ProjectFileOps {
    const { dataDir } = deps;

    function rootFor(id: string): string {
        if (!id || !readRepoGroup(dataDir, id)) {throw new ProjectNotFoundError(id);}
        return projectFilesRoot(dataDir, id);
    }

    const pinsOf = (id: string) => readRepoGroup(dataDir, id)?.pinnedFiles ?? [];

    /** Carry the pins along with a move or delete; tell dashboards only when they changed. */
    async function followPins(id: string, change: { from: string; to: string } | { removed: string }): Promise<string[]> {
        const before = pinsOf(id).join('\n');
        const after = await updateRepoGroupPinnedFiles(dataDir, id, change) ?? [];
        if (after.join('\n') !== before) {deps.onPinsChanged?.(id);}
        return after;
    }

    return {
        list(id, folder) {
            const root = rootFor(id);
            const { relative } = resolveProjectFilePath(root, folder);
            return { root, path: relative, entries: listProjectFiles(root, relative), pinnedFiles: pinsOf(id), storage: projectFilesStorage(root) };
        },
        walk(id, folder) {
            const root = rootFor(id);
            const visit = (relative: string): ProjectFileEntry[] =>
                listProjectFiles(root, relative).flatMap(e => [e, ...(e.type === 'folder' ? visit(e.path) : [])]);
            return { entries: visit(resolveProjectFilePath(root, folder).relative), pinnedFiles: pinsOf(id) };
        },
        entry(id, path) {
            const root = rootFor(id);
            const { relative } = resolveProjectFilePath(root, path);
            if (!relative) {return undefined;}
            const found = listProjectFiles(root, parentOf(relative)).find(e => e.path === relative);
            return found ? { entry: found, pinned: pinsOf(id).includes(found.path) } : undefined;
        },
        read(id, path) {
            return projectFileForRead(rootFor(id), path);
        },
        write(id, path, data) {
            return writeProjectFile(rootFor(id), path, data);
        },
        createFolder(id, path) {
            return createProjectFolder(rootFor(id), path);
        },
        async move(id, from, to) {
            const moved = moveProjectFile(rootFor(id), from, to);
            return { ...moved, pinnedFiles: await followPins(id, moved) };
        },
        async pin(id, path, pinned) {
            const root = rootFor(id);
            const target = resolveProjectFilePath(root, path);
            // Only an existing file can be pinned; unpinning works for anything already pinned.
            if (pinned) {projectFileForRead(root, target.relative);}
            const pinnedFiles = await updateRepoGroupPinnedFiles(dataDir, id, { pin: target.relative, pinned });
            deps.onPinsChanged?.(id);
            return pinnedFiles ?? [];
        },
        async remove(id, path) {
            const removed = deleteProjectFile(rootFor(id), path);
            return { removed, pinnedFiles: await followPins(id, { removed }) };
        },
    };
}
