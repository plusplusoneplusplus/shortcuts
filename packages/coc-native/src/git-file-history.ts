/**
 * The working-tree path rules every per-file git read shares
 * (`rust/core/src/git_file_history.rs`), and the shapes of a file's history
 * and blame, which `git-reads.ts` loads.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

type NativeGitFileHistoryAddon = Pick<
    typeof Bindings,
    | 'gitResolveWorkingTreePath'
    | 'gitToRepoRelative'
>;

export function loadNativeGitFileHistory(): NativeGitFileHistoryAddon {
    const addon = loadNativeAddon() as Partial<NativeGitFileHistoryAddon> | null;
    if (typeof addon?.gitToRepoRelative === 'function' && typeof addon.gitResolveWorkingTreePath === 'function') {
        return addon as NativeGitFileHistoryAddon;
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the git file history capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** A request the caller should answer with 400, with this message. */
export class GitFileRequestError extends Error {
    readonly code = 'GIT_FILE_BAD_REQUEST';

    constructor(message: string) {
        super(message);
        this.name = 'GitFileRequestError';
    }
}

export interface FileHistoryCommit {
    hash: string;
    shortHash: string;
    subject: string;
    author: string;
    authorEmail: string;
    date: string;
    /** The file's path in this commit. */
    path: string;
    /** The path before this commit when it renamed or copied the file. */
    oldPath?: string;
    /** Single-letter git status (A, M, D, R, C, ...); empty for a merge without a file diff. */
    status: string;
}

export interface FileHistoryPage {
    commits: FileHistoryCommit[];
    hasMore: boolean;
}

export interface FileBlameCommit {
    hash: string;
    shortHash: string;
    subject: string;
    author: string;
    authorEmail: string;
    date: string;
    /** The file's path in this commit. */
    path: string;
}

export interface FileBlameLine {
    hash: string;
    /**
     * The line's text at HEAD, without its line ending. Git output is trimmed,
     * so the last line may lose trailing whitespace.
     */
    text: string;
}

export interface FileBlame {
    /** One entry per line of the file at HEAD; empty when HEAD has no such file. */
    lines: FileBlameLine[];
    commits: Record<string, FileBlameCommit>;
}

function flavour(platform: NodeJS.Platform | undefined): boolean | undefined {
    return platform === undefined ? undefined : platform === 'win32';
}

/** Repository-relative, forward-slash path — the spelling git's pathspecs and tree lookups take. */
export function toRepoRelative(repoRoot: string, absPath: string, platform?: NodeJS.Platform): string {
    return loadNativeGitFileHistory().gitToRepoRelative(repoRoot, absPath, flavour(platform));
}

/**
 * Resolve a caller-supplied path against the workspace root.
 * Returns `null` for a path that escapes the root or names the root itself.
 */
export function resolveWorkingTreePath(repoRoot: string, filePath: string, platform?: NodeJS.Platform): string | null {
    return loadNativeGitFileHistory().gitResolveWorkingTreePath(repoRoot, filePath, flavour(platform)) ?? null;
}
