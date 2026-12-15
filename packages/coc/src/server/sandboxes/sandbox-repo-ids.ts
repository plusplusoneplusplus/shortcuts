/**
 * Git repo ids for a sandbox's checkouts: `sandbox-<id>/<repo name>`.
 *
 * A sandbox keeps one worktree per repo under its hidden workspace, which is
 * not a registered repo. These ids let GitService read (and write) each
 * checkout like any repo, and Chat.work_repo_ids name them for a chat.
 */

import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { isSandboxWorkspaceId, readSandboxRecordByWorkspace } from './sandbox-service';

type RecordSource = { getDatabase?(): ReturnType<ProcessStore['getDatabase']> };

/** The repo ids of a sandbox workspace's writable checkouts, in sandbox order. */
export function sandboxRepoIds(store: RecordSource, workspaceId: string): string[] {
    const record = readSandboxRecordByWorkspace(store, workspaceId);
    if (!record) {return [];}
    return record.repos.filter(r => !r.readOnly).map(r => `${workspaceId}/${r.name}`);
}

/**
 * Every checkout folder of a sandbox workspace (read-only ones too), in sandbox
 * order. A sandbox chat runs inside one of them, so a repo-relative path the
 * agent wrote names a file under one of these, not under the sandbox root.
 */
export function sandboxCheckoutRoots(store: RecordSource, workspaceId: string): string[] {
    const record = readSandboxRecordByWorkspace(store, workspaceId);
    return record ? record.repos.flatMap(r => (r.path ? [r.path] : [])) : [];
}

/** The checkout a sandbox repo id names, as a workspace; undefined when it isn't one. */
export function resolveSandboxRepo(store: RecordSource, repoId: string): WorkspaceInfo | undefined {
    const slash = repoId.indexOf('/');
    if (slash <= 0) {return undefined;}
    const workspaceId = repoId.slice(0, slash);
    const name = repoId.slice(slash + 1);
    if (!isSandboxWorkspaceId(workspaceId) || !name) {return undefined;}
    const record = readSandboxRecordByWorkspace(store, workspaceId);
    const repo = record?.repos.find(r => r.name === name);
    if (!record || !repo?.path) {return undefined;}
    return { id: repoId, name, rootPath: repo.path, remoteUrl: repo.url };
}
