/** The native git reads with coc's errors, shared by GitService and the test routes. */

import { NativeAddonLoadError, readGit, type GitReads } from '@plusplusoneplusplus/coc-native';
import type { WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { internalError, ruleApiError } from '../errors';

/**
 * Runs one read of a repo. Throws `APIError`s: 400 bad input, 404 not found,
 * 500 a missing native capability, whose message says how to rebuild it.
 */
export async function gitRead<Op extends keyof GitReads>(
    repo: Pick<WorkspaceInfo, 'id' | 'rootPath'>, op: Op, input: GitReads[Op][0], signal?: AbortSignal,
): Promise<GitReads[Op][1]> {
    try {
        return await readGit(repo, op, input, signal);
    } catch (error) {
        throw error instanceof NativeAddonLoadError ? internalError(error.message) : ruleApiError(error);
    }
}
