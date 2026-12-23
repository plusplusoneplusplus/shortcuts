/**
 * One file's history and blame on the current branch, and the working-tree
 * path rules every per-file git read shares. Was coc's
 * `server/git/file-history.ts`, `server/git/file-blame.ts` and the path
 * helpers of `server/git/working-tree-file-content.ts`.
 *
 * Every call goes to `rust/core/src/git_file_history.rs`; git runs on
 * `execGitAsync`'s route. A bad request (a path outside the workspace, or a
 * git failure the routes answer with 400) rejects with
 * {@link GitFileRequestError}, which coc maps onto its `badRequest`.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

type NativeGitFileHistoryAddon = Pick<
    typeof Bindings,
    | 'gitResolveWorkingTreePath'
    | 'gitToRepoRelative'
    | 'gitLoadFileHistory'
    | 'gitLoadFileBlame'
    | 'gitLoadRenamedCommitFilePatch'
>;

export function loadNativeGitFileHistory(): NativeGitFileHistoryAddon {
    const addon = loadNativeAddon() as Partial<NativeGitFileHistoryAddon> | null;
    if (typeof addon?.gitLoadFileHistory === 'function' && typeof addon.gitResolveWorkingTreePath === 'function') {
        return addon as NativeGitFileHistoryAddon;
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the git file history capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** A request the caller should answer with 400, carrying the old message. */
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

function unwrap<T>(text: string): T {
    const answer = JSON.parse(text) as { value: T } | { badRequest: string };
    if ('badRequest' in answer) throw new GitFileRequestError(answer.badRequest);
    return answer.value;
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

/**
 * A page of one file's history: `git log --follow` from HEAD, newest first,
 * with the file's path at each commit. A repository without commits has none.
 */
export async function loadFileHistory(
    repoRoot: string,
    requestPath: string,
    page: { limit: number; skip: number },
): Promise<FileHistoryPage> {
    return unwrap(await loadNativeGitFileHistory().gitLoadFileHistory(repoRoot, requestPath, page.limit, page.skip));
}

/** Blame of one file at HEAD: one entry per line, whole-file renames followed. */
export async function loadFileBlame(repoRoot: string, requestPath: string): Promise<FileBlame> {
    return unwrap(await loadNativeGitFileHistory().gitLoadFileBlame(repoRoot, requestPath));
}

/**
 * Full-context patch for a commit that renamed or copied a file. Naming both
 * paths lets git pair them, where a single-path read shows an added file.
 */
export async function loadRenamedCommitFilePatch(
    repoRoot: string,
    hash: string,
    oldPath: string,
    filePath: string,
): Promise<{ diff: string }> {
    const diff = unwrap<string>(await loadNativeGitFileHistory().gitLoadRenamedCommitFilePatch(repoRoot, hash, oldPath, filePath));
    return { diff };
}
