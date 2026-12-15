/**
 * A project's (repo group's) chat feed and search, read with the generated
 * clients on the project's owning server: the feed over ChatService.ListChats
 * `project_feed`, file-name and text search over FileService on a PROJECT
 * root. Answers in the UI's feed and search shapes. Connect errors throw as
 * `Error`s carrying the server's message and an HTTP-like `status` (404
 * unknown project, 400 bad query or regex, 409 stale cursor); a cancelled call
 * throws an `AbortError`, like an aborted fetch.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { ChatService, FileService, RootKind, type ProjectSearchSummary } from '@plusplusoneplusplus/coc-api';
import type {
    ExplorerContentMatch, ExplorerContentSearchOptions, ExplorerRepoGroupContentSearchResponse, ExplorerRepoGroupSearchResponse,
    ExplorerSearchOptions, RepoGroupChatFeedQuery, RepoGroupChatFeedResponse,
} from '@plusplusoneplusplus/coc-shared/coc';
import { createRpcClient, rpcTargetForBaseUrl } from '../api/rpc';

type Signal = { signal?: AbortSignal };

const STATUS: Partial<Record<Code, number>> = {
    [Code.InvalidArgument]: 400,
    [Code.NotFound]: 404,
    [Code.FailedPrecondition]: 409,
    [Code.Unimplemented]: 404,
    [Code.Unavailable]: 503,
};

async function call<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (error) {
        if (!(error instanceof ConnectError)) {throw error;}
        if (error.code === Code.Canceled) {
            throw Object.assign(new Error(error.rawMessage || 'The operation was aborted'), { name: 'AbortError' });
        }
        const code = error.code === Code.FailedPrecondition ? 'STALE_CURSOR' : Code[error.code];
        throw Object.assign(new Error(error.rawMessage || error.message), { status: STATUS[error.code] ?? 500, code });
    }
}

/** UTF-16 offset of the `codePoints`th code point of `text`. */
export function utf16Offset(text: string, codePoints: number): number {
    let offset = 0;
    for (let i = 0; i < codePoints && offset < text.length; i++) {
        const code = text.charCodeAt(offset);
        offset += code >= 0xd800 && code <= 0xdbff && offset + 1 < text.length ? 2 : 1;
    }
    return offset;
}

const projectRoot = (projectId: string) => ({ kind: RootKind.PROJECT, id: projectId, name: '' });

function countsOf(p: ProjectSearchSummary | undefined) {
    return {
        status: (p?.status || 'no-searchable-members') as ExplorerRepoGroupSearchResponse['status'],
        memberCount: p?.memberCount ?? 0,
        searchableMemberCount: p?.searchableMemberCount ?? 0,
        searchedMemberCount: p?.searchedMemberCount ?? 0,
        unavailableMemberCount: p?.unavailableMemberCount ?? 0,
        failedMemberCount: p?.failedMemberCount ?? 0,
    };
}

/** One page of the project's aggregated chat feed: rows in their owner's native shape plus `ownerWorkspaceId`. */
export function readProjectChatFeed(projectId: string, query: RepoGroupChatFeedQuery = {}, baseUrl?: string, signal?: AbortSignal): Promise<RepoGroupChatFeedResponse> {
    return call(async () => {
        const res = await createRpcClient(ChatService, rpcTargetForBaseUrl(baseUrl)).listChats({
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
        }, { signal });
        const feed = res.projectFeed;
        const rows = (list: NonNullable<typeof feed>['running'] = []) => list.map(r => ({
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
                role: s.role === 'group' ? 'group' as const : 'member' as const,
                ...(s.name ? { name: s.name } : {}),
                ...(s.stale ? { stale: true } : {}),
                ...(s.staleReason ? { staleReason: s.staleReason as 'workspace-removed' | 'path-missing' } : {}),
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
        } as RepoGroupChatFeedResponse;
    });
}

/** File-name search across every live member repo of the project. */
export function searchProjectFiles(projectId: string, query: string, options: ExplorerSearchOptions & Signal = {}, baseUrl?: string): Promise<ExplorerRepoGroupSearchResponse> {
    return call(async () => {
        const res = await createRpcClient(FileService, rpcTargetForBaseUrl(baseUrl)).searchFiles(
            { root: projectRoot(projectId), query, limit: options.limit ?? 0, showIgnored: options.showIgnored ?? false },
            { signal: options.signal },
        );
        return {
            ...countsOf(res.project),
            results: res.results.map(r => ({
                workspaceId: r.repoId,
                repoName: r.repoName,
                path: r.path,
                score: r.score,
                indices: r.highlights.flatMap(h => {
                    const out: number[] = [];
                    for (let cp = h.start; cp < h.start + h.length; cp++) {out.push(utf16Offset(r.path, cp));}
                    return out;
                }),
            })),
        };
    });
}

/** Text search across every live member repo of the project, grouped by member. */
export function searchProjectContent(
    projectId: string,
    query: string,
    options: Omit<ExplorerContentSearchOptions, 'path'> & Signal = {},
    baseUrl?: string,
): Promise<ExplorerRepoGroupContentSearchResponse> {
    return call(async () => {
        const res = await createRpcClient(FileService, rpcTargetForBaseUrl(baseUrl)).searchFiles({
            root: projectRoot(projectId), query, content: true,
            caseSensitive: options.caseSensitive ?? false, wholeWord: options.wholeWord ?? false, regex: options.regex ?? false,
            trackedOnly: options.fileScope === 'tracked', includeUntracked: options.includeUntracked ?? false,
            include: options.include ?? [], exclude: options.exclude ?? [], limit: options.limit ?? 0,
        }, { signal: options.signal });
        const byMember = new Map<string, ExplorerContentMatch[]>();
        for (const r of res.results) {
            const list = byMember.get(r.repoId) ?? [];
            for (const h of r.highlights) {
                list.push({
                    path: r.path, line: r.line, text: r.text,
                    startColumn: utf16Offset(r.text, h.start), endColumn: utf16Offset(r.text, h.start + h.length),
                    ...(r.group !== undefined ? { group: r.group } : {}),
                    before: [...r.before], after: [...r.after],
                });
            }
            byMember.set(r.repoId, list);
        }
        const p = res.project;
        return {
            ...countsOf(p),
            members: (p?.members ?? []).map(m => ({
                workspaceId: m.repoId, repoName: m.repoName, matches: byMember.get(m.repoId) ?? [], totalMatches: m.totalMatches, truncated: m.truncated,
            })),
            failures: (p?.failures ?? []).map(f => ({
                workspaceId: f.repoId, ...(f.repoName !== undefined ? { repoName: f.repoName } : {}),
                reason: f.reason as 'stale' | 'unavailable' | 'error', message: f.message,
            })),
            truncated: res.truncated,
            totalMatches: p?.totalMatches ?? 0,
            limit: p?.limit ?? 0,
        } as ExplorerRepoGroupContentSearchResponse;
    });
}
