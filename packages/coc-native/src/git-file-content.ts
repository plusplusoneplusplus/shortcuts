/**
 * Both full-text sides of one changed file, for the Monaco diff viewer. Was
 * coc's `server/git/working-tree-file-content.ts`, `server/git/ref-file-content.ts`
 * and the local-object and provider-result parts of
 * `server/git/pull-request-file-content.ts`.
 *
 * - working tree: `unstaged` → index vs disk, `staged` → HEAD vs index,
 *   `untracked` → nothing vs disk;
 * - a commit against its first parent, a branch range against its merge base,
 *   a pull request's base and head from local objects;
 * - bytes a provider API returned.
 *
 * Content is returned exactly as stored (no line-ending normalization, no
 * trailing-newline trimming). Symlinks, submodules and directories read as
 * binary; a side past 10 MiB is flagged `tooLarge` and never read.
 *
 * Every read goes to `rust/core/src/git_file_content.rs`; git runs on
 * `execGitAsync`'s route. A 400 rejects with {@link GitFileRequestError}, a
 * 404 with {@link GitFileNotFoundError}. Caching stays with the caller's
 * {@link FileContentCache}, keyed as before.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { GitFileRequestError } from './git-file-history';

type NativeGitFileContentAddon = Pick<
    typeof Bindings,
    | 'gitResolveWorkingTreeContent'
    | 'gitBuildWorkingTreeContent'
    | 'gitResolveCommitFileRefs'
    | 'gitResolveBranchRangeRefs'
    | 'gitLoadChangedFileContent'
    | 'gitSnapshotMatchesWorkingCopy'
    | 'gitBuildProviderFileContent'
>;

export function loadNativeGitFileContent(): NativeGitFileContentAddon {
    const addon = loadNativeAddon() as Partial<NativeGitFileContentAddon> | null;
    if (typeof addon?.gitResolveWorkingTreeContent === 'function' && typeof addon.gitBuildProviderFileContent === 'function') {
        return addon as NativeGitFileContentAddon;
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the git file content capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** A read the caller should answer with 404 (`<resource> not found`). */
export class GitFileNotFoundError extends Error {
    readonly code = 'GIT_FILE_NOT_FOUND';

    constructor(readonly resource: string) {
        super(`${resource} not found`);
        this.name = 'GitFileNotFoundError';
    }
}

export type WorkingTreeContentStage = 'staged' | 'unstaged' | 'untracked';

export const WORKING_TREE_CONTENT_STAGES: readonly WorkingTreeContentStage[] = ['staged', 'unstaged', 'untracked'];

/** Same guard as the commit file-content route. */
export const MAX_WORKING_TREE_CONTENT_BYTES = 10 * 1024 * 1024;

export interface WorkingTreeFileSide {
    content: string;
    /** Resolved commit hash, `INDEX`, `WORKTREE`, or `''` when there is no ref at all. */
    ref: string;
    exists: boolean;
}

export interface WorkingTreeFileContent {
    path: string;
    fileName: string;
    language: string;
    base: WorkingTreeFileSide;
    head: WorkingTreeFileSide;
    binary: boolean;
    tooLarge: boolean;
    /** The snapshot's new side equals the exact bytes on disk. */
    modifiedMatchesWorkingCopy?: boolean;
}

export interface WorkingTreeContentRequest {
    /** Path as the caller spelled it; echoed back in the response. */
    requestPath: string;
    /** Absolute path of the file (the change list's `filePath`). */
    absPath: string;
    /** Absolute path the base side is read from — differs from `absPath` for a rename. */
    baseAbsPath: string;
    repoRoot: string;
    stage: WorkingTreeContentStage;
}

/** The slice of coc's `GitCacheService` the content reads use. */
export interface FileContentCache {
    get<T>(key: string): T | undefined;
    set(key: string, value: unknown): void;
    deletePrefix(prefix: string): void;
}

export interface FileContentCacheScope {
    service: FileContentCache;
    workspaceId: string;
}

function unwrap<T>(text: string): T {
    const answer = JSON.parse(text) as { value: T } | { badRequest: string } | { notFound: string };
    if ('badRequest' in answer) throw new GitFileRequestError(answer.badRequest);
    if ('notFound' in answer) throw new GitFileNotFoundError(answer.notFound);
    return answer.value;
}

/**
 * Read both sides of a working-tree change.
 *
 * With a cache, entries are keyed on a fingerprint of the blob ids and disk
 * `lstat` the sides resolve to, so a disk edit, a re-stage, or a new HEAD
 * misses. At most one entry per (workspace, stage, file) is kept: a new
 * fingerprint evicts the stale one rather than accumulating content.
 */
export async function loadWorkingTreeFileContent(
    req: WorkingTreeContentRequest,
    cache?: FileContentCacheScope,
): Promise<WorkingTreeFileContent> {
    const native = loadNativeGitFileContent();
    const sources = await native.gitResolveWorkingTreeContent(req.repoRoot, req.absPath, req.baseAbsPath, req.stage);
    const build = async () => JSON.parse(
        await native.gitBuildWorkingTreeContent(req.repoRoot, req.requestPath, req.absPath, sources),
    ) as WorkingTreeFileContent;
    if (!cache) return build();

    const { fingerprint } = JSON.parse(sources) as { fingerprint: string };
    const prefix = `${cache.workspaceId}:wt-file-content:${req.stage}:${req.absPath}:`;
    const key = `${prefix}${fingerprint}`;
    const cached = cache.service.get<WorkingTreeFileContent>(key);
    if (cached) return { ...cached, path: req.requestPath };

    const result = await build();
    cache.service.deletePrefix(prefix);
    cache.service.set(key, result);
    return result;
}

/**
 * Whether a snapshot's new side equals the working copy's exact bytes, whichever
 * commit HEAD is on: the language server then sees exactly the text shown.
 * Eligibility is live workspace state, never part of the cached snapshot.
 */
export async function snapshotMatchesWorkingCopy(
    repoRoot: string,
    filePath: string,
    content: WorkingTreeFileContent,
): Promise<boolean> {
    if (content.binary || content.tooLarge || !content.head.exists) return false;
    return unwrap<boolean>(await loadNativeGitFileContent().gitSnapshotMatchesWorkingCopy(repoRoot, filePath, content.head.content));
}

interface ResolvedRefs {
    filePath: string;
    headRef: string;
    baseRef: string;
}

/** A commit's file against the commit's first parent (nothing for a root commit). */
export async function loadCommitFileDiffContent(
    repoRoot: string,
    workspaceId: string,
    hash: string,
    requestPath: string,
    cache: FileContentCache,
): Promise<WorkingTreeFileContent> {
    const native = loadNativeGitFileContent();
    const refs = unwrap<ResolvedRefs>(await native.gitResolveCommitFileRefs(repoRoot, hash, requestPath));
    const cacheKey = `${workspaceId}:commit-file-diff-content:${refs.headRef}:${refs.filePath}`;
    const cached = cache.get<WorkingTreeFileContent>(cacheKey);
    if (cached) return {
        ...cached, path: requestPath,
        modifiedMatchesWorkingCopy: await snapshotMatchesWorkingCopy(repoRoot, refs.filePath, cached),
    };
    const result = unwrap<WorkingTreeFileContent>(await native.gitLoadChangedFileContent(
        repoRoot, requestPath, refs.filePath, refs.baseRef, refs.headRef, 'commit',
    ));
    cache.set(cacheKey, result);
    return { ...result, modifiedMatchesWorkingCopy: await snapshotMatchesWorkingCopy(repoRoot, refs.filePath, result) };
}

/** A branch-range file: HEAD against its merge base with `baseRef`. */
export async function loadBranchRangeFileDiffContent(
    repoRoot: string,
    workspaceId: string,
    baseMode: 'default-branch' | 'upstream',
    baseRef: string,
    requestPath: string,
    cache: FileContentCache,
): Promise<WorkingTreeFileContent> {
    const native = loadNativeGitFileContent();
    const refs = unwrap<ResolvedRefs>(await native.gitResolveBranchRangeRefs(repoRoot, baseRef, requestPath));
    const prefix = `${workspaceId}:branch-range-file-diff-content:${baseMode}:${refs.filePath}:`;
    const cacheKey = `${prefix}${refs.baseRef}:${refs.headRef}`;
    const cached = cache.get<WorkingTreeFileContent>(cacheKey);
    if (cached) return {
        ...cached, path: requestPath,
        modifiedMatchesWorkingCopy: await snapshotMatchesWorkingCopy(repoRoot, refs.filePath, cached),
    };
    const result = unwrap<WorkingTreeFileContent>(await native.gitLoadChangedFileContent(
        repoRoot, requestPath, refs.filePath, refs.baseRef, refs.headRef, 'branch-range',
    ));
    cache.deletePrefix(prefix);
    cache.set(cacheKey, result);
    return { ...result, modifiedMatchesWorkingCopy: await snapshotMatchesWorkingCopy(repoRoot, refs.filePath, result) };
}

/**
 * A pull request's changed file read from local objects; `null` when either
 * commit is not in the clone. `filePath` is the repository-relative path.
 */
export async function loadPullRequestLocalFileContent(
    repoRoot: string,
    requestPath: string,
    filePath: string,
    baseSha: string,
    headSha: string,
): Promise<WorkingTreeFileContent | null> {
    return unwrap<WorkingTreeFileContent | null>(await loadNativeGitFileContent().gitLoadChangedFileContent(
        repoRoot, requestPath, filePath, baseSha, headSha, 'pull-request',
    ));
}

/** Both sides fetched through a provider API (`null`: the side is absent). */
export function buildProviderFileContent(
    requestPath: string,
    baseSha: string,
    headSha: string,
    base: Uint8Array | null,
    head: Uint8Array | null,
): WorkingTreeFileContent {
    const buffer = (bytes: Uint8Array | null) => (bytes === null ? null : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    return JSON.parse(loadNativeGitFileContent().gitBuildProviderFileContent(
        requestPath, baseSha, headSha, buffer(base), buffer(head),
    )) as WorkingTreeFileContent;
}
