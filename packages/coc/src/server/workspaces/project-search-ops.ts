/**
 * Project search: one query over every live member repo of a project (a repo
 * group). FileService.SearchFiles on a ROOT_KIND_PROJECT root answers with it
 * (`rpc/file-service.ts`); membership is resolved fresh per call, so a removed
 * or rebound member is never searched under its old id.
 */

import type { ExplorerRepoGroupSearchResponse } from '@plusplusoneplusplus/coc-shared/coc';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { NativeRankedFileMatch } from '@plusplusoneplusplus/coc-native';
import type { RepoTreeService } from '../repos/tree-service';
import type { ContentSearchOptions } from '../repos/types';
import { GROUP_SEARCH_CONCURRENCY, groupSearchSummary, mapBounded, partitionGroupMembers } from './repo-group-search';
import {
    REPO_GROUP_CONTENT_SEARCH_MAX_RESULTS,
    searchRepoGroupContent,
    type RepoGroupContentSearchResult,
} from './repo-group-content-search';
import { readRepoGroup, resolveRepoGroupMembers } from './repo-group-workspace';

/** Name-search default and cap per project query. */
export const PROJECT_NAME_SEARCH_DEFAULT_LIMIT = 50;
export const PROJECT_NAME_SEARCH_MAX_LIMIT = 200;

export type RepoGroupSearchResult = ExplorerRepoGroupSearchResponse;

interface RankedGroupCandidate extends NativeRankedFileMatch {
    workspaceId: string;
    repoName: string;
    memberIndex: number;
}

function compareGroupCandidates(a: RankedGroupCandidate, b: RankedGroupCandidate): number {
    return (
        b.ranking.tier - a.ranking.tier ||
        b.score - a.score ||
        a.ranking.targetLen - b.ranking.targetLen ||
        a.ranking.pathLen - b.ranking.pathLen ||
        a.memberIndex - b.memberIndex ||
        a.ranking.snapshotIndex - b.ranking.snapshotIndex
    );
}

export async function searchRepoGroup(
    members: Awaited<ReturnType<typeof resolveRepoGroupMembers>>,
    service: Pick<RepoTreeService, 'searchFilesRanked'>,
    query: string,
    limit: number,
    showIgnored: boolean,
): Promise<RepoGroupSearchResult> {
    const { live } = partitionGroupMembers(members);
    const searches = await mapBounded(live, GROUP_SEARCH_CONCURRENCY, async ({ member, memberIndex }) => {
        try {
            const matches = await service.searchFilesRanked(member.workspaceId, query, { limit, showIgnored });
            return matches.map((match): RankedGroupCandidate => ({
                ...match,
                workspaceId: member.workspaceId,
                repoName: member.name,
                memberIndex,
            }));
        } catch {
            return undefined;
        }
    });
    const results = searches
        .flatMap(matches => matches ?? [])
        .sort(compareGroupCandidates)
        .slice(0, limit)
        .map(({ workspaceId, repoName, path, score, indices }) => ({
            workspaceId,
            repoName,
            path,
            score,
            indices,
        }));
    const failed = searches.filter(matches => matches === undefined).length;
    return { ...groupSearchSummary(members.length, live.length, failed), results };
}


/** Raised for a project id the server does not know. */
export class ProjectSearchNotFoundError extends Error {
    constructor(id: string) { super(`Project not found: ${id}`); this.name = 'ProjectSearchNotFoundError'; }
}

export interface ProjectSearchOps {
    /** Fuzzy file-name search across members; `limit` 0 = default 50, at most 200. */
    searchNames(projectId: string, query: string, options: { limit?: number; showIgnored?: boolean }): Promise<RepoGroupSearchResult>;
    /** Text search across members, the cap shared fairly; `limit` 0 = 500, at most 500. */
    searchContent(
        projectId: string,
        query: string,
        options: Omit<ContentSearchOptions, 'limit'> & { limit?: number; signal?: { aborted: boolean } },
    ): Promise<RepoGroupContentSearchResult>;
}

export function createProjectSearchOps(deps: {
    dataDir: string;
    store: ProcessStore;
    tree: Pick<RepoTreeService, 'searchFilesRanked' | 'searchContent'>;
}): ProjectSearchOps {
    const membersOf = async (projectId: string) => {
        if (!readRepoGroup(deps.dataDir, projectId)) {throw new ProjectSearchNotFoundError(projectId);}
        return resolveRepoGroupMembers(deps.dataDir, deps.store, projectId);
    };
    return {
        async searchNames(projectId, query, options) {
            const members = await membersOf(projectId);
            const limit = Math.min(Math.max(options.limit || PROJECT_NAME_SEARCH_DEFAULT_LIMIT, 1), PROJECT_NAME_SEARCH_MAX_LIMIT);
            return searchRepoGroup(members, deps.tree, query, limit, options.showIgnored === true);
        },
        async searchContent(projectId, query, options) {
            const members = await membersOf(projectId);
            const { limit, signal, ...rest } = options;
            return searchRepoGroupContent({
                members,
                service: deps.tree,
                query,
                options: rest,
                limit: limit || REPO_GROUP_CONTENT_SEARCH_MAX_RESULTS,
                signal,
            });
        },
    };
}
