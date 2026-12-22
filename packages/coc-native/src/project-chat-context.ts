/**
 * What a chat is told about its project, built natively
 * (`rust/core/src/repo_groups/chat_context.rs`): a tagged prompt section with
 * the project's repos, instructions and files, and the folders the provider
 * may write or only read. coc's `repo-group-chat-context.ts` picks the kind,
 * clones missing repos first and decides which turns carry the section.
 */

import * as os from 'node:os';
import { repoGroupRegistrySnapshot, runRepoGroupOp, type RepoGroupRegistry } from './repo-groups';

export interface RepoGroupChatContext {
    /** Tagged prompt section mapping live member IDs to names, roots and descriptions. */
    promptBlock: string;
    /** Live member root paths, in membership order. */
    additionalDirectories: string[];
    /** Live member roots whose writes must be blocked by the provider sandbox. */
    readOnlyDirectories: string[];
}

/** The part of a sandbox's record its chat is told about. */
export interface SandboxChatSource {
    status: string;
    branch: string;
    repos: ReadonlyArray<{ name: string; path: string; readOnly?: boolean; baseRef?: string; pullRequest?: { url: string; state?: string } }>;
    available?: ReadonlyArray<{ name: string; url: string; readOnly?: boolean }>;
    local?: boolean;
    origin?: { project?: string; instructions?: string };
}

/**
 * A chat in the project itself. `cloneFailures` are the repos that could not
 * be cloned for it. `undefined` when the project does not exist.
 */
export async function projectChatContext(
    dataDir: string, store: RepoGroupRegistry, groupId: string, cloneFailures: ReadonlyArray<{ name: string; error: string }> = [],
): Promise<RepoGroupChatContext | undefined> {
    const workspaces = await repoGroupRegistrySnapshot(store);
    return runRepoGroupOp(dataDir, { op: 'chatContext', groupId, cloneFailures, hostname: os.hostname(), workspaces });
}

/**
 * A chat opened directly in a repo that belongs to projects: the read-only
 * members of those projects stay read-only here too. `undefined` when no
 * project marks another repo read-only.
 */
export async function memberRepoChatContext(dataDir: string, store: RepoGroupRegistry, workspaceId: string): Promise<RepoGroupChatContext | undefined> {
    return runRepoGroupOp(dataDir, { op: 'memberChatContext', workspaceId, workspaces: await repoGroupRegistrySnapshot(store) });
}

/**
 * A sandbox's chat: the repos it can still add, how it opens PRs, its
 * project's instructions and, when the sandbox is local, the project files
 * folder (created on demand). `undefined` when there is nothing to tell.
 */
export function sandboxChatContext(dataDir: string, sandbox: SandboxChatSource): RepoGroupChatContext | undefined {
    const { status, branch, repos, available, local, origin } = sandbox;
    return runRepoGroupOp(dataDir, { op: 'sandboxChatContext', sandbox: { status, branch, repos, available, local, origin } });
}
