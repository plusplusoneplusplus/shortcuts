/**
 * Runs a request written against the old project search routes
 * (`GET /api/repo-groups/:id/search` and `/search/content`) through
 * FileService on a project root on the same server (the project search
 * facade), and answers in that wire's shape: the HTTP status the route used
 * to send and its JSON body, including the old query-string checks (400) the
 * RPC's typed request can't express.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { FileService, RootKind, createCocClient, createCocTransport, type ProjectSearchSummary } from '@plusplusoneplusplus/coc-api';
import type { RepoContentMatch, RepoContentSearchOptions } from './repo-files-facade';

const NAMES = /^\/api\/repo-groups\/([^/]+)\/search$/;
const CONTENT = /^\/api\/repo-groups\/([^/]+)\/search\/content$/;
const MAX_CONTENT = 500;

type ContentOptions = {
    caseSensitive?: boolean; wholeWord?: boolean; regex?: boolean; includeUntracked?: boolean;
    fileScope?: 'tracked'; include?: string[]; exclude?: string[];
};

/** Whether a request names one of the old project search routes. */
export function isProjectSearchWireRequest(url: string, method = 'GET'): boolean {
    const { pathname } = new URL(url, 'http://x');
    return method.toUpperCase() === 'GET' && (NAMES.test(pathname) || CONTENT.test(pathname));
}

function parseGroupSearchControls(
    params: URLSearchParams,
    defaultLimit: number,
    maxLimit: number,
    flagNames: readonly string[],
): { query: string; limit: number; flags: Record<string, boolean> } | { error: string } {
    const queryValues = params.getAll('q');
    if (queryValues.length !== 1 || queryValues[0].length === 0) {
        return { error: 'Missing required query parameter: q' };
    }
    const limits = params.getAll('limit');
    if (limits.length > 1 || (limits.length === 1 && !/^-?\d+$/.test(limits[0]))) {
        return { error: 'Invalid query parameter: limit' };
    }
    const limit = limits.length === 0
        ? defaultLimit
        : Math.min(Math.max(Number(limits[0]), 1), maxLimit);
    const flags: Record<string, boolean> = {};
    for (const name of flagNames) {
        const values = params.getAll(name);
        if (values.length > 1 || (values.length === 1 && values[0] !== 'true' && values[0] !== 'false')) {
            return { error: `Invalid query parameter: ${name}` };
        }
        flags[name] = values[0] === 'true';
    }
    return { query: queryValues[0], limit, flags };
}

function parseGroupContentSearchQuery(params: URLSearchParams):
    | { query: string; limit: number; options: ContentOptions }
    | { error: string } {
    const controls = parseGroupSearchControls(
        params,
        MAX_CONTENT,
        MAX_CONTENT,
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

type Signal = { signal?: AbortSignal };

/** UTF-16 offset of the `codePoints`th code point of `text`. */
function utf16Offset(text: string, codePoints: number): number {
    let offset = 0;
    for (let i = 0; i < codePoints && offset < text.length; i++) {
        const code = text.charCodeAt(offset);
        offset += code >= 0xd800 && code <= 0xdbff && offset + 1 < text.length ? 2 : 1;
    }
    return offset;
}

export type ProjectSearchStatus = 'complete' | 'partial' | 'failed' | 'no-searchable-members';

export interface ProjectSearchCountsJson {
    status: ProjectSearchStatus;
    memberCount: number;
    searchableMemberCount: number;
    searchedMemberCount: number;
    unavailableMemberCount: number;
    failedMemberCount: number;
}

/** A project file-name search in the old `GET /api/repo-groups/:id/search` shape. */
export interface ProjectNameSearchJson extends ProjectSearchCountsJson {
    results: { workspaceId: string; repoName: string; path: string; score: number; indices: number[] }[];
}

/** A project text search in the old `GET /api/repo-groups/:id/search/content` shape. */
export interface ProjectContentSearchJson extends ProjectSearchCountsJson {
    members: { workspaceId: string; repoName: string; matches: RepoContentMatch[]; totalMatches: number; truncated: boolean }[];
    failures: { workspaceId: string; repoName?: string; reason: 'stale' | 'unavailable' | 'error'; message: string }[];
    truncated: boolean;
    totalMatches: number;
    limit: number;
}

function countsOf(p: ProjectSearchSummary | undefined): ProjectSearchCountsJson {
    return {
        status: (p?.status || 'no-searchable-members') as ProjectSearchStatus,
        memberCount: p?.memberCount ?? 0,
        searchableMemberCount: p?.searchableMemberCount ?? 0,
        searchedMemberCount: p?.searchedMemberCount ?? 0,
        unavailableMemberCount: p?.unavailableMemberCount ?? 0,
        failedMemberCount: p?.failedMemberCount ?? 0,
    };
}

/**
 * Search across every live member repo of a project (FileService on a
 * ROOT_KIND_PROJECT root), answering the old repo-group search shapes.
 * Call it on the project's owning server: a member repo id in the answer is
 * identity only.
 */
function createProjectSearchFacade(rpc: Client<typeof FileService>) {
    const root = (projectId: string) => ({ kind: RootKind.PROJECT, id: projectId, name: '' });
    return {
        async searchFiles(projectId: string, query: string, options: { limit?: number; showIgnored?: boolean } & Signal = {}): Promise<ProjectNameSearchJson> {
            const res = await rpc.searchFiles(
                { root: root(projectId), query, limit: options.limit ?? 0, showIgnored: options.showIgnored ?? false },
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
        },

        async searchContent(projectId: string, query: string, options: Omit<RepoContentSearchOptions, 'path'> & Signal = {}): Promise<ProjectContentSearchJson> {
            const res = await rpc.searchFiles({
                root: root(projectId), query, content: true,
                caseSensitive: options.caseSensitive ?? false, wholeWord: options.wholeWord ?? false, regex: options.regex ?? false,
                trackedOnly: options.fileScope === 'tracked', includeUntracked: options.includeUntracked ?? false,
                include: options.include ?? [], exclude: options.exclude ?? [], limit: options.limit ?? 0,
            }, { signal: options.signal });
            const byMember = new Map<string, RepoContentMatch[]>();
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
            };
        },
    };
}

const STATUS: Partial<Record<Code, number>> = { [Code.InvalidArgument]: 400, [Code.NotFound]: 404 };

export async function projectSearchRequest(url: string, options: { signal?: AbortSignal } = {}): Promise<{ status: number; body: string }> {
    const parsed = new URL(url);
    const search = createProjectSearchFacade(createCocClient(FileService, createCocTransport({ baseUrl: parsed.origin })));
    const reply = (status: number, body: unknown) => ({ status, body: JSON.stringify(body) });
    try {
        const content = CONTENT.exec(parsed.pathname);
        if (content) {
            const q = parseGroupContentSearchQuery(parsed.searchParams);
            if ('error' in q) {return reply(400, { error: q.error });}
            return reply(200, await search.searchContent(decodeURIComponent(content[1]), q.query, { ...q.options, limit: q.limit, signal: options.signal }));
        }
        const id = decodeURIComponent(NAMES.exec(parsed.pathname)![1]);
        const q = parseGroupSearchControls(parsed.searchParams, 50, 200, ['showIgnored']);
        if ('error' in q) {return reply(400, { error: q.error });}
        return reply(200, await search.searchFiles(id, q.query, { limit: q.limit, showIgnored: q.flags.showIgnored, signal: options.signal }));
    } catch (err) {
        const e = ConnectError.from(err);
        return reply(STATUS[e.code] ?? 500, { error: e.rawMessage });
    }
}
