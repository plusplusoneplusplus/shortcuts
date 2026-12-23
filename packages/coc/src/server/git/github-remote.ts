/** Reading a checkout's origin remote URL. */

import { getRemoteUrl, NativeAddonLoadError } from '@plusplusoneplusplus/coc-native';

/**
 * The repository's `origin` URL, or `undefined` when there is not one.
 *
 * Reading a remote is a configuration lookup, so this starts no child process
 * at all: `getRemoteUrl` opens the repository with `gix` and reads
 * `remote.origin.url` out of it. A repository with no origin, an unreadable
 * one, and a path that is not a repository all answer `undefined`, exactly as
 * the old `git remote get-url origin` did.
 *
 * A broken native addon is the one failure that does not answer `undefined`.
 * It is a broken install rather than a workspace with no remote, and silence
 * here costs a schedule its GitHub binding and a native session its
 * repository filter — neither of which says anything about why.
 */
export async function readGitOriginRemote(rootPath: string): Promise<string | undefined> {
    try {
        const remote = (await getRemoteUrl(rootPath))?.trim();
        return remote ? remote : undefined;
    } catch (err: unknown) {
        if (err instanceof NativeAddonLoadError) {
            throw err;
        }
        return undefined;
    }
}
