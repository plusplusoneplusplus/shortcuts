/**
 * Test helper: the old project (repo group) activity calls over RPC, keeping their answers
 * (moved from coc-api, which no longer ships it):
 * `GET /api/repo-groups/:id/chats` (the aggregated chat feed) over
 * ChatService.ListChats `project_feed`, and `POST /api/repo-groups/:id/git/pull-all`
 * over GitService.Run `pull_all`. Browser-safe.
 */
import type { Client } from '@connectrpc/connect';
import type { ChatService } from '@plusplusoneplusplus/coc-api';
import type { GitService } from '@plusplusoneplusplus/coc-api';

export type ProjectChatStatusJson = 'running' | 'queued' | 'completed' | 'failed' | 'cancelled';

export interface ProjectChatFeedQueryJson {
    limit?: number;
    cursor?: string;
    owners?: string[];
    statuses?: ProjectChatStatusJson[];
    archived?: 'exclude' | 'only' | 'include';
    type?: string;
    q?: string;
}

export interface ProjectChatSourceJson {
    workspaceId: string;
    role: 'group' | 'member';
    name?: string;
    stale?: boolean;
    staleReason?: 'workspace-removed' | 'path-missing';
    available: boolean;
    error?: string;
}

export interface ProjectChatCountsJson {
    total: number;
    running: number;
    queued: number;
    history: number;
    unread?: number;
    byOwner: Record<string, number>;
    partial: boolean;
}

type OwnedRow = Record<string, unknown> & { ownerWorkspaceId: string; queueTaskId?: string };

/** The old feed answer: rows in their owner's native shape plus `ownerWorkspaceId`. */
export interface ProjectChatFeedJson {
    groupId: string;
    membershipKey: string;
    sources: ProjectChatSourceJson[];
    running: OwnedRow[];
    queued: OwnedRow[];
    history: OwnedRow[];
    snippets?: Record<string, Record<string, string>>;
    hasMore: boolean;
    nextCursor?: string;
    counts: ProjectChatCountsJson;
}

/** One member's Pull all result, in member order. */
export interface ProjectPullResultJson {
    workspaceId: string;
    name?: string;
    outcome: string;
    message?: string;
    updated?: boolean;
}

export function createProjectActivityFacade(rpc: { chats: Client<typeof ChatService>; git: Client<typeof GitService> }) {
    return {
        async chats(projectId: string, query: ProjectChatFeedQueryJson = {}, options: { signal?: AbortSignal } = {}): Promise<ProjectChatFeedJson> {
            const res = await rpc.chats.listChats({
                projectId,
                pageSize: query.limit ?? 0,
                pageToken: query.cursor ?? '',
                projectFeed: {
                    owners: query.owners ?? [],
                    statuses: query.statuses ?? [],
                    archived: query.archived ?? '',
                    type: query.type ?? '',
                    query: query.q ?? '',
                },
            }, { signal: options.signal });
            const feed = res.projectFeed;
            const rows = (list: NonNullable<typeof feed>['running'] = []): OwnedRow[] => list.map(r => ({
                ...(r.item ?? {}),
                ownerWorkspaceId: r.ownerId,
                ...(r.queueTaskId ? { queueTaskId: r.queueTaskId } : {}),
            }));
            const snippets: Record<string, Record<string, string>> = {};
            for (const s of feed?.snippets ?? []) {(snippets[s.ownerId] ??= {})[s.chatId] = s.text;}
            const counts = feed?.counts;
            return {
                groupId: projectId,
                membershipKey: feed?.membershipKey ?? '',
                sources: (feed?.sources ?? []).map(s => ({
                    workspaceId: s.repoId,
                    role: s.role === 'group' ? 'group' : 'member',
                    ...(s.name ? { name: s.name } : {}),
                    ...(s.stale ? { stale: true } : {}),
                    ...(s.staleReason ? { staleReason: s.staleReason as ProjectChatSourceJson['staleReason'] } : {}),
                    available: s.available,
                    ...(s.error ? { error: s.error } : {}),
                })),
                running: rows(feed?.running),
                queued: rows(feed?.queued),
                history: rows(feed?.history),
                ...(feed?.snippets.length ? { snippets } : {}),
                hasMore: feed?.hasMore === true,
                ...(res.nextPageToken ? { nextCursor: res.nextPageToken } : {}),
                counts: {
                    total: counts?.total ?? 0,
                    running: counts?.running ?? 0,
                    queued: counts?.queued ?? 0,
                    history: counts?.history ?? 0,
                    ...(counts?.unread !== undefined ? { unread: counts.unread } : {}),
                    byOwner: { ...(counts?.byOwner ?? {}) },
                    partial: counts?.partial === true,
                },
            };
        },

        async pullAll(projectId: string): Promise<{ results: ProjectPullResultJson[] }> {
            const res = await rpc.git.run({ repoId: projectId, op: { case: 'pullAll', value: {} } });
            return {
                results: res.memberPulls.map(m => ({
                    workspaceId: m.repoId,
                    ...(m.name ? { name: m.name } : {}),
                    outcome: m.outcome,
                    ...(m.message ? { message: m.message } : {}),
                    ...(m.updated !== undefined ? { updated: m.updated } : {}),
                })),
            };
        },
    };
}
