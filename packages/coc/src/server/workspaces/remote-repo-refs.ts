/**
 * Remote repo references in a chat prompt.
 *
 * The composer's `#` picker lists the repos of every connected remote CoC
 * server next to the local group members. Picking one inserts the plain-text
 * handle `#<repo>@<server-slug>`. At dispatch the turn's prompt is scanned for
 * those handles, each is resolved against the {@link WorkspaceDirectory}, and a
 * short tagged block is appended telling the model which remote repos the user
 * means and how to reach them.
 *
 * A remote repo's files are not on this machine, so the block grants nothing:
 * it names the repo, its server and its `remote:<serverId>:<workspaceId>`
 * workspace id, which `send_to_conversation`, `list_workspaces` and
 * `get_conversation` already accept. No paths, URLs or hosts are included.
 *
 * The handle is parsed from the prompt rather than sent as a separate field so
 * every dispatch path (first turn, follow-up, queued and buffered follow-ups)
 * gets it with no extra plumbing, and a hand-typed handle works the same way.
 * The directory is only consulted when the prompt holds at least one handle.
 */

import { tagBlock } from '../executors/prompt-tags';
import type { WorkspaceDirectory, WorkspaceDirectoryEntry } from '../servers/workspace-directory';

/** Tag wrapping the appended listing in the outgoing prompt. */
export const REMOTE_REPO_REFS_TAG = 'remote_repo_refs';

/** Characters allowed in each half of a `#repo@server` handle. */
const HANDLE_PART = '[A-Za-z0-9_.-]+';
const HANDLE_PATTERN = new RegExp(`(?:^|\\s)#(${HANDLE_PART})@(${HANDLE_PART})(?=$|[\\s,;:!?)\\]])`, 'g');

/**
 * Slug of a server display name as it appears after `@` in a handle:
 * lower-case, with every run of characters outside `[a-z0-9_.-]` collapsed to
 * one `-`. The dashboard uses the same rule (`remoteServerSlug`).
 */
export function remoteServerSlug(serverName: string): string {
    return serverName
        .toLowerCase()
        .replace(/[^a-z0-9_.-]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'server';
}

export interface RemoteRepoHandle {
    /** Repo name as typed (matched case-insensitively). */
    repo: string;
    /** Server slug as typed (matched case-insensitively). */
    server: string;
}

/** Distinct `#repo@server` handles in `prompt`, in order of first appearance. */
export function extractRemoteRepoHandles(prompt: string): RemoteRepoHandle[] {
    const seen = new Set<string>();
    const handles: RemoteRepoHandle[] = [];
    for (const match of prompt.matchAll(HANDLE_PATTERN)) {
        // A trailing `.` is sentence punctuation, not part of the name.
        const repo = match[1];
        const server = match[2].replace(/\.+$/, '');
        if (!server) {continue;}
        const key = `${repo.toLowerCase()}@${server.toLowerCase()}`;
        if (seen.has(key)) {continue;}
        seen.add(key);
        handles.push({ repo, server });
    }
    return handles;
}

/**
 * Resolve the prompt's remote repo handles to a tagged prompt block, or
 * `undefined` when the prompt has none, no directory is available, or none of
 * them names a known remote repo. Never throws: a failed lookup only means the
 * model is not told, and the handle stays in the user's text either way.
 */
export async function resolveRemoteRepoRefsBlock(
    directory: Pick<WorkspaceDirectory, 'list'> | undefined,
    prompt: string,
): Promise<string | undefined> {
    if (!directory) {return undefined;}
    const handles = extractRemoteRepoHandles(prompt);
    if (handles.length === 0) {return undefined;}

    let entries: WorkspaceDirectoryEntry[];
    try {
        entries = (await directory.list()).entries;
    } catch {
        return undefined;
    }
    const remoteRepos = entries.filter(e => e.serverKind !== 'local' && e.type === 'repo');

    const lines: string[] = [];
    for (const handle of handles) {
        const repo = handle.repo.toLowerCase();
        const server = handle.server.toLowerCase();
        const matches = remoteRepos.filter(e =>
            e.name.toLowerCase() === repo && remoteServerSlug(e.server) === server);
        for (const entry of matches) {
            const status = entry.online ? '' : ' (server offline)';
            lines.push(`- #${handle.repo}@${handle.server}: repo "${entry.name}" on remote server "${entry.server}" [workspace_id=${entry.id}]${status}`);
        }
    }
    if (lines.length === 0) {return undefined;}

    return tagBlock(REMOTE_REPO_REFS_TAG, [
        'The user referenced these repos on remote CoC servers. Their files are not on this machine, so do not look for them locally.',
        'To work in one, call send_to_conversation with its workspace_id (start a chat there, or post to an existing one); use list_workspaces and get_conversation to look around.',
        ...lines,
    ].join('\n'));
}

/** Append the block to a prompt; identity when there is none. */
export function appendRemoteRepoRefs(prompt: string, block: string | undefined): string {
    return block ? `${prompt}\n\n${block}` : prompt;
}
