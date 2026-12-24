/**
 * Both full-text sides of a pull request's changed file, for the Monaco diff
 * viewer: read from local objects, or from bytes a provider API returned.
 * Working-tree, commit and range files are `git-reads.ts`.
 *
 * Content is returned exactly as stored (no line-ending normalization, no
 * trailing-newline trimming). Symlinks, submodules and directories read as
 * binary; a side past 10 MiB is flagged `tooLarge` and never read.
 *
 * Every read goes to `rust/core/src/git_file_content.rs`; git runs on
 * `execGitAsync`'s route. A 400 rejects with {@link GitFileRequestError}, a
 * 404 with {@link GitFileNotFoundError}.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { GitFileRequestError } from './git-file-history';

type NativeGitFileContentAddon = Pick<
    typeof Bindings,
    | 'gitLoadChangedFileContent'
    | 'gitBuildProviderFileContent'
>;

export function loadNativeGitFileContent(): NativeGitFileContentAddon {
    const addon = loadNativeAddon() as Partial<NativeGitFileContentAddon> | null;
    if (typeof addon?.gitLoadChangedFileContent === 'function' && typeof addon.gitBuildProviderFileContent === 'function') {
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

function unwrap<T>(text: string): T {
    const answer = JSON.parse(text) as { value: T } | { badRequest: string } | { notFound: string };
    if ('badRequest' in answer) throw new GitFileRequestError(answer.badRequest);
    if ('notFound' in answer) throw new GitFileNotFoundError(answer.notFound);
    return answer.value;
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
