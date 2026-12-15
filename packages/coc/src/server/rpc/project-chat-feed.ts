/**
 * ChatService.ListChats `project_feed`: a project's aggregated chat feed
 * (`workspaces/project-activity-ops.ts`) as ProjectChatFeed. Rows keep their
 * owner's native JSON shape in `item`.
 */

import type { JsonObject, MessageInitShape } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import type { ProjectChatFeedSchema, ProjectFeedQuery } from '@plusplusoneplusplus/coc-api';
import {
    InvalidRepoGroupChatQueryError,
    ProjectNotFoundError,
    StaleRepoGroupCursorError,
    type ProjectActivityOps,
} from '../workspaces/project-activity-ops';

type Row = Record<string, unknown> & { ownerWorkspaceId: string; queueTaskId?: string };

/** The row as plain JSON (drops undefined, turns dates into strings) without its feed-only fields. */
function rowOf(row: Row) {
    const { ownerWorkspaceId, queueTaskId, ...item } = row;
    return {
        ownerId: ownerWorkspaceId,
        queueTaskId: queueTaskId ?? '',
        item: JSON.parse(JSON.stringify(item)) as JsonObject,
    };
}

export async function projectChatFeedAnswer(
    ops: Pick<ProjectActivityOps, 'chatFeed'> | undefined,
    projectId: string,
    query: ProjectFeedQuery,
    pageSize: number,
    pageToken: string,
): Promise<MessageInitShape<typeof ProjectChatFeedSchema> & { nextPageToken: string }> {
    if (!projectId.trim()) {throw new ConnectError('project_id is required with project_feed', Code.InvalidArgument);}
    if (!ops) {throw new ConnectError('project feeds are not available on this server', Code.Unimplemented);}
    let feed: Awaited<ReturnType<ProjectActivityOps['chatFeed']>>;
    try {
        feed = await ops.chatFeed(projectId, {
            ...(pageSize > 0 ? { limit: pageSize } : {}),
            ...(pageToken ? { cursor: pageToken } : {}),
            owners: query.owners,
            statuses: query.statuses,
            ...(query.archived ? { archived: query.archived } : {}),
            ...(query.type ? { type: query.type } : {}),
            ...(query.query.trim() ? { q: query.query.trim() } : {}),
        });
    } catch (err) {
        if (err instanceof ProjectNotFoundError) {throw new ConnectError(err.message, Code.NotFound);}
        if (err instanceof InvalidRepoGroupChatQueryError) {throw new ConnectError(err.message, Code.InvalidArgument);}
        if (err instanceof StaleRepoGroupCursorError) {throw new ConnectError(err.message, Code.FailedPrecondition);}
        throw err;
    }
    return {
        membershipKey: feed.membershipKey,
        sources: feed.sources.map(src => ({
            repoId: src.workspaceId,
            role: src.role,
            name: src.name ?? '',
            stale: src.stale === true,
            staleReason: src.staleReason ?? '',
            available: src.available,
            error: src.error ?? '',
        })),
        running: (feed.running as Row[]).map(rowOf),
        queued: (feed.queued as Row[]).map(rowOf),
        history: (feed.history as Row[]).map(rowOf),
        snippets: Object.entries(feed.snippets ?? {}).flatMap(([ownerId, byChat]) =>
            Object.entries(byChat).map(([chatId, text]) => ({ ownerId, chatId, text }))),
        counts: {
            total: feed.counts.total,
            running: feed.counts.running,
            queued: feed.counts.queued,
            history: feed.counts.history,
            ...(feed.counts.unread !== undefined ? { unread: feed.counts.unread } : {}),
            byOwner: feed.counts.byOwner,
            partial: feed.counts.partial,
        },
        hasMore: feed.hasMore,
        nextPageToken: feed.nextCursor ?? '',
    };
}
