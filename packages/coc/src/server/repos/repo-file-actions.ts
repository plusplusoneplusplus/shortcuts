/**
 * Repo file actions FileService serves on repo roots besides plain reads and
 * writes: replacing search matches, revealing a file in the OS file manager
 * and resolving a path's on-disk spelling.
 */

import * as child_process from 'child_process';
import * as path from 'path';
import type { NativeRepoReplaceFile, NativeRepoReplaceOptions, NativeRepoReplaceResult } from '@plusplusoneplusplus/coc-native';
import type { RepoTreeService } from './tree-service';
import { resolveFileIdentity } from '../language-servers/file-identity';

/** A caller mistake (400 in the old REST answer) or an unknown repo/file (404). */
export class RepoFileActionError extends Error {
    constructor(message: string, readonly kind: 'invalid' | 'not-found') { super(message); }
}

async function repoRootOf(tree: RepoTreeService, repoId: string): Promise<string> {
    const root = await tree.resolveRepoRoot(repoId);
    if (!root) {throw new RepoFileActionError(`Unknown repo: ${repoId}`, 'not-found');}
    return root;
}

/**
 * Check a replace request's spans. Strict on purpose: this writes to disk, and
 * a malformed target would otherwise reach the engine and be reported as a
 * stale file rather than as the client bug it is.
 */
export function validateReplaceFiles(query: string, files: NativeRepoReplaceFile[]): string | undefined {
    if (!query) {return 'Missing required field: query';}
    for (const entry of files) {
        if (!entry.path) {return 'Each file needs a non-empty "path"';}
        if (entry.path.split('/').includes('..') || entry.path.split('\\').includes('..')) {
            return 'Invalid path: directory traversal not allowed';
        }
        if (entry.targets.length === 0) {return `File "${entry.path}" needs at least one target`;}
        for (const t of entry.targets) {
            if (t.line < 1) {return 'Each target needs a one-based "line"';}
        }
    }
    return undefined;
}

/** Rewrite the matched spans a content search returned. */
export async function replaceRepoText(
    tree: RepoTreeService,
    repoId: string,
    query: string,
    replacement: string,
    files: NativeRepoReplaceFile[],
    options: NativeRepoReplaceOptions,
): Promise<NativeRepoReplaceResult> {
    const invalid = validateReplaceFiles(query, files);
    if (invalid) {throw new RepoFileActionError(invalid, 'invalid');}
    await repoRootOf(tree, repoId);
    try {
        return await tree.replaceContent(repoId, query, replacement, files, options);
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // A bad query or an escaping path is the caller's mistake.
        if ((err as { code?: unknown } | null)?.code === 'InvalidArg' || /Path traversal/i.test(message)) {
            throw new RepoFileActionError(message, 'invalid');
        }
        if (/not found/i.test(message)) {throw new RepoFileActionError(message, 'not-found');}
        throw err;
    }
}

/** Show a repo file in the server's OS file manager (Linux: opens its folder). */
export async function revealRepoFile(tree: RepoTreeService, repoId: string, relativePath: string): Promise<void> {
    if (!relativePath) {throw new RepoFileActionError('path is required', 'invalid');}
    const repoRoot = path.resolve(await repoRootOf(tree, repoId));
    const absPath = path.resolve(repoRoot, relativePath);
    if (!absPath.startsWith(repoRoot + path.sep) && absPath !== repoRoot) {
        throw new RepoFileActionError('Invalid path: directory traversal not allowed', 'invalid');
    }
    const spawn = (cmd: string, args: string[]) => child_process.spawn(cmd, args, { detached: true, stdio: 'ignore' }).on('error', () => { /* best effort */ });
    if (process.platform === 'win32') {
        spawn('explorer.exe', [`/select,${absPath}`]);
    } else if (process.platform === 'darwin') {
        spawn('open', ['-R', absPath]);
    } else {
        spawn('xdg-open', [path.dirname(absPath)]);
    }
}

/** The repo-relative path as the repo's file system spells it. */
export async function repoFileIdentity(tree: RepoTreeService, repoId: string, relativePath: string): Promise<string> {
    const root = await repoRootOf(tree, repoId);
    try {
        return resolveFileIdentity(root, relativePath);
    } catch {
        throw new RepoFileActionError('Cannot confirm file identity. Retry opening the file.', 'invalid');
    }
}
