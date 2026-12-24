/**
 * The server's own file system for the dashboard, read natively
 * (`rust/core/src/workspaces/server_fs.rs`): the repo folder picker, read-only
 * file reads, and the search for git repos to register. Was coc
 * `server/workspaces/server-fs.ts` and the discovery in `workspace-ops.ts`.
 */

import * as os from 'node:os';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { readAnswer } from './workspace-answer';

/** The slice of the addon this capability needs. */
export interface NativeServerFoldersAddon {
    serverFolderResolve: typeof Bindings.serverFolderResolve;
    serverFolderBrowse: typeof Bindings.serverFolderBrowse;
    serverFileRead: typeof Bindings.serverFileRead;
    workspaceHasGitDirectory: typeof Bindings.workspaceHasGitDirectory;
    workspaceDiscoverRepos: typeof Bindings.workspaceDiscoverRepos;
}

const ADDON_FUNCTIONS: readonly (keyof NativeServerFoldersAddon)[] = [
    'serverFolderResolve', 'serverFolderBrowse', 'serverFileRead', 'workspaceHasGitDirectory', 'workspaceDiscoverRepos',
];

let cached: NativeServerFoldersAddon | undefined;

/** Required capability; a missing or stale addon is a hard error. */
export function loadNativeServerFolders(): NativeServerFoldersAddon {
    if (cached) return cached;
    const addon = loadNativeAddon() as Record<string, unknown> | null;
    if (addon && ADDON_FUNCTIONS.every(name => typeof addon[name] === 'function')) {
        return (cached = addon as unknown as NativeServerFoldersAddon);
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the server folders capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** Why a server file system call failed; `status` is the matching HTTP status. */
export class ServerFsError extends Error {
    constructor(message: string, readonly status: 403 | 404 | 413) { super(message); }
}

export class DiscoverReposError extends Error {}

function answer<T>(json: string): T {
    return readAnswer<T>(json, ({ kind, message, status }) =>
        kind === 'server' ? new ServerFsError(message, status as 404 | 413) : kind === 'discover' ? new DiscoverReposError(message) : undefined);
}

export interface BrowseRoot {
    label: string;
    path: string;
}

export interface BrowseFolderResult {
    path: string;
    parent: string | null;
    entries: Array<{ name: string; type: 'directory'; isGitRepo: boolean }>;
    /** Windows only: the drive roots, and the default WSL distro's home with them. */
    drives?: string[];
    browseRoots?: BrowseRoot[];
}

/** Expand `~` and resolve; an empty path is the home folder. */
export function resolveServerPath(rawPath: string): string {
    return loadNativeServerFolders().serverFolderResolve(rawPath, os.homedir());
}

/** One folder's sub-folders, for the repo folder picker. */
export async function browseServerFolder(rawPath: string, showHidden = false): Promise<BrowseFolderResult> {
    return answer(await loadNativeServerFolders().serverFolderBrowse(resolveServerPath(rawPath), showHidden));
}

export interface ServerFile {
    path: string;
    size: number;
    content: string;
    encoding: 'utf-8' | 'base64';
    mimeType: string;
}

/** Read a file of at most 1 MiB. The caller checks that `path` may be read. */
export async function readServerFile(path: string): Promise<ServerFile> {
    return answer(await loadNativeServerFolders().serverFileRead(path));
}

/** True when a workspace root holds `.git` (a WSL root is read through its share). */
export function hasGitDirectory(rootPath: string): boolean {
    return loadNativeServerFolders().workspaceHasGitDirectory(rootPath);
}

/** Git repos in `dirPath` (itself and direct children) that are not among the `registered` roots. */
export async function findUnregisteredRepos(dirPath: string, registered: string[]): Promise<{ path: string; name: string }[]> {
    return answer(await loadNativeServerFolders().workspaceDiscoverRepos(dirPath, registered));
}
