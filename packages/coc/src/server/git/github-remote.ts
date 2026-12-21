/**
 * Reading a checkout's GitHub origin: the origin remote URL and its owner/repo.
 */

import { getRemoteUrl } from '@plusplusoneplusplus/coc-native';
import { NativeAddonLoadError } from '@plusplusoneplusplus/coc-native';

export function parseGitHubRemoteUrl(remoteUrl: string, host = 'github.com'): { owner: string; repo: string; url: string } | undefined {
    const trimmed = remoteUrl.trim();
    if (!trimmed) return undefined;

    const normalized = trimmed.replace(/^git\+/, '');
    let owner: string | undefined;
    let repo: string | undefined;

    const scpLike = normalized.match(/^git@([^:]+):([^/]+)\/(.+)$/i);
    if (scpLike) {
        if (scpLike[1].toLowerCase() !== host) return undefined;
        owner = scpLike[2];
        repo = scpLike[3];
    } else {
        try {
            const parsed = new URL(normalized);
            if (parsed.hostname.toLowerCase() !== host || parsed.port) return undefined;
            const parts = parsed.pathname.replace(/^\/+/, '').split('/');
            if (parts.length >= 2) {
                owner = parts[0];
                repo = parts[1];
            }
        } catch {
            return undefined;
        }
    }

    const cleanOwner = owner?.trim();
    const cleanRepo = repo?.trim().replace(/\.git$/i, '');
    if (!cleanOwner || !cleanRepo || cleanOwner.includes('/') || cleanRepo.includes('/')) {
        return undefined;
    }

    return {
        owner: cleanOwner,
        repo: cleanRepo,
        url: `https://${host}/${cleanOwner}/${cleanRepo}`,
    };
}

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
