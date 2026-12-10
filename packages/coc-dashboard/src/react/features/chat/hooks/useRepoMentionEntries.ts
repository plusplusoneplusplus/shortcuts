/**
 * useRepoMentionEntries — the rows of the composer's `#` picker: the repo
 * group's members, followed by the repos of every online remote CoC server.
 *
 * Remote rows come from the same aggregated repo list the sidebar shows
 * (`ReposContext`), so no extra request is made. They are offered only when
 * the chat's group lives on this server: a remote group's turn is dispatched
 * on that remote, which resolves `#repo@server` handles against its own server
 * registry, not ours.
 */

import { useMemo } from 'react';
import { useReposOptional } from '../../../contexts/ReposContext';
import { parseRemoteCloneKey, getRemoteCloneKey } from '../../../repos/cloneIdentity';
import { isRemoteWorkspace } from '../../../repos/remoteWorkspaceAggregation';
import { isRepoGroupWorkspaceId } from '../../../repos/virtualWorkspaceIds';
import type { RepoGroupMember } from '../../../repos/repoGroupService';
import type { RepoData } from '../../../repos/repoGrouping';
import { remoteServerSlug, type RepoMentionEntry } from '../RepoMentionMenu';

/** Remote repos as picker rows, grouped by server (first-seen server order, then name). */
export function buildRemoteRepoMentionEntries(repos: readonly RepoData[]): RepoMentionEntry[] {
    const byServer = new Map<string, RepoMentionEntry[]>();
    for (const { workspace: ws } of repos) {
        if (!isRemoteWorkspace(ws) || ws.virtual || ws.remote.offline) continue;
        if (isRepoGroupWorkspaceId(ws.id) || !ws.name) continue;
        const label = ws.remote.serverLabel;
        const list = byServer.get(label) ?? [];
        list.push({
            workspaceId: getRemoteCloneKey(ws) ?? ws.id,
            name: ws.name,
            remoteServer: label,
            handle: `${ws.name}@${remoteServerSlug(label)}`,
        });
        byServer.set(label, list);
    }
    return [...byServer.values()].flatMap(list =>
        list.sort((a, b) => a.name!.localeCompare(b.name!)));
}

/**
 * @param members The group's resolved members, or `undefined` while loading
 * (the result stays `undefined` so the picker does not open half-filled).
 * @param workspaceId The chat's workspace (selection id; may be a clone key).
 */
export function useRepoMentionEntries(
    members: RepoGroupMember[] | undefined,
    workspaceId: string | null | undefined,
): RepoMentionEntry[] | undefined {
    const repos = useReposOptional()?.repos;
    const localGroup = !parseRemoteCloneKey(workspaceId ?? undefined);
    const remote = useMemo(
        () => (localGroup && repos ? buildRemoteRepoMentionEntries(repos) : []),
        [localGroup, repos],
    );
    return useMemo(
        () => (members ? [...members, ...remote] : undefined),
        [members, remote],
    );
}
