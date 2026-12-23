/**
 * Repo-group content search: one query, every live member.
 *
 * The group's owning server answers this, exactly like the group file search
 * next door in `repo-group-handler.ts` — membership is resolved fresh against
 * the registry for the transaction, so a removed or rebound member can never be
 * silently searched under its old identity. Members are addressed by workspace
 * ID and display name only; a root path never leaves this module.
 *
 * Two things make it more than a fan-out:
 *
 *  - **Fair capping.** The group answer is capped at the same 500 matches one
 *    repo may return, so a single huge repository must not spend the whole
 *    budget before the other members contribute. coc-native's
 *    {@link planGroupContentSearch} gives every member an equal share, then hands the share nobody could use
 *    back to the members that still have matches waiting.
 *  - **Partial success.** A member that fails, or is stale, is reported by name
 *    rather than failing the query; the members that did answer stay visible.
 */

import { planGroupContentSearch } from '@plusplusoneplusplus/coc-native';
import type { ExplorerRepoGroupContentSearchMember, ExplorerRepoGroupContentSearchFailure, ExplorerRepoGroupContentSearchResponse } from '@plusplusoneplusplus/coc-shared/coc';
import type { RepoTreeService } from '../repos/tree-service';
import { CONTENT_SEARCH_MAX_RESULTS } from '../repos/types';
import type { ContentMatch, ContentSearchOptions } from '../repos/types';
import { TrackedContentSearchUnavailableError } from '../repos/tree-service';
import type { RepoGroupMember } from './repo-group-workspace';
import { GROUP_SEARCH_CONCURRENCY, mapBounded, partitionGroupMembers } from './repo-group-search';

/** Cap on matches one group query may return, shared with single-repo search. */
export const REPO_GROUP_CONTENT_SEARCH_MAX_RESULTS = CONTENT_SEARCH_MAX_RESULTS;

export { apportionMatchQuota } from '@plusplusoneplusplus/coc-native';

/** How many members may be searched at once. */
export const REPO_GROUP_CONTENT_SEARCH_CONCURRENCY = GROUP_SEARCH_CONCURRENCY;

/** The native-backed service method and shared HTTP response contracts. */
export type GroupContentSearchService = Pick<RepoTreeService, 'searchContent'>;
export type RepoGroupContentSearchMemberResult = ExplorerRepoGroupContentSearchMember;
export type RepoGroupContentSearchFailure = ExplorerRepoGroupContentSearchFailure;
export type RepoGroupContentSearchResult = ExplorerRepoGroupContentSearchResponse;

/** Raised when the caller aborted before the fan-out finished. */
export class RepoGroupContentSearchAbortedError extends Error {
    readonly code = 'REPO_GROUP_CONTENT_SEARCH_ABORTED';
    constructor() {
        super('Project content search was cancelled');
        this.name = 'RepoGroupContentSearchAbortedError';
    }
}

/** `truncated`: the member's own search hit a cap before the group cap was applied. */
type MemberSearch = { matches: ContentMatch[]; truncated: boolean } | { error: string; unavailable: boolean };

/**
 * Search every live member of an already-resolved membership list.
 *
 * `members` must come from `resolveRepoGroupMembers` for this transaction.
 * `signal` is checked before each member starts and again before the answer is
 * assembled, so a superseded query stops costing work as soon as the member in
 * flight returns.
 */
export async function searchRepoGroupContent(input: {
    members: readonly RepoGroupMember[];
    service: GroupContentSearchService;
    query: string;
    options: Omit<ContentSearchOptions, 'limit'>;
    limit?: number;
    concurrency?: number;
    signal?: { aborted: boolean };
}): Promise<RepoGroupContentSearchResult> {
    const { members, service, query, options, signal } = input;
    const limit = Math.min(
        Math.max(input.limit ?? REPO_GROUP_CONTENT_SEARCH_MAX_RESULTS, 1),
        REPO_GROUP_CONTENT_SEARCH_MAX_RESULTS,
    );
    const concurrency = input.concurrency ?? REPO_GROUP_CONTENT_SEARCH_CONCURRENCY;

    const { live } = partitionGroupMembers(members);

    if (live.length > 0 && signal?.aborted) throw new RepoGroupContentSearchAbortedError();

    const searches = await mapBounded(live, concurrency, async ({ member }): Promise<MemberSearch> => {
        if (signal?.aborted) {
            // Not a failure to report — the whole answer is discarded below.
            return { matches: [], truncated: false };
        }
        try {
            // Every member may offer up to the whole cap; the apportionment
            // below, not the member, decides how much of it is kept.
            return await service.searchContent(member.workspaceId, query, { ...options, limit });
        } catch (error) {
            // A bad regex or glob is bad for every member, not a member
            // failure — let it out so the route can answer 400 once.
            if ((error as { code?: unknown } | null)?.code === 'InvalidArg') throw error;
            return {
                error: error instanceof Error ? error.message : String(error),
                unavailable: error instanceof TrackedContentSearchUnavailableError,
            };
        }
    });

    if (live.length > 0 && signal?.aborted) throw new RepoGroupContentSearchAbortedError();

    const { members: results, ...answer } = planGroupContentSearch({
        members,
        searches: searches.map(search => 'error' in search ? search : { matches: search.matches.length, truncated: search.truncated }),
        limit,
    });
    return {
        ...answer,
        members: results.map(({ index, keep, ...member }) => {
            const search = searches[index];
            return { ...member, matches: 'error' in search ? [] : search.matches.slice(0, keep) };
        }),
    };
}
