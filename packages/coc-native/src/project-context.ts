/**
 * Project context, run natively (`rust/core/src/repo_groups/context.rs`):
 * what a project's chats work on, as one typed list.
 *
 *   folder   a folder on this computer (a member workspace with no GitHub or
 *            Azure DevOps remote); it never leaves this computer
 *   github   a GitHub (or GitHub Enterprise) repo, by URL
 *   ado      an Azure DevOps repo, by URL
 *   git      any other git URL
 *
 * Repos come from two places in `group.json`: members whose workspace has a
 * remote URL (the user's own clone), and `remoteRepos` entries added by URL.
 * An entry is linked to a member once a checkout exists on this computer:
 * the user's own clone of the same repo, or one CoC clones into
 * `<dataDir>/clones/<host>/<path>` the first time a chat here needs it (coc's
 * `ProjectRepoClones` runs those). Sandboxes never need that checkout: they
 * clone by URL themselves. Was coc `server/workspaces/project-context.ts`.
 */

import * as os from 'node:os';
import { repoGroupRegistrySnapshot, runRepoGroupOp, withRepoGroupMutation, type RepoGroupRegistry, type RepoGroupWorkspace } from './repo-groups';

export type ProjectContextKind = 'folder' | 'github' | 'ado' | 'git';

/**
 * Where a repo's checkout on this computer stands: `own` the user's clone,
 * `managed` a clone CoC made, `none` not cloned yet, `cloning`, `failed`.
 * Folders are always `own`.
 */
export type ProjectCheckoutState = 'own' | 'managed' | 'none' | 'cloning' | 'failed';

export interface ProjectContextItem {
    /** Member workspace id, or `repo:<key>` for a repo with no checkout here. */
    id: string;
    kind: ProjectContextKind;
    /** `owner/repo`, `org/project/repo`, or the folder name. */
    name: string;
    url?: string;
    /** Browser link to the repo; absent for folders and plain git URLs. */
    webUrl?: string;
    branch?: string;
    workspaceId?: string;
    rootPath?: string;
    readOnly: boolean;
    note?: string;
    checkout: ProjectCheckoutState;
    checkoutError?: string;
    /** True when the member's folder is gone. */
    missing?: boolean;
    /** The computer a folder lives on. */
    machine?: string;
    /** Files pinned from this item for every chat, relative to its checkout. */
    pinnedFiles?: string[];
}

export interface ParsedContextRepo {
    kind: Exclude<ProjectContextKind, 'folder'>;
    /** Lowercased `host/path` with Azure DevOps forms folded together; equal for clones of one repo. */
    key: string;
    name: string;
    webUrl?: string;
    host: string;
    /** Path segments as given (case kept), for the clone folder. */
    segments: string[];
}

/** Clone state of a repo with no checkout here. */
export interface ProjectCloneState {
    status: 'cloning' | 'failed';
    error?: string;
}

export interface AddProjectRepoInput {
    url: string;
    branch?: string;
    readOnly?: boolean;
    note?: string;
}

export interface UpdateProjectContextInput {
    /** `null` or empty goes back to the repo's default branch. */
    branch?: string | null;
    readOnly?: boolean;
    /** `null` or empty clears it. */
    note?: string | null;
}

/** How to get a checkout of a repo on this computer. */
export interface ProjectClonePlan {
    /** Already registered here: the user's own clone, or an earlier managed one. */
    workspaceId?: string;
    /** Folder of the managed clone (absent for the user's own clone), and the repo's name. */
    dest?: string;
    name?: string;
    /** `git` arguments to run first; absent when the clone is there. */
    clone?: string[];
}

/** Runs one change under the project write lock, with the registry as it is then. */
async function change<T>(dataDir: string, store: RepoGroupRegistry, op: { op: string; groupId: string; [key: string]: unknown }): Promise<T> {
    return withRepoGroupMutation(dataDir, async () => runRepoGroupOp<T>(dataDir, { ...op, workspaces: await repoGroupRegistrySnapshot(store) }));
}

/** Parse a repo URL a user typed or a picker returned. Throws `RepoGroupValidationError`. */
export function parseContextRepoUrl(url: string): ParsedContextRepo {
    return runRepoGroupOp('', { op: 'parseContextUrl', url });
}

/**
 * The project's context items: members first (in member order), then repos
 * with no checkout here, whose clone state comes from `clones` by repo key.
 */
export async function listProjectContext(
    dataDir: string,
    store: RepoGroupRegistry,
    groupId: string,
    clones?: { states(): Record<string, ProjectCloneState> },
): Promise<ProjectContextItem[] | undefined> {
    const workspaces = await repoGroupRegistrySnapshot(store);
    return runRepoGroupOp(dataDir, { op: 'contextItems', groupId, workspaces, hostname: os.hostname(), clones: clones?.states() });
}

/**
 * Pin or unpin a file from one of the project's repos or folders. The path is
 * relative to the checkout; pinning a file in a checkout here requires it to
 * exist. `false` when the item is not in the project, `undefined` when the
 * project does not exist.
 */
export function setProjectContextPin(
    dataDir: string, store: RepoGroupRegistry, groupId: string, itemId: string, path: string, pinned: boolean,
): Promise<boolean | undefined> {
    return change(dataDir, store, { op: 'setContextPins', groupId, itemId, path, pinned });
}

/** Replace an item's pinned files; checks and results as {@link setProjectContextPin}. */
export function setProjectContextPins(
    dataDir: string, store: RepoGroupRegistry, groupId: string, itemId: string, pins: readonly string[],
): Promise<boolean | undefined> {
    return change(dataDir, store, { op: 'setContextPins', groupId, itemId, pins });
}

/**
 * Add repos by URL. A repo already in the project is skipped; one the user
 * already cloned and registered on this computer is linked to that clone
 * straight away. Returns the project's items afterwards.
 */
export function addProjectRepos(
    dataDir: string, store: RepoGroupRegistry, groupId: string, inputs: readonly AddProjectRepoInput[],
): Promise<ProjectContextItem[] | undefined> {
    return change(dataDir, store, { op: 'addContextRepos', groupId, inputs, hostname: os.hostname() });
}

/** Change one item's branch, read-only flag or note. `false` when the item is not in the project. */
export function updateProjectContextItem(
    dataDir: string, groupId: string, itemId: string, input: UpdateProjectContextInput, workspaces: readonly RepoGroupWorkspace[] = [],
): Promise<boolean | undefined> {
    return change(dataDir, { getWorkspaces: async () => workspaces }, { op: 'updateContextItem', groupId, itemId, input });
}

/** Take an item out of the project. Clones stay on disk. `false` when the item is not in the project. */
export function removeProjectContextItem(
    dataDir: string, groupId: string, itemId: string, workspaces: readonly RepoGroupWorkspace[] = [],
): Promise<boolean | undefined> {
    return change(dataDir, { getWorkspaces: async () => workspaces }, { op: 'removeContextItem', groupId, itemId });
}

/** What it takes to check the repo at `url` out here; makes the managed clone's parent folder. */
export async function planProjectClone(dataDir: string, store: RepoGroupRegistry, groupId: string, url: string): Promise<ProjectClonePlan> {
    return runRepoGroupOp(dataDir, { op: 'clonePlan', groupId, url, workspaces: await repoGroupRegistrySnapshot(store) });
}

/** Link the project's entry for the repo `key` to its checkout: the member joins with the entry's read-only flag and note. */
export async function linkProjectClone(dataDir: string, groupId: string, key: string, workspaceId: string): Promise<void> {
    await withRepoGroupMutation(dataDir, () => runRepoGroupOp(dataDir, { op: 'linkClone', groupId, key, workspaceId }));
}

/** Remove what a failed clone left, and its parent folders while they are empty. */
export function cleanFailedProjectClone(dataDir: string, dest: string): void {
    runRepoGroupOp(dataDir, { op: 'cleanFailedClone', dest });
}
