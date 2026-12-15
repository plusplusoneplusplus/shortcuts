import { Code, ConnectError } from '@connectrpc/connect';
import type { MessageInitShape } from '@bufbuild/protobuf';
import type { FileSearchResultSchema, SearchFilesRequest, SearchFilesResponseSchema } from '../gen/coc/v1/file_pb';
import { BINARY, matchesIn } from './mock-files';
import { fuzzy, type MockRepo } from './mock-repo';

/** A project member as the mock's ProjectService holds it. */
export interface MockProjectMember { id: string; name: string }

const nameOf = (p: string) => p.slice(p.lastIndexOf('/') + 1);

/**
 * SearchFiles on a ROOT_KIND_PROJECT root in the mock: every member repo the
 * mock has files for is searched; a member without files is reported stale
 * (text search) and counted unavailable.
 */
export function mockProjectSearch(
    req: SearchFilesRequest,
    members: MockProjectMember[] | undefined,
    repos: Record<string, MockRepo>,
): MessageInitShape<typeof SearchFilesResponseSchema> {
    if (!req.root?.id) {throw new ConnectError('root.id is required', Code.InvalidArgument);}
    if (!req.query) {throw new ConnectError('query is required', Code.InvalidArgument);}
    if (!members) {throw new ConnectError(`Project not found: ${req.root.id}`, Code.NotFound);}
    const live = members.filter(m => repos[m.id]);
    const stale = members.filter(m => !repos[m.id]);
    const counts = {
        status: live.length === 0 ? 'no-searchable-members' : stale.length > 0 ? 'partial' : 'complete',
        memberCount: members.length,
        searchableMemberCount: live.length,
        searchedMemberCount: live.length,
        unavailableMemberCount: stale.length,
        failedMemberCount: 0,
    };
    if (!req.content) {
        const limit = Math.min(req.limit > 0 ? req.limit : 50, 200);
        const results = live.flatMap(m => Object.keys(repos[m.id]!.files).flatMap(path => {
            const highlights = fuzzy(path, req.query);
            return highlights ? [{ path, line: 0, text: nameOf(path), highlights, repoId: m.id, repoName: m.name }] : [];
        })).sort((a, b) => a.highlights.length - b.highlights.length || a.path.length - b.path.length);
        return { results: results.slice(0, limit), truncated: false, project: counts };
    }
    const limit = Math.min(req.limit > 0 ? req.limit : 500, 500);
    let left = limit;
    let truncated = false;
    const results: MessageInitShape<typeof FileSearchResultSchema>[] = [];
    const summaries: { repoId: string; repoName: string; totalMatches: number; truncated: boolean }[] = [];
    for (const m of live) {
        const rows = Object.entries(repos[m.id]!.files).filter(([p]) => !BINARY.test(p)).flatMap(([path, content]) => content.split('\n').flatMap((text, i) => {
            const highlights = matchesIn(text, req.query, req.caseSensitive);
            return highlights.length > 0 ? [{ path, line: i + 1, text, highlights, repoId: m.id, repoName: m.name }] : [];
        }));
        const kept = rows.slice(0, left);
        left -= kept.length;
        const memberTruncated = kept.length < rows.length;
        truncated ||= memberTruncated;
        results.push(...kept);
        if (kept.length > 0 || memberTruncated) {summaries.push({ repoId: m.id, repoName: m.name, totalMatches: rows.length, truncated: memberTruncated });}
    }
    return {
        results,
        truncated,
        project: {
            ...counts,
            members: summaries,
            failures: stale.map(m => ({ repoId: m.id, reason: 'stale', message: 'Repository is no longer registered' })),
            totalMatches: results.length,
            limit,
        },
    };
}
