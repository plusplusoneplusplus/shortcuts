/**
 * A project's shared files: the `files/` folder in the project's own CoC
 * folder (`<dataDir>/repos/<groupId>/files/`). Every chat in the project can
 * read and write it, it outlives threads, and the user manages it from the
 * Projects look Context tab. Pinned files (`group.json` `pinnedFiles`) are
 * named by path in every chat's context.
 *
 * Paths here are always relative to the folder, with forward slashes, and are
 * checked so that nothing — `..`, absolute paths or a symlink pointing out —
 * reaches outside it.
 */

import * as fs from 'fs';
import * as path from 'path';
import { normalizeProjectFilePath, projectFilesRoot } from './repo-group-workspace';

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

const CONTENT_TYPES: Record<string, string> = {
    '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.json': 'application/json; charset=utf-8',
    '.csv': 'text/csv; charset=utf-8', '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
    '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
    '.webp': 'image/webp', '.pdf': 'application/pdf', '.yaml': 'text/plain; charset=utf-8', '.yml': 'text/plain; charset=utf-8',
    '.ts': 'text/plain; charset=utf-8', '.js': 'text/plain; charset=utf-8', '.py': 'text/plain; charset=utf-8',
};

/** The Content-Type a project file is served with (by extension; unknown = octet-stream). */
export function projectFileContentType(file: string): string {
    return CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
}

/** {@link projectFileContentType} without parameters. */
export function projectFileMimeType(file: string): string {
    return projectFileContentType(file).split(';')[0].trim();
}

/** Largest file accepted by an upload. */
export const PROJECT_FILE_MAX_BYTES = 50 * 1024 * 1024;

/** Most entries walked when summing storage, so a huge tree can't stall a request. */
const STORAGE_WALK_MAX_ENTRIES = 20_000;

export class ProjectFilePathError extends Error {}

/**
 * Resolve a relative project file path to an absolute one inside `root`.
 * Throws {@link ProjectFilePathError} for anything that is not a plain
 * relative path, or whose nearest existing ancestor resolves (through
 * symlinks) outside the folder. An empty path is the folder itself.
 */
export function resolveProjectFilePath(root: string, relative: string): { absolute: string; relative: string } {
    const normalized = relative.trim() === '' ? '' : normalizeProjectFilePath(relative);
    if (normalized === undefined) throw new ProjectFilePathError('Invalid path');
    const absolute = normalized ? path.join(root, ...normalized.split('/')) : root;
    const realRoot = realpathOrSelf(root);
    let probe = absolute;
    while (!fs.existsSync(probe) && probe !== root && path.dirname(probe) !== probe) probe = path.dirname(probe);
    const realProbe = realpathOrSelf(probe);
    if (realProbe !== realRoot && !realProbe.startsWith(realRoot + path.sep)) {
        throw new ProjectFilePathError('Path is outside the project files folder');
    }
    return { absolute, relative: normalized };
}

function realpathOrSelf(p: string): string {
    try {
        return fs.realpathSync(p);
    } catch {
        return path.resolve(p);
    }
}

/** The project's files folder, created on first use. */
export function ensureProjectFilesRoot(dataDir: string, groupId: string): string {
    const root = projectFilesRoot(dataDir, groupId);
    fs.mkdirSync(root, { recursive: true });
    return root;
}

/** A folder's entries: folders first, then files, each by name. Missing folder = empty. */
export function listProjectFiles(root: string, relative = ''): ProjectFileEntry[] {
    const { absolute, relative: base } = resolveProjectFilePath(root, relative);
    let dirents: fs.Dirent[];
    try {
        dirents = fs.readdirSync(absolute, { withFileTypes: true });
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw err;
    }
    const entries: ProjectFileEntry[] = [];
    for (const dirent of dirents) {
        const full = path.join(absolute, dirent.name);
        let stat: fs.Stats;
        try {
            stat = fs.statSync(full);
        } catch {
            continue;
        }
        if (!stat.isFile() && !stat.isDirectory()) continue;
        entries.push({
            path: base ? `${base}/${dirent.name}` : dirent.name,
            name: dirent.name,
            type: stat.isDirectory() ? 'folder' : 'file',
            ...(stat.isFile() ? { size: stat.size } : {}),
            modifiedAt: stat.mtime.toISOString(),
        });
    }
    return entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'folder' ? -1 : 1));
}

/** Bytes used under the folder (walk capped) and free bytes on its disk. */
export function projectFilesStorage(root: string): ProjectFilesStorage {
    let usedBytes = 0;
    let seen = 0;
    const stack = [root];
    while (stack.length > 0 && seen < STORAGE_WALK_MAX_ENTRIES) {
        const dir = stack.pop()!;
        let dirents: fs.Dirent[];
        try {
            dirents = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const dirent of dirents) {
            if (++seen > STORAGE_WALK_MAX_ENTRIES) break;
            const full = path.join(dir, dirent.name);
            if (dirent.isDirectory()) stack.push(full);
            else if (dirent.isFile()) {
                try { usedBytes += fs.statSync(full).size; } catch { /* vanished */ }
            }
        }
    }
    let freeBytes: number | undefined;
    try {
        const stats = fs.statfsSync(fs.existsSync(root) ? root : path.dirname(root));
        freeBytes = Number(stats.bavail) * Number(stats.bsize);
    } catch {
        freeBytes = undefined;
    }
    return { usedBytes, ...(freeBytes !== undefined ? { freeBytes } : {}) };
}

/** Write a file (creating its folders). Refuses the folder itself and existing folders. */
export function writeProjectFile(root: string, relative: string, data: Buffer): ProjectFileEntry {
    if (data.length > PROJECT_FILE_MAX_BYTES) throw new ProjectFilePathError(`Files can be at most ${PROJECT_FILE_MAX_BYTES / (1024 * 1024)} MB`);
    fs.mkdirSync(root, { recursive: true });
    const target = resolveProjectFilePath(root, relative);
    if (!target.relative) throw new ProjectFilePathError('A file path is required');
    if (fs.existsSync(target.absolute) && fs.statSync(target.absolute).isDirectory()) throw new ProjectFilePathError('A folder with that name exists');
    fs.mkdirSync(path.dirname(target.absolute), { recursive: true });
    fs.writeFileSync(target.absolute, data);
    return entryFor(target.absolute, target.relative);
}

export function createProjectFolder(root: string, relative: string): ProjectFileEntry {
    fs.mkdirSync(root, { recursive: true });
    const target = resolveProjectFilePath(root, relative);
    if (!target.relative) throw new ProjectFilePathError('A folder path is required');
    if (fs.existsSync(target.absolute) && !fs.statSync(target.absolute).isDirectory()) throw new ProjectFilePathError('A file with that name exists');
    fs.mkdirSync(target.absolute, { recursive: true });
    return entryFor(target.absolute, target.relative);
}

/** Rename or move a file or folder. Refuses to overwrite and to move a folder into itself. */
export function moveProjectFile(root: string, from: string, to: string): { from: string; to: string } {
    const source = resolveProjectFilePath(root, from);
    const target = resolveProjectFilePath(root, to);
    if (!source.relative || !target.relative) throw new ProjectFilePathError('Both paths are required');
    if (!fs.existsSync(source.absolute)) throw new ProjectFileNotFoundError();
    if (target.relative === source.relative) return { from: source.relative, to: target.relative };
    if (target.relative.startsWith(`${source.relative}/`)) throw new ProjectFilePathError('A folder cannot move into itself');
    if (fs.existsSync(target.absolute)) throw new ProjectFilePathError('Something with that name already exists');
    fs.mkdirSync(path.dirname(target.absolute), { recursive: true });
    fs.renameSync(source.absolute, target.absolute);
    return { from: source.relative, to: target.relative };
}

/** Delete a file or a folder with everything in it. */
export function deleteProjectFile(root: string, relative: string): string {
    const target = resolveProjectFilePath(root, relative);
    if (!target.relative) throw new ProjectFilePathError('A path is required');
    if (!fs.existsSync(target.absolute)) throw new ProjectFileNotFoundError();
    fs.rmSync(target.absolute, { recursive: true, force: true });
    return target.relative;
}

/** A file's absolute path for reading; throws when it is missing or a folder. */
export function projectFileForRead(root: string, relative: string): { absolute: string; size: number } {
    const target = resolveProjectFilePath(root, relative);
    let stat: fs.Stats;
    try {
        stat = fs.statSync(target.absolute);
    } catch {
        throw new ProjectFileNotFoundError();
    }
    if (!stat.isFile()) throw new ProjectFileNotFoundError();
    return { absolute: target.absolute, size: stat.size };
}

export class ProjectFileNotFoundError extends Error {
    constructor() {
        super('File not found');
    }
}

function entryFor(absolute: string, relative: string): ProjectFileEntry {
    const stat = fs.statSync(absolute);
    return {
        path: relative,
        name: path.basename(absolute),
        type: stat.isDirectory() ? 'folder' : 'file',
        ...(stat.isFile() ? { size: stat.size } : {}),
        modifiedAt: stat.mtime.toISOString(),
    };
}

/**
 * The chat context section for a project's files: where the folder is and
 * which files are pinned (named by path; the agent reads them, they are never
 * inlined). No listing, so the block only changes when the pins do.
 */
export function projectFilesContextSection(root: string, pinned: readonly string[]): string {
    const lines = [
        `Project files: ${root}`,
        'A folder shared by every chat in this project and kept after chats end. Look there for material the user or other threads left; save files that other threads or the user should keep (plans, specs, outputs) there.',
    ];
    if (pinned.length > 0) {
        lines.push('Pinned files (the user pinned these for every chat; read them before you start):');
        lines.push(pinned.map(pin => `- ${path.join(root, ...pin.split('/'))}`).join('\n'));
    }
    return lines.join('\n');
}
