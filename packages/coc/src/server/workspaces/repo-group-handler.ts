/**
 * Repo-group routes that are still HTTP: group file search and content
 * search, Pull all, the aggregated chat feed and the project files bytes
 * route. Create, read, edit, delete, thread marks and the access snapshot
 * are ProjectService (`rpc/project-service.ts`); `addMember` stays here for
 * the add-project-repo tool.
 */

import type { ExplorerRepoGroupSearchResponse } from '@plusplusoneplusplus/coc-client';
import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import type { NativeRankedFileMatch } from '@plusplusoneplusplus/coc-native';
import { sendJSON } from '../core/api-handler';
import { APIError, handleAPIError, badRequest, notFound } from '../errors';
import type { RepoTreeService } from '../repos/tree-service';
import type { Route } from '../types';
import type { ContentSearchOptions } from '../repos/types';
import {
    GROUP_SEARCH_CONCURRENCY,
    groupSearchSummary,
    mapBounded,
    parseGroupSearchControls,
    partitionGroupMembers,
} from './repo-group-search';
import {
    REPO_GROUP_CONTENT_SEARCH_MAX_RESULTS,
    RepoGroupContentSearchAbortedError,
    searchRepoGroupContent,
} from './repo-group-content-search';
import {
    readRepoGroup,
    resolveRepoGroupMembers,
    updateRepoGroup,
    RepoGroupValidationError,
    type RepoGroupMember,
} from './repo-group-workspace';
import { registerProjectFilesRoutes } from './project-files-handler';
import { startSafePull, type SafePullDepsFactory, type SafePullResult } from '../git/safe-pull';
import {
    buildRepoGroupChatFeed,
    InvalidRepoGroupChatQueryError,
    parseRepoGroupChatFeedQuery,
    StaleRepoGroupCursorError,
    type RepoGroupChatFeedDeps,
} from './repo-group-chat-feed';

/** Minimal broadcast surface of the process WebSocket server. */
interface TopologyBroadcaster {
    broadcastProcessEvent(event: {
        type: 'workspace-topology-changed';
        workspaceId: string;
        action: 'added' | 'updated' | 'removed';
        timestamp: number;
    }): void;
}

export interface RepoGroupRouteDeps {
    /** Live owning-server policy; missing means disabled. */
    getExclusiveWriterEnabled?: () => boolean;
    /** Broadcast workspace topology changes to connected dashboard clients. */
    getWsServer?: () => TopologyBroadcaster | undefined;
    /**
     * Called after a new group workspace is registered so the server can wire
     * runtime services (queue-bridge repo-id map, schedule manager) the same
     * way the startup workspace sweep does for pre-existing workspaces.
     */
    onGroupRegistered?: (ws: WorkspaceInfo) => void | Promise<void>;
    /** Shared native file-index service used by repo and repo-group search. */
    repoTreeService?: Pick<RepoTreeService, 'searchFilesRanked' | 'searchContent'>;
    /** One workspace's queue snapshot for the aggregated chat feed; absent ⇒ history only. */
    readQueue?: RepoGroupChatFeedDeps['readQueue'];
    /** Live bot-managed-conversations flag for history row projection. */
    getBotControlEnabled?: () => boolean;
    /** Binds unattended-pull deps for one member; absent ⇒ Pull all is unavailable. */
    safePullDeps?: SafePullDepsFactory;
    /** A project was created, edited or deleted: re-run chat ownership (`project-chat-ownership.ts`). */
    onProjectsChanged?: () => void;
}

/** Project membership changes other server code makes through the same path as `PATCH /api/repo-groups/:id`. */
export interface RepoGroupMembership {
    /**
     * Add an already-registered repo to a project and return the new members.
     * Throws `RepoGroupValidationError` for an unknown, virtual or existing member,
     * and an Error when the project does not exist.
     */
    addMember(groupId: string, workspaceId: string, options?: { readOnly?: boolean; description?: string }): Promise<RepoGroupMember[]>;
}

/** Members pulled at once by Pull all — bounds SSH/credential prompts and disk load. */
export const REPO_GROUP_PULL_ALL_CONCURRENCY = 3;

/** One member's Pull all result, in member order. */
export interface RepoGroupPullAllResult extends Omit<SafePullResult, 'outcome'> {
    workspaceId: string;
    name?: string;
    outcome: SafePullResult['outcome'] | 'skipped-stale';
}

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

async function searchRepoGroup(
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

/**
 * Parse the group content-search query string.
 *
 * Strict in the same way {@link parseGroupSearchControls} is: a repeated or
 * malformed parameter is the caller's bug, and answering it with a silently
 * different search is worse than a 400. Globs arrive repeated or comma-joined,
 * matching what `buildQueryString` in coc-client emits.
 */
function parseGroupContentSearchQuery(req: Parameters<Route['handler']>[0]):
    | { query: string; limit: number; options: Omit<ContentSearchOptions, 'limit'> }
    | { error: string } {
    const params = new URL(req.url ?? '', 'http://localhost').searchParams;
    const controls = parseGroupSearchControls(
        params,
        REPO_GROUP_CONTENT_SEARCH_MAX_RESULTS,
        REPO_GROUP_CONTENT_SEARCH_MAX_RESULTS,
        ['caseSensitive', 'wholeWord', 'regex', 'includeUntracked'],
    );
    if ('error' in controls) return controls;
    const { query, limit, flags } = controls;

    const fileScopeValues = params.getAll('fileScope');
    if (fileScopeValues.length > 1 || (fileScopeValues.length === 1 && fileScopeValues[0] !== 'tracked')) {
        return { error: 'Invalid fileScope: expected "tracked"' };
    }

    const globs = (name: 'include' | 'exclude'): string[] | undefined => {
        const values = params.getAll(name)
            .flatMap(value => value.split(','))
            .map(value => value.trim())
            .filter(value => value.length > 0);
        return values.length > 0 ? values : undefined;
    };

    return {
        query,
        limit,
        options: {
            caseSensitive: flags.caseSensitive,
            wholeWord: flags.wholeWord,
            regex: flags.regex,
            includeUntracked: flags.includeUntracked,
            ...(fileScopeValues.length === 1 ? { fileScope: 'tracked' as const } : {}),
            ...(globs('include') ? { include: globs('include') } : {}),
            ...(globs('exclude') ? { exclude: globs('exclude') } : {}),
        },
    };
}

export function registerRepoGroupRoutes(
    routes: Route[],
    store: ProcessStore,
    dataDir: string,
    deps: RepoGroupRouteDeps = {},
): RepoGroupMembership {

    function broadcast(workspaceId: string, action: 'added' | 'updated' | 'removed'): void {
        deps.getWsServer?.()?.broadcastProcessEvent({
            type: 'workspace-topology-changed',
            workspaceId,
            action,
            timestamp: Date.now(),
        });
    }

    /** Shared by `PATCH /api/repo-groups/:id` and {@link RepoGroupMembership}: save, notify, return resolved members. */
    async function applyUpdate(id: string, updates: Parameters<typeof updateRepoGroup>[3]) {
        const updated = await updateRepoGroup(dataDir, store, id, updates, { exclusiveWriter: deps.getExclusiveWriterEnabled?.() === true });
        if (!updated) return undefined;
        broadcast(id, 'updated');
        deps.onProjectsChanged?.();
        return { updated, members: await resolveRepoGroupMembers(dataDir, store, id) };
    }

    routes.push({
        method: 'GET',
        pattern: /^\/api\/repo-groups\/([^/]+)\/search$/,
        handler: async (req, res, match) => {
            try {
                const id = decodeURIComponent(match![1]);
                if (!readRepoGroup(dataDir, id)) {
                    return handleAPIError(res, notFound('Project'));
                }
                const parsed = parseGroupSearchControls(
                    new URL(req.url ?? '', 'http://localhost').searchParams,
                    50, 200, ['showIgnored'],
                );
                if ('error' in parsed) {
                    return handleAPIError(res, badRequest(parsed.error));
                }
                if (!deps.repoTreeService) {
                    throw new Error('Project search service is unavailable');
                }
                const members = await resolveRepoGroupMembers(dataDir, store, id);
                sendJSON(
                    res,
                    200,
                    await searchRepoGroup(
                        members,
                        deps.repoTreeService,
                        parsed.query,
                        parsed.limit,
                        parsed.flags.showIgnored,
                    ),
                );
            } catch (err) {
                handleAPIError(res, err);
            }
        },
    });

    // ------------------------------------------------------------------
    // POST /api/repo-groups/:id/git/pull-all — unattended pull --rebase of
    // every live member, current branch only. Waits for every pull to finish.
    // ------------------------------------------------------------------
    routes.push({
        method: 'POST',
        pattern: /^\/api\/repo-groups\/([^/]+)\/git\/pull-all$/,
        handler: async (_req, res, match) => {
            try {
                const id = decodeURIComponent(match![1]);
                if (!readRepoGroup(dataDir, id)) {
                    return handleAPIError(res, notFound('Project'));
                }
                const safePullDeps = deps.safePullDeps;
                if (!safePullDeps) throw new Error('Project pull is unavailable');
                const members = await resolveRepoGroupMembers(dataDir, store, id);
                const results = await mapBounded(members, REPO_GROUP_PULL_ALL_CONCURRENCY,
                    async (member): Promise<RepoGroupPullAllResult> => {
                        const base = { workspaceId: member.workspaceId, ...(member.name ? { name: member.name } : {}) };
                        if (member.stale || !member.rootPath) {
                            return { ...base, outcome: 'skipped-stale', message: member.staleReason ?? 'workspace-removed' };
                        }
                        const { result } = await startSafePull(safePullDeps(member.workspaceId, member.rootPath));
                        return { ...base, ...(await result) };
                    });
                sendJSON(res, 200, { results });
            } catch (err) {
                handleAPIError(res, err);
            }
        },
    });

    // ------------------------------------------------------------------
    // GET /api/repo-groups/:id/chats — read-only aggregated chat feed
    // ------------------------------------------------------------------
    routes.push({
        method: 'GET',
        pattern: /^\/api\/repo-groups\/([^/]+)\/chats$/,
        handler: async (req, res, match) => {
            try {
                const id = decodeURIComponent(match![1]);
                if (!readRepoGroup(dataDir, id)) {
                    return handleAPIError(res, notFound('Project'));
                }
                const query = parseRepoGroupChatFeedQuery(new URL(req.url ?? '', 'http://localhost').searchParams);
                const members = await resolveRepoGroupMembers(dataDir, store, id);
                sendJSON(res, 200, await buildRepoGroupChatFeed(
                    { store, readQueue: deps.readQueue, botControlEnabled: deps.getBotControlEnabled?.() === true },
                    id,
                    members,
                    query,
                ));
            } catch (err) {
                if (err instanceof InvalidRepoGroupChatQueryError) return handleAPIError(res, badRequest(err.message));
                if (err instanceof StaleRepoGroupCursorError) return handleAPIError(res, new APIError(409, err.message, err.code));
                handleAPIError(res, err);
            }
        },
    });

    // ------------------------------------------------------------------
    // GET /api/repo-groups/:id/search/content — one query, every live member
    // ------------------------------------------------------------------
    routes.push({
        method: 'GET',
        pattern: /^\/api\/repo-groups\/([^/]+)\/search\/content$/,
        handler: async (req, res, match) => {
            try {
                const id = decodeURIComponent(match![1]);
                if (!readRepoGroup(dataDir, id)) {
                    return handleAPIError(res, notFound('Project'));
                }
                const parsed = parseGroupContentSearchQuery(req);
                if ('error' in parsed) {
                    return handleAPIError(res, badRequest(parsed.error));
                }
                const service = deps.repoTreeService;
                if (!service) {
                    throw new Error('Project search service is unavailable');
                }
                // The client abandoning the request is how a superseded query
                // stops costing work; there is nobody left to answer either.
                const aborted = { aborted: false };
                req.on('close', () => { aborted.aborted = true; });
                // Membership is resolved per transaction, never cached, so a
                // removed or rebound member cannot be searched under its old id.
                const members = await resolveRepoGroupMembers(dataDir, store, id);
                const result = await searchRepoGroupContent({
                    members,
                    service,
                    query: parsed.query,
                    options: parsed.options,
                    limit: parsed.limit,
                    signal: aborted,
                });
                if (aborted.aborted) return;
                sendJSON(res, 200, result);
            } catch (err) {
                if (err instanceof RepoGroupContentSearchAbortedError) return;
                // A bad regex or glob is the caller's mistake; the addon
                // reports it as InvalidArg exactly as the single-repo route
                // sees it. Member-level failures never reach here — they are
                // reported per member inside the aggregate answer.
                if ((err as { code?: unknown } | null)?.code === 'InvalidArg') {
                    return handleAPIError(res, badRequest(err instanceof Error ? err.message : String(err)));
                }
                handleAPIError(res, err);
            }
        },
    });

    registerProjectFilesRoutes(routes, dataDir);
    return {
        async addMember(groupId, workspaceId, options = {}) {
            const current = readRepoGroup(dataDir, groupId);
            if (!current) throw new Error('Project not found');
            if (current.members.includes(workspaceId)) {
                throw new RepoGroupValidationError(`"${workspaceId}" is already a member of this project`);
            }
            const result = await applyUpdate(groupId, {
                members: [...current.members, workspaceId],
                ...(options.readOnly !== undefined ? { readOnly: { [workspaceId]: options.readOnly } } : {}),
                ...(options.description ? { descriptions: { [workspaceId]: options.description } } : {}),
            });
            if (!result) throw new Error('Project not found');
            return result.members;
        },
    };
}
