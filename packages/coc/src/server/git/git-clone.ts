/**
 * Cloning an arbitrary git URL into a parent folder on this server, for
 * GitService Run{clone} (the clone dialog) and the notes git service.
 */

import * as path from 'path';
import { execGitAsync } from '@plusplusoneplusplus/coc-native';
import { GIT_MAX_BUFFER } from '../routes/api-shared';

export function deriveDefaultCloneDirectoryName(gitUrl: string): string {
    const trimmed = gitUrl.trim().replace(/[?#].*$/, '').replace(/[\/\\]+$/, '');
    const lastSeparator = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'), trimmed.lastIndexOf(':'));
    const lastPart = trimmed.slice(lastSeparator + 1);
    return lastPart.endsWith('.git') ? lastPart.slice(0, -4) : lastPart;
}

/**
 * Run `git clone` with `parentDir` as the working directory.
 *
 * A clone is a network operation, so it shells out to the git CLI: that is
 * what lets credential helpers, SSH agents and 2FA behave exactly as they do
 * when a human runs git. `execGitAsync` runs `git -C <parentDir> clone …`.
 *
 * `timeout: 0` is deliberate: every other git call in the server is capped,
 * but a clone is bounded by how big the repository is and how fast the
 * network is, and no wall-clock number is right for both a 2 MB repo and a
 * 2 GB one.
 *
 * Rejects with `git clone <url> failed: <stderr>`, which the caller shows to
 * the user verbatim.
 */
export async function cloneRepository(gitArgs: string[], parentDir: string): Promise<void> {
    await execGitAsync(gitArgs, parentDir, { maxBuffer: GIT_MAX_BUFFER, timeout: 0 });
}

export interface CloneRequest {
    url: string;
    parentDir: string;
    /** Target folder name; blank = the name git derives from the URL. */
    dirName?: string;
}

/**
 * Clone `url` into `parentDir` (relative paths resolve against the server's
 * working directory) and return the clone's absolute path. A custom `dirName`
 * is passed to git as the extra positional argument.
 */
export async function cloneInto(req: CloneRequest): Promise<string> {
    const gitUrl = req.url.trim();
    const parentDir = path.resolve(req.parentDir);
    const customDirName = req.dirName?.trim() || null;
    await cloneRepository(customDirName ? ['clone', gitUrl, customDirName] : ['clone', gitUrl], parentDir);
    return path.join(parentDir, customDirName ?? deriveDefaultCloneDirectoryName(gitUrl));
}
