import type { JsonObject, MessageInitShape } from '@bufbuild/protobuf';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError } from '@connectrpc/connect';
import { ChatState, type Chat, type ListChatsRequest, type ListChatsResponseSchema } from '../gen/coc/v1/chat_pb';
import type { RunResponseSchema } from '../gen/coc/v1/git_pb';
import type { MockProjectMember } from './mock-project-search';

const STATUSES = ['running', 'queued', 'completed', 'failed', 'cancelled'];

function statusOf(chat: Chat): string {
    if (chat.state === ChatState.WORKING) {return 'running';}
    return chat.state === ChatState.FAILED ? 'failed' : 'completed';
}

function itemOf(chat: Chat): JsonObject {
    const ms = (t: Chat['createdAt']) => (t ? timestampDate(t).getTime() : 0);
    return {
        id: chat.id, type: 'chat', status: statusOf(chat), title: chat.title,
        startTime: ms(chat.createdAt), lastActivityAt: ms(chat.updatedAt ?? chat.createdAt),
        ...(chat.archived ? { archived: true } : {}),
    };
}

/**
 * ListChats `project_feed` in the mock: the project's own chats and every
 * member repo's, running first then history, paged by offset. The cursor
 * binds the membership and filters like the real server's, so a cursor from
 * another set fails with FAILED_PRECONDITION.
 */
export function mockProjectFeed(
    req: ListChatsRequest,
    members: MockProjectMember[] | undefined,
    chats: Chat[],
): MessageInitShape<typeof ListChatsResponseSchema> {
    const q = req.projectFeed!;
    if (!req.projectId.trim()) {throw new ConnectError('project_id is required with project_feed', Code.InvalidArgument);}
    if (!members) {throw new ConnectError(`Project not found: ${req.projectId}`, Code.NotFound);}
    if (req.pageSize < 0) {throw new ConnectError('Invalid "limit" parameter', Code.InvalidArgument);}
    for (const s of q.statuses) {
        if (!STATUSES.includes(s)) {throw new ConnectError(`Invalid status filter: ${s}`, Code.InvalidArgument);}
    }
    const archived = q.archived || 'exclude';
    if (!['exclude', 'only', 'include'].includes(archived)) {throw new ConnectError(`Invalid archived filter: ${archived}`, Code.InvalidArgument);}
    const owners = [req.projectId, ...members.map(m => m.id)];
    const membershipKey = owners.join(',');
    const filterKey = JSON.stringify([[...q.owners].sort(), [...q.statuses].sort(), archived, q.type, q.query]);
    let offset = 0;
    if (req.pageToken) {
        const [m, f, o] = req.pageToken.split('|');
        if (o === undefined || !/^\d+$/.test(o)) {throw new ConnectError('Invalid "cursor" parameter', Code.InvalidArgument);}
        if (m !== membershipKey || f !== filterKey) {throw new ConnectError('The chat list changed; reload from the first page.', Code.FailedPrecondition);}
        offset = Number(o);
    }
    const ownerOf = (c: Chat) => (c.projectId === req.projectId ? req.projectId : owners.find(id => id === c.repoId));
    const wanted = chats.filter(c => {
        const owner = ownerOf(c);
        if (!owner || (q.owners.length > 0 && !q.owners.includes(owner))) {return false;}
        if (archived === 'only' ? !c.archived : archived === 'exclude' && c.archived) {return false;}
        if (q.statuses.length > 0 && !q.statuses.includes(statusOf(c))) {return false;}
        return !q.query.trim() || c.title.toLowerCase().includes(q.query.trim().toLowerCase());
    });
    const row = (c: Chat) => ({ ownerId: ownerOf(c)!, queueTaskId: '', item: itemOf(c) });
    const running = wanted.filter(c => statusOf(c) === 'running');
    const history = wanted.filter(c => statusOf(c) !== 'running');
    const limit = Math.min(req.pageSize > 0 ? req.pageSize : 50, 200);
    const page = history.slice(offset, offset + limit);
    const next = offset + limit < history.length ? `${membershipKey}|${filterKey}|${offset + limit}` : '';
    const byOwner: Record<string, number> = {};
    for (const c of wanted) {byOwner[ownerOf(c)!] = (byOwner[ownerOf(c)!] ?? 0) + 1;}
    return {
        chats: [],
        nextPageToken: next,
        projectFeed: {
            membershipKey,
            sources: [
                { repoId: req.projectId, role: 'group', available: true },
                ...members.map(m => ({ repoId: m.id, role: 'member', name: m.name, available: true })),
            ],
            running: offset === 0 ? running.map(row) : [],
            queued: [],
            history: page.map(row),
            counts: { total: wanted.length, running: running.length, queued: 0, history: history.length, byOwner, partial: false },
            hasMore: next !== '',
        },
    };
}

/** Run{pull_all} in the mock: every member the mock has a repo for is already up to date; the rest are stale. */
export function mockPullAll(
    projectId: string,
    members: MockProjectMember[] | undefined,
    hasRepo: (id: string) => boolean,
): MessageInitShape<typeof RunResponseSchema> {
    if (!projectId.trim()) {throw new ConnectError('repo_id (the project id) is required', Code.InvalidArgument);}
    if (!members) {throw new ConnectError(`Project not found: ${projectId}`, Code.NotFound);}
    return {
        success: true,
        memberPulls: members.map(m => hasRepo(m.id)
            ? { repoId: m.id, name: m.name, outcome: 'success', updated: false }
            : { repoId: m.id, name: m.name, outcome: 'skipped-stale', message: 'workspace-removed' }),
    };
}
