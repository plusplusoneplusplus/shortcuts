/**
 * Repo file actions FileService serves on repo roots besides plain reads and
 * writes: replacing search matches, revealing a file in the OS file manager
 * and resolving a path's on-disk spelling.
 */

import * as child_process from 'child_process';
import * as path from 'path';
import { replaceErrorKind, replaceFilesProblem, resolveFileIdentity, type NativeRepoReplaceFile, type NativeRepoReplaceOptions, type NativeRepoReplaceResult } from '@plusplusoneplusplus/coc-native';
import type { RepoTreeService } from './tree-service';

/** A caller mistake (400 in the old REST answer) or an unknown repo/file (404). */
export class RepoFileActionError extends Error {
    constructor(message: string, readonly kind: 'invalid' | 'not-found') { super(message); }
}

async function repoRootOf(tree: RepoTreeService, repoId: string): Promise<string> {
    const root = await tree.resolveRepoRoot(repoId);
    if (!root) {throw new RepoFileActionError(`Unknown repo: ${repoId}`, 'not-found');}
    return root;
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
    const invalid = replaceFilesProblem(query, files);
    if (invalid) {throw new RepoFileActionError(invalid, 'invalid');}
    await repoRootOf(tree, repoId);
    try {
        return await tree.replaceContent(repoId, query, replacement, files, options);
    } catch (err) {
        const kind = replaceErrorKind(err);
        if (kind) {throw new RepoFileActionError(err instanceof Error ? err.message : String(err), kind);}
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
