/**
 * Remote repo references in a chat prompt, found and rendered natively
 * (`rust/core/src/repo_groups/remote_refs.rs`).
 *
 * The composer's `#` picker lists the repos of every connected remote CoC
 * server next to the local group members. Picking one inserts the plain-text
 * handle `#<repo>@<server-slug>`. At dispatch the turn's prompt is scanned for
 * those handles, each is resolved against the workspace directory, and a
 * short tagged block is appended telling the model which remote repos the user
 * means and how to reach them.
 *
 * The handle is parsed from the prompt rather than sent as a separate field so
 * every dispatch path (first turn, follow-up, queued and buffered follow-ups)
 * gets it with no extra plumbing, and a hand-typed handle works the same way.
 * Was coc `server/workspaces/remote-repo-refs.ts`.
 */

import { runRepoGroupOp } from './repo-groups';

export interface RemoteRepoHandle {
    /** Repo name as typed (matched case-insensitively). */
    repo: string;
    /** Server slug as typed (matched case-insensitively). */
    server: string;
}

/** The part of a workspace directory entry a reference is resolved from. */
export interface RemoteRepoEntry {
    id: string;
    name: string;
    type: string;
    server: string;
    serverKind: string;
    online: boolean;
}

/** Distinct `#repo@server` handles in `prompt`, in order of first appearance. */
export function extractRemoteRepoHandles(prompt: string): RemoteRepoHandle[] {
    // Most prompts hold none: skip the crossing.
    return prompt.includes('#') ? runRepoGroupOp('', { op: 'remoteRepoHandles', prompt }) : [];
}

/**
 * Resolve the prompt's remote repo handles to a tagged prompt block, or
 * `undefined` when the prompt has none, no directory is available, or none of
 * them names a known remote repo. Never throws: a failed lookup only means the
 * model is not told, and the handle stays in the user's text either way. The
 * directory is only consulted when the prompt holds at least one handle.
 */
export async function resolveRemoteRepoRefsBlock(
    directory: { list(): Promise<{ entries: readonly RemoteRepoEntry[] }> } | undefined,
    prompt: string,
): Promise<string | undefined> {
    if (!directory || extractRemoteRepoHandles(prompt).length === 0) return undefined;
    let entries: RemoteRepoEntry[];
    try {
        entries = (await directory.list()).entries.map(({ id, name, type, server, serverKind, online }) => ({ id, name, type, server, serverKind, online }));
    } catch {
        return undefined;
    }
    return runRepoGroupOp('', { op: 'remoteRepoRefs', prompt, entries });
}

/** Append the block to a prompt; identity when there is none. */
export function appendRemoteRepoRefs(prompt: string, block: string | undefined): string {
    return block ? `${prompt}\n\n${block}` : prompt;
}
