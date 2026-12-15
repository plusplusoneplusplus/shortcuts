/**
 * Workspace file previews and path resolution, shared by FileService
 * PreviewFile / ResolveFile and the raw download / HTML routes.
 *
 * A path is relative to the workspace root (for a project: its member repos)
 * or absolute under the workspace, a project member, the server's data
 * folder, the task folder or a trusted read-only folder (temp dirs).
 */

import * as url from 'url';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { isWithinDirectory } from '@plusplusoneplusplus/coc-core/platform';
import { isRepoGroupWorkspaceId } from '../workspaces/repo-group-workspace';
import { resolveTaskRoot } from './task-root-resolver';
import { resolveRepoGroupReadRoots, resolveRepoGroupRelativeFileTargets, resolveRequestedFilePath, TRUSTED_READ_ONLY_DIRS } from './tasks-handler-utils';
import { getRepoDataPath } from '../paths';
import { sandboxCheckoutRoots } from '../sandboxes/sandbox-repo-ids';

export const HTML_EMBED_MAX_BYTES = 4 * 1024 * 1024;
/** Text cap for previews (Files tab, file previews, workspace-file editor loads). */
const WORKSPACE_FILE_PREVIEW_MAX_BYTES = 16 * 1024 * 1024;
const MAX_IMAGE_PREVIEW_BYTES = 2 * 1024 * 1024;
const MAX_DIR_ENTRIES = 30;
const HTML_EMBED_TYPES = new Set(['.html', '.htm']);
const TRUSTED_PREVIEW_DIRS = [
    ...TRUSTED_READ_ONLY_DIRS,
    // macOS keeps the shared temp directory separate from its per-user TMPDIR.
    ...(process.platform === 'darwin' ? ['/tmp', '/private/tmp'] : []),
];
const TRUSTED_HTML_DIRS = [
    ...TRUSTED_PREVIEW_DIRS,
    path.join(os.homedir(), '.codex'),
    path.join(os.homedir(), '.claude'),
];
const IMAGE_PREVIEW_TYPES: Record<string, string> = {
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.bmp': 'image/bmp',
    '.ico': 'image/x-icon',
};
const BINARY_EXTS = new Set([
    '.mp3', '.mp4', '.avi', '.mov', '.mkv', '.wav', '.flac',
    '.zip', '.tar', '.gz', '.bz2', '.7z', '.rar',
    '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
    '.exe', '.dll', '.so', '.dylib', '.bin', '.o', '.a',
    '.woff', '.woff2', '.ttf', '.eot', '.otf',
]);

/** A preview failure with the HTTP status the old route answered. */
export class FilePreviewError extends Error {
    constructor(readonly status: 400 | 403 | 404 | 413 | 415 | 500, message: string) {
        super(message);
        this.name = 'FilePreviewError';
    }
}

export function htmlEmbedContentSecurityPolicy(): string {
    return [
        'sandbox allow-scripts',
        "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob: https:",
        'img-src * data: blob:',
        "style-src * 'unsafe-inline'",
        "script-src * 'unsafe-inline' 'unsafe-eval'",
    ].join('; ');
}

async function realpathIfExists(p: string): Promise<string | null> {
    try {
        return await fs.promises.realpath(p);
    } catch (err: any) {
        if (err?.code === 'ENOENT') return null;
        throw err;
    }
}

function stripFileScheme(input: string): string {
    if (!input.toLowerCase().startsWith('file://')) {return input;}
    try {
        return url.fileURLToPath(input);
    } catch {
        throw new FilePreviewError(400, 'Invalid path');
    }
}

/** The canonical path of an HTML file that may be embedded as a sandboxed preview. */
export async function resolveAllowedHtmlPath(filePath: string, ws: { id: string; rootPath: string }, dataDir: string): Promise<string> {
    const requestedPath = stripFileScheme(filePath).split(/[?#]/, 1)[0];
    if (!HTML_EMBED_TYPES.has(path.extname(requestedPath).toLowerCase())) {
        throw new FilePreviewError(415, 'Unsupported HTML type');
    }

    const wsRoot = path.resolve(ws.rootPath);
    const outputsRoot = getRepoDataPath(dataDir, ws.id, 'outputs');
    const candidate = path.isAbsolute(requestedPath)
        ? path.resolve(requestedPath)
        : path.resolve(wsRoot, requestedPath);

    if (!path.isAbsolute(requestedPath) && !isWithinDirectory(candidate, wsRoot)) {
        throw new FilePreviewError(403, 'Access denied: path is outside workspace');
    }

    const realCandidate = await realpathIfExists(candidate);
    if (!realCandidate) {throw new FilePreviewError(404, 'HTML file not found');}
    if (!HTML_EMBED_TYPES.has(path.extname(realCandidate).toLowerCase())) {
        throw new FilePreviewError(415, 'Unsupported HTML type');
    }

    for (const root of [wsRoot, outputsRoot, ...TRUSTED_HTML_DIRS]) {
        const realRoot = await realpathIfExists(root);
        if (realRoot && isWithinDirectory(realCandidate, realRoot)) {return realCandidate;}
    }
    throw new FilePreviewError(403, 'Access denied: path is outside allowed HTML roots');
}

/** A path a preview may read, as asked for and as it is on disk. */
export interface PreviewTarget {
    /** The resolved (not symlink-resolved) path; what answers report. */
    resolvedPath: string;
    /** Its real path, checked to stay inside an allowed root. */
    realPath: string;
    /** The workspace the file belongs to (a project member for project paths). */
    resolvedWorkspaceId: string;
}

export type FilePreview =
    | { type: 'directory'; path: string; resolvedWorkspaceId: string; dirName: string; entries: Array<{ name: string; isDirectory: boolean }>; totalEntries: number; truncated: boolean }
    | { type: 'image'; path: string; resolvedWorkspaceId: string; fileName: string; mimeType: string; content: Buffer; size: number }
    | { type: 'image-too-large'; path: string; resolvedWorkspaceId: string; fileName: string; size: number }
    | { type: 'file'; path: string; resolvedWorkspaceId: string; fileName: string; lines: string[]; totalLines: number; truncated: boolean; language: string; mtime: number; content?: string };

export interface ResolvedFile {
    type: 'file' | 'directory';
    path: string;
    resolvedWorkspaceId: string;
    fileName: string;
    size: number;
}

export interface FilePreviewOps {
    /** Resolves and checks a path; throws FilePreviewError (404 when it doesn't exist). */
    target(workspaceId: string, filePath: string): Promise<PreviewTarget>;
    /** A file's first `lines` lines (default 20, 0 = all, at most 500), an image, or a folder's first entries. */
    preview(workspaceId: string, filePath: string, lines?: number): Promise<FilePreview>;
    /** What a path names, without reading it. */
    resolve(workspaceId: string, filePath: string): Promise<ResolvedFile>;
    /** The real path of an HTML file that may be embedded. */
    resolveHtml(workspaceId: string, filePath: string): Promise<string>;
    workspace(workspaceId: string): Promise<WorkspaceInfo>;
}

export function createFilePreviewOps(store: ProcessStore, dataDir: string): FilePreviewOps {
    const workspace = async (id: string): Promise<WorkspaceInfo> => {
        const ws = (await store.getWorkspaces()).find(w => w.id === id);
        if (!ws) {throw new FilePreviewError(404, 'Workspace not found');}
        return ws;
    };

    const target = async (workspaceId: string, filePath: string): Promise<PreviewTarget> => {
        if (!filePath) {throw new FilePreviewError(400, 'Missing required query parameter: path');}
        if (filePath.includes('\0')) {throw new FilePreviewError(400, 'Invalid path');}
        const ws = await workspace(workspaceId);

        // Relative paths resolve against the workspace root (as for HTML previews), not process.cwd().
        const wsRoot = path.resolve(ws.rootPath);
        const taskRoot = resolveTaskRoot({ dataDir, rootPath: ws.rootPath, workspaceId: ws.id });
        const repoGroupReadRoots = await resolveRepoGroupReadRoots(dataDir, store, ws.id);
        const requestedPathIsAbsolute = path.isAbsolute(filePath);
        const absoluteMemberTarget = requestedPathIsAbsolute
            ? repoGroupReadRoots
                .map(member => ({ member, path: resolveRequestedFilePath(filePath, member.rootPath) }))
                .filter(candidate => isWithinDirectory(candidate.path, candidate.member.rootPath))
                .sort((a, b) => b.member.rootPath.length - a.member.rootPath.length)[0]
            : undefined;
        let resolvedPath = absoluteMemberTarget?.path ?? resolveRequestedFilePath(filePath, wsRoot);
        let resolvedWorkspaceId = absoluteMemberTarget?.member.workspaceId ?? ws.id;

        if (isRepoGroupWorkspaceId(ws.id) && !requestedPathIsAbsolute) {
            const candidates = resolveRepoGroupRelativeFileTargets(filePath, repoGroupReadRoots);
            if (repoGroupReadRoots.length > 0 && candidates.length === 0) {
                throw new FilePreviewError(403, 'Access denied: path is outside project member workspaces');
            }
            let resolvedMember: typeof candidates[number] | undefined;
            for (const candidate of candidates) {
                try {
                    await fs.promises.stat(candidate.path);
                    resolvedMember = candidate;
                    break;
                } catch (err: any) {
                    if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') {
                        throw new FilePreviewError(500, 'Failed to resolve project file: ' + (err?.message || 'Unknown error'));
                    }
                }
            }
            if (!resolvedMember) {
                const attempted = candidates.map(candidate => candidate.path).join(', ') || '(no live members)';
                throw new FilePreviewError(404, `File not found in project members. Tried: ${attempted}`);
            }
            resolvedPath = resolvedMember.path;
            resolvedWorkspaceId = resolvedMember.member.workspaceId;
        }

        if (!requestedPathIsAbsolute) {
            // A sandbox's root holds one folder per repo checkout, and its chats
            // run inside one of them: anchor a relative path at the first
            // checkout that has it, else fall back to the sandbox root.
            for (const checkout of sandboxCheckoutRoots(store, ws.id)) {
                const candidate = resolveRequestedFilePath(filePath, path.resolve(checkout));
                if (!isWithinDirectory(candidate, path.resolve(checkout))) {continue;}
                if (await realpathIfExists(candidate) !== null) {
                    resolvedPath = candidate;
                    break;
                }
            }
        }

        const roots = [wsRoot, ...repoGroupReadRoots.map(member => member.rootPath), ...TRUSTED_PREVIEW_DIRS, dataDir, taskRoot.absolutePath];
        const allowedRoots = roots.filter(root => isWithinDirectory(resolvedPath, root));
        if (allowedRoots.length === 0) {
            throw new FilePreviewError(403, 'Access denied: path is outside workspace');
        }

        let realPath: string;
        try {
            realPath = await fs.promises.realpath(resolvedPath);
        } catch (err: any) {
            if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {throw new FilePreviewError(404, 'File not found');}
            throw new FilePreviewError(500, 'Failed to read file: ' + (err?.message || 'Unknown error'));
        }
        for (const root of allowedRoots) {
            const realRoot = await realpathIfExists(root);
            if (realRoot && isWithinDirectory(realPath, realRoot)) {
                return { resolvedPath, realPath, resolvedWorkspaceId };
            }
        }
        throw new FilePreviewError(403, 'Access denied: path is outside allowed file roots');
    };

    const readFailure = (err: any): never => {
        if (err instanceof FilePreviewError) {throw err;}
        if (err?.code === 'ENOENT') {throw new FilePreviewError(404, 'File not found');}
        throw new FilePreviewError(500, 'Failed to read file: ' + (err?.message || 'Unknown error'));
    };

    return {
        target,
        workspace,

        async preview(workspaceId, filePath, lines) {
            const { resolvedPath, realPath, resolvedWorkspaceId } = await target(workspaceId, filePath);
            try {
                const stat = await fs.promises.stat(realPath);

                if (stat.isDirectory()) {
                    const dirents = await fs.promises.readdir(realPath, { withFileTypes: true });
                    // Folders first, then files, both alphabetical.
                    dirents.sort((a, b) => {
                        const aDir = a.isDirectory() ? 0 : 1;
                        const bDir = b.isDirectory() ? 0 : 1;
                        if (aDir !== bDir) return aDir - bDir;
                        return a.name.localeCompare(b.name);
                    });
                    return {
                        type: 'directory',
                        path: resolvedPath,
                        resolvedWorkspaceId,
                        dirName: path.basename(resolvedPath),
                        entries: dirents.slice(0, MAX_DIR_ENTRIES).map(d => ({ name: d.name, isDirectory: d.isDirectory() })),
                        totalEntries: dirents.length,
                        truncated: dirents.length > MAX_DIR_ENTRIES,
                    };
                }

                const ext = path.extname(resolvedPath).toLowerCase();
                const fileName = path.basename(resolvedPath);
                const imageMime = IMAGE_PREVIEW_TYPES[ext];
                if (imageMime) {
                    if (!stat.isFile()) {throw new FilePreviewError(404, 'Not a file');}
                    if (stat.size > MAX_IMAGE_PREVIEW_BYTES) {
                        return { type: 'image-too-large', path: resolvedPath, resolvedWorkspaceId, fileName, size: stat.size };
                    }
                    const content = await fs.promises.readFile(realPath);
                    return { type: 'image', path: resolvedPath, resolvedWorkspaceId, fileName, mimeType: imageMime, content, size: stat.size };
                }

                if (BINARY_EXTS.has(ext)) {throw new FilePreviewError(400, 'Binary files are not supported');}

                // Default 20 lines; 0 = all; at most 500.
                let maxLines = lines ?? 20;
                if (!Number.isInteger(maxLines) || maxLines < 0) {maxLines = 20;}
                if (maxLines > 500) {maxLines = 500;}

                if (!stat.isFile()) {throw new FilePreviewError(404, 'Not a file');}
                if (stat.size > WORKSPACE_FILE_PREVIEW_MAX_BYTES) {throw new FilePreviewError(400, 'File too large (max 16MB)');}

                const content = await fs.promises.readFile(realPath, 'utf-8');
                const allLines = content.split('\n');
                // Drop the empty piece after a final newline.
                if (allLines.length > 0 && allLines[allLines.length - 1] === '') {allLines.pop();}
                return {
                    type: 'file',
                    path: resolvedPath,
                    resolvedWorkspaceId,
                    fileName,
                    lines: maxLines === 0 ? allLines : allLines.slice(0, maxLines),
                    totalLines: allLines.length,
                    truncated: maxLines > 0 && allLines.length > maxLines,
                    language: ext ? ext.substring(1) : '',
                    mtime: stat.mtimeMs,
                    // The whole text when every line was asked for, so editors can
                    // rebuild it exactly (trailing newline, blank lines).
                    ...(maxLines === 0 ? { content } : {}),
                };
            } catch (err) {
                return readFailure(err);
            }
        },

        async resolve(workspaceId, filePath) {
            const { resolvedPath, realPath, resolvedWorkspaceId } = await target(workspaceId, filePath);
            try {
                const stat = await fs.promises.stat(realPath);
                if (!stat.isFile() && !stat.isDirectory()) {throw new FilePreviewError(404, 'Not a file or directory');}
                return {
                    type: stat.isDirectory() ? 'directory' : 'file',
                    path: resolvedPath,
                    resolvedWorkspaceId,
                    fileName: path.basename(resolvedPath),
                    size: stat.size,
                };
            } catch (err) {
                return readFailure(err);
            }
        },

        async resolveHtml(workspaceId, filePath) {
            if (!filePath) {throw new FilePreviewError(400, 'Missing required query parameter: path');}
            const ws = await workspace(workspaceId);
            try {
                return await resolveAllowedHtmlPath(filePath, ws, dataDir);
            } catch (err: any) {
                if (err instanceof FilePreviewError) {throw err;}
                if (err?.code === 'ENOENT') {throw new FilePreviewError(404, 'HTML file not found');}
                throw new FilePreviewError(500, 'Failed to resolve HTML file: ' + (err?.message || 'Unknown error'));
            }
        },
    };
}
