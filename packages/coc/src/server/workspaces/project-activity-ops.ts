/**
 * A project's (repo group's) cross-repo activity, served over RPC:
 * ChatService.ListChats `project_feed` (the aggregated chat feed of the
 * project and every member repo) and GitService.Run `pull_all` (unattended
 * pull --rebase of every live member, current branch only).
 */

import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { RepoGroupChatFeedResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { mapBounded } from './repo-group-search';
import { readRepoGroup, resolveRepoGroupMembers } from './repo-group-workspace';
import type { SafePullResult } from '@plusplusoneplusplus/coc-native';
import { startSafePull, type SafePullDepsFactory } from '../git/safe-pull';
import {
    buildRepoGroupChatFeed,
    parseRepoGroupChatFeedQuery,
    type RepoGroupChatFeedDeps,
} from './repo-group-chat-feed';

export { InvalidRepoGroupChatQueryError, StaleRepoGroupCursorError } from './repo-group-chat-feed';

/** Members pulled at once by Pull all — bounds SSH/credential prompts and disk load. */
export const PROJECT_PULL_ALL_CONCURRENCY = 3;

/** One member's Pull all result, in member order. */
export interface ProjectPullResult extends Omit<SafePullResult, 'outcome'> {
    workspaceId: string;
    name?: string;
    outcome: SafePullResult['outcome'] | 'skipped-stale';
}

/** The feed query as the old route's query string spelled it (values validated by the feed parser). */
export interface ProjectChatFeedParams {
    limit?: number;
    cursor?: string;
    owners?: string[];
    statuses?: string[];
    archived?: string;
    type?: string;
    q?: string;
}

/** An unknown project. */
export class ProjectNotFoundError extends Error {
    constructor(id: string) { super(`Project not found: ${id}`); this.name = 'ProjectNotFoundError'; }
}

export interface ProjectActivityOps {
    chatFeed(projectId: string, params: ProjectChatFeedParams): Promise<RepoGroupChatFeedResponse<Record<string, unknown>, object>>;
    /** Throws when the server has no pull runner (Pull all unavailable). */
    pullAll(projectId: string): Promise<ProjectPullResult[]>;
}

export interface ProjectActivityDeps {
    store: ProcessStore;
    dataDir: string;
    /** One workspace's queue snapshot for the chat feed; absent ⇒ history only. */
    readQueue?: RepoGroupChatFeedDeps['readQueue'];
    /** Live bot-managed-conversations flag for history row projection. */
    getBotControlEnabled?: () => boolean;
    /** Binds unattended-pull deps for one member; absent ⇒ Pull all is unavailable. */
    safePullDeps?: SafePullDepsFactory;
}

function searchParamsOf(params: ProjectChatFeedParams): URLSearchParams {
    const out = new URLSearchParams();
    if (params.limit !== undefined) {out.set('limit', String(params.limit));}
    if (params.cursor) {out.set('cursor', params.cursor);}
    if (params.owners?.length) {out.set('owners', params.owners.join(','));}
    if (params.statuses?.length) {out.set('statuses', params.statuses.join(','));}
    if (params.archived) {out.set('archived', params.archived);}
    if (params.type) {out.set('type', params.type);}
    if (params.q) {out.set('q', params.q);}
    return out;
}

export function createProjectActivityOps(deps: ProjectActivityDeps): ProjectActivityOps {
    const { store, dataDir } = deps;
    return {
        async chatFeed(projectId, params) {
            if (!readRepoGroup(dataDir, projectId)) {throw new ProjectNotFoundError(projectId);}
            const query = parseRepoGroupChatFeedQuery(searchParamsOf(params));
            const members = await resolveRepoGroupMembers(dataDir, store, projectId);
            return buildRepoGroupChatFeed(
                { store, readQueue: deps.readQueue, botControlEnabled: deps.getBotControlEnabled?.() === true },
                projectId,
                members,
                query,
            );
        },

        async pullAll(projectId) {
            if (!readRepoGroup(dataDir, projectId)) {throw new ProjectNotFoundError(projectId);}
            const safePullDeps = deps.safePullDeps;
            if (!safePullDeps) {throw new Error('Project pull is unavailable');}
            const members = await resolveRepoGroupMembers(dataDir, store, projectId);
            return mapBounded(members, PROJECT_PULL_ALL_CONCURRENCY, async (member): Promise<ProjectPullResult> => {
                const base = { workspaceId: member.workspaceId, ...(member.name ? { name: member.name } : {}) };
                if (member.stale || !member.rootPath) {
                    return { ...base, outcome: 'skipped-stale', message: member.staleReason ?? 'workspace-removed' };
                }
                const { result } = await startSafePull(safePullDeps(member.workspaceId, member.rootPath));
                return { ...base, ...(await result) };
            });
        },
    };
}
