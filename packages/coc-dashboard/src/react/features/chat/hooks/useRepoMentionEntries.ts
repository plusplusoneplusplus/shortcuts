/**
 * useRepoMentionEntries — the rows of the composer's `#` picker: the repo
 * group's members, followed by the repos of every online remote CoC server.
 *
 * Remote rows are ranked: repos picked most recently first (browser-local
 * history, `repoMentionRecents.ts`), then repos sharing a git remote URL with a
 * group member, then repos with a member's name, then A to Z.
 *
 * Remote rows come from the same aggregated repo list the sidebar shows
 * (`ReposContext`), so no extra request is made. They are offered only when
 * the chat's group lives on this server: a remote group's turn is dispatched
 * on that remote, which resolves `#repo@server` handles against its own server
 * registry, not ours.
 */

import { useEffect, useMemo, useState } from 'react';
import type { Repo } from '@plusplusoneplusplus/coc-api';
import { useReposOptional } from '../../../contexts/ReposContext';
import { parseRemoteCloneKey, getRemoteCloneKey } from '../../../repos/cloneIdentity';
import { isRemoteWorkspace } from '../../../repos/remoteWorkspaceAggregation';
import { isRepoGroupWorkspaceId } from '../../../repos/virtualWorkspaceIds';
import { normalizeRemoteUrl, type RepoData } from '../../../repos/repoGrouping';
import { loadRepoMentionRecents, repoMentionRecentMap, REPO_MENTION_RECENTS_EVENT } from './repoMentionRecents';
import { remoteServerSlug, type RepoMentionEntry } from '../RepoMentionMenu';

/** What the `#` picker knows about the chat's own repos, for ranking remote rows. */
export interface RepoMentionRanking {
    /** Last pick time per remote row id (`remote:<serverId>:<id>`). */
    recents?: ReadonlyMap<string, number>;
    /** Normalized git remote URLs of the group's repos. */
    relatedUrls?: ReadonlySet<string>;
    /** Lower-cased names of the group's repos. */
    relatedNames?: ReadonlySet<string>;
}

function repoRemoteUrl(repo: RepoData): string | null {
    const raw = repo.workspace?.remoteUrl || repo.gitInfo?.remoteUrl;
    if (typeof raw !== 'string' || !raw) return null;
    return normalizeRemoteUrl(raw) || null;
}

interface RankedEntry { entry: RepoMentionEntry; recent: number; related: number }

/** Negative when `a` ranks above `b`: picked more recently, then same remote URL, then same name, then A to Z. */
function compareRanked(a: RankedEntry, b: RankedEntry): number {
    return (b.recent - a.recent)
        || (b.related - a.related)
        || a.entry.name!.localeCompare(b.entry.name!);
}

/**
 * Remote repos as picker rows, grouped by server. Within a server, rows are
 * ordered by {@link compareRanked}; servers are ordered by their best row,
 * keeping first-seen order on a tie (so with no history and no related repo
 * this is first-seen server order, then name).
 */
export function buildRemoteRepoMentionEntries(
    repos: readonly RepoData[],
    ranking: RepoMentionRanking = {},
): RepoMentionEntry[] {
    const byServer = new Map<string, RankedEntry[]>();
    for (const repo of repos) {
        const ws = repo.workspace;
        if (!isRemoteWorkspace(ws) || ws.virtual || ws.remote.offline) continue;
        if (isRepoGroupWorkspaceId(ws.id) || !ws.name) continue;
        const label = ws.remote.serverLabel;
        const list = byServer.get(label) ?? [];
        const workspaceId = getRemoteCloneKey(ws) ?? ws.id;
        const url = repoRemoteUrl(repo);
        const related = url && ranking.relatedUrls?.has(url) ? 2
            : ranking.relatedNames?.has(String(ws.name).toLowerCase()) ? 1
            : 0;
        list.push({
            entry: {
                workspaceId,
                name: ws.name,
                remoteServer: label,
                handle: `${ws.name}@${remoteServerSlug(label)}`,
            },
            recent: ranking.recents?.get(workspaceId) ?? 0,
            related,
        });
        byServer.set(label, list);
    }
    const sections = [...byServer.values()].map(list => list.sort(compareRanked));
    // Array.prototype.sort is stable, so tied servers keep first-seen order.
    sections.sort((a, b) => (b[0].recent - a[0].recent) || (b[0].related - a[0].related));
    return sections.flatMap(list => list.map(r => r.entry));
}

/** A group member as a `#repo` mention row; a removed member has no name and is dropped. */
export function repoMentionEntry(repo: Repo): RepoMentionEntry {
    return {
        workspaceId: repo.id,
        ...(repo.name ? { name: repo.name } : {}),
        stale: repo.missing,
        ...(repo.description ? { description: repo.description } : {}),
    };
}

/** Ranking hints from the group's members: their git remote URLs and names. */
export function buildRepoMentionRelated(
    members: readonly Repo[],
    repos: readonly RepoData[],
): Pick<RepoMentionRanking, 'relatedUrls' | 'relatedNames'> {
    const relatedUrls = new Set<string>();
    const relatedNames = new Set<string>();
    for (const m of members) {
        if (m.name) relatedNames.add(m.name.toLowerCase());
        const repo = repos.find(r => r.workspace?.id === m.id);
        const url = repo && repoRemoteUrl(repo);
        if (url) relatedUrls.add(url);
    }
    return { relatedUrls, relatedNames };
}

/**
 * @param members The group's resolved members, or `undefined` while loading
 * (the result stays `undefined` so the picker does not open half-filled).
 * @param workspaceId The chat's workspace (selection id; may be a clone key).
 */
export function useRepoMentionEntries(
    members: Repo[] | undefined,
    workspaceId: string | null | undefined,
): RepoMentionEntry[] | undefined {
    const repos = useReposOptional()?.repos;
    const localGroup = !parseRemoteCloneKey(workspaceId ?? undefined);
    const [recentsVersion, setRecentsVersion] = useState(0);
    useEffect(() => {
        const bump = () => setRecentsVersion(v => v + 1);
        window.addEventListener(REPO_MENTION_RECENTS_EVENT, bump);
        return () => window.removeEventListener(REPO_MENTION_RECENTS_EVENT, bump);
    }, []);
    const remote = useMemo(
        () => (localGroup && repos
            ? buildRemoteRepoMentionEntries(repos, {
                recents: repoMentionRecentMap(loadRepoMentionRecents()),
                ...buildRepoMentionRelated(members ?? [], repos),
            })
            : []),
        // recentsVersion re-reads the pick history after a pick.
        [localGroup, repos, members, recentsVersion],
    );
    return useMemo(
        () => (members ? [...members.map(repoMentionEntry), ...remote] : undefined),
        [members, remote],
    );
}
