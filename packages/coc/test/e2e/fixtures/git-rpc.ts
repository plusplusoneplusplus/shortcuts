/**
 * Git reads are served by GitService now (GetStatus, ListCommits, GetCommit,
 * Compare, Diff, ListBranches, Blame, GetOperation). Specs written against
 * the old `/api/workspaces/:id/git/...` REST reads keep their fakes:
 * `const git = legacyGitRoutes(page)` and `git.route(match, handler)` in place
 * of `page.route(match, handler)`. Each RPC is turned into the REST URL it
 * replaced; the first fake matching that URL answers it (in the old REST
 * shape, turned into Connect JSON here). RPCs no fake matches reach the real
 * server.
 */

import type { Page, Route } from '@playwright/test';
import { request } from './seed';

const SERVICE = '/rpc/coc.v1.GitService/';

type Match = (url: URL) => boolean;
interface FakeRequest { url(): string; method(): string; postData(): string | null }
interface FakeRoute {
    request(): FakeRequest;
    fulfill(options: { status?: number; contentType?: string; body?: string; json?: unknown }): Promise<void>;
    continue(): Promise<void>;
    fallback(): Promise<void>;
}
export type LegacyGitHandler = (route: FakeRoute, request: FakeRequest) => Promise<void> | void;

const STATUS: Record<string, string> = {
    M: 'FILE_STATUS_MODIFIED', A: 'FILE_STATUS_ADDED', D: 'FILE_STATUS_DELETED', R: 'FILE_STATUS_RENAMED',
    C: 'FILE_STATUS_COPIED', U: 'FILE_STATUS_CONFLICTED', '?': 'FILE_STATUS_UNTRACKED',
    modified: 'FILE_STATUS_MODIFIED', added: 'FILE_STATUS_ADDED', deleted: 'FILE_STATUS_DELETED', renamed: 'FILE_STATUS_RENAMED',
    untracked: 'FILE_STATUS_UNTRACKED',
};
const STAGE: Record<string, string> = { staged: 'CHANGE_STAGE_STAGED', unstaged: 'CHANGE_STAGE_UNSTAGED', untracked: 'CHANGE_STAGE_UNTRACKED' };
const STAGE_NAME: Record<string, string> = { CHANGE_STAGE_STAGED: 'staged', CHANGE_STAGE_UNSTAGED: 'unstaged', CHANGE_STAGE_UNTRACKED: 'untracked' };

type Json = Record<string, any>;
const ts = (iso: unknown) => (typeof iso === 'string' && iso && Number.isFinite(Date.parse(iso)) ? new Date(iso).toISOString() : undefined);
const enc = (p: string) => p.split('/').map(encodeURIComponent).join('/');

const file = (f: Json, root = '') => ({
    path: root && typeof f.filePath === 'string' && f.filePath.startsWith(root) ? f.filePath.slice(root.length).replace(/^[\\/]/, '') : (f.path ?? f.filePath ?? ''),
    oldPath: f.oldPath ?? f.originalPath ?? '',
    status: STATUS[f.status] ?? 'FILE_STATUS_UNSPECIFIED',
    stage: STAGE[f.stage] ?? 'CHANGE_STAGE_UNSPECIFIED',
    additions: f.additions ?? 0, deletions: f.deletions ?? 0, binary: f.isBinary ?? false,
});
const commit = (c: Json) => ({
    sha: c.hash ?? '', shortSha: c.shortHash ?? String(c.hash ?? '').slice(0, 7), subject: c.subject ?? '', body: c.body ?? '',
    author: c.author ?? '', authorEmail: c.authorEmail ?? '', committedAt: ts(c.date), parentShas: c.parentHashes ?? [],
    ...(c.path ? { file: { path: c.path, oldPath: c.oldPath ?? '', status: STATUS[c.status] ?? 'FILE_STATUS_UNSPECIFIED' } } : {}),
});
const side = (s: Json | undefined) => ({ content: s?.content ?? '', ref: s?.ref ?? '', exists: s?.exists ?? false });

/** The old REST GET the RPC replaced, and how to turn its answer into the RPC's. */
function legacyOf(method: string, rpc: Json): { path: string; answer: (body: any) => Json } | undefined {
    const git = `/api/workspaces/${encodeURIComponent(rpc.repoId ?? '')}/git`;
    const base = rpc.base === 'COMPARE_BASE_UPSTREAM' || rpc.source?.compare === 'COMPARE_BASE_UPSTREAM' || rpc.compare === 'COMPARE_BASE_UPSTREAM' ? '?base=upstream' : '';
    switch (method) {
        case 'GetStatus':
            if (rpc.skipChanges) {
                return { path: `${git}/repo-state`, answer: b => ({ operation: b?.operation && b.operation !== 'none' ? b.operation : '', conflictPaths: b?.conflictFiles ?? [] }) };
            }
            return {
                path: `${git}/changes`,
                answer: b => {
                    const root = (b?.changes ?? [])[0]?.repositoryRoot ?? '';
                    return {
                        changes: (b?.changes ?? []).map((c: Json) => file(c, root)), rootPath: root,
                        operation: b?.repoState?.operation && b.repoState.operation !== 'none' ? b.repoState.operation : '',
                        conflictPaths: b?.repoState?.conflictFiles ?? [],
                        untrackedTruncated: b?.untrackedTruncated ?? false, untrackedTotal: b?.untrackedTotal ?? 0,
                    };
                },
            };
        case 'ListCommits':
            if (rpc.path) {
                return {
                    path: `${git}/file-history?path=${encodeURIComponent(rpc.path)}`,
                    answer: b => ({ commits: (b?.commits ?? []).map(commit), nextPageToken: b?.hasMore ? String(Number(rpc.pageToken || 0) + (rpc.pageSize ?? 50)) : '' }),
                };
            }
            return {
                path: `${git}/commits?limit=${rpc.pageSize ?? 50}&skip=${rpc.pageToken || 0}`,
                answer: b => ({ commits: (b?.commits ?? []).map(commit), unpushedCount: b?.unpushedCount ?? 0, upstream: b?.upstream ?? '' }),
            };
        case 'GetCommit':
            return rpc.skipFiles
                ? { path: `${git}/commits/${rpc.sha}`, answer: b => ({ commit: commit(b ?? {}) }) }
                : { path: `${git}/commits/${rpc.sha}/files`, answer: b => ({ commit: { sha: rpc.sha }, files: (b?.files ?? []).map((f: Json) => file(f)) }) };
        case 'Compare':
            return {
                path: `${git}/branch-range${base}`,
                answer: b => b?.onDefaultBranch !== false && !b?.headRef
                    ? { onBase: true, branch: b?.branchName ?? '', baseRef: b?.baseRef ?? '' }
                    : {
                        branch: b.branchName ?? '', baseRef: b.baseRef ?? '', headRef: b.headRef ?? '', baseSha: b.baseSha ?? '', headSha: b.headSha ?? '',
                        mergeBase: b.mergeBase ?? '', commitCount: b.commitCount ?? 0, additions: b.additions ?? 0, deletions: b.deletions ?? 0,
                        fileCount: b.fileCount ?? (b.files ?? []).length, files: (b.files ?? []).map((f: Json) => file(f)), commits: (b.commits ?? []).map(commit),
                        base: b.baseMode === 'upstream' ? 'COMPARE_BASE_UPSTREAM' : 'COMPARE_BASE_DEFAULT_BRANCH', baseFallback: b.baseModeFallback === true,
                    },
            };
        case 'Diff': {
            const src = rpc.source ?? rpc;
            const p = rpc.path ?? '';
            const tail = rpc.sides ? 'diff-content' : 'diff';
            const sides = (b: Json) => ({
                base: side(b?.base), head: side(b?.head), binary: b?.binary ?? false, tooLarge: b?.tooLarge ?? false, language: b?.language ?? '',
                headMatchesWorkingCopy: b?.modifiedMatchesWorkingCopy === true,
            });
            const patch = (b: Json) => ({ diff: b?.diff ?? '', truncated: b?.truncated ?? false, totalLines: b?.totalLines ?? 0 });
            const answer = rpc.sides ? sides : patch;
            // Query flags the old REST URLs carried (full patch, rename source).
            const flags = [rpc.full ? 'full=true' : '', rpc.oldPath ? `oldPath=${enc(rpc.oldPath)}` : ''].filter(Boolean);
            const withFlags = (url: string) => flags.length === 0 ? url : `${url}${url.includes('?') ? '&' : '?'}${flags.join('&')}`;
            const sha = src.commitSha ?? rpc.commitSha;
            if (sha) {
                return { path: withFlags(p ? `${git}/commits/${sha}/files/${enc(p)}/${tail}` : `${git}/commits/${sha}/diff`), answer };
            }
            if (src.compare ?? rpc.compare) {
                return { path: withFlags(p ? `${git}/branch-range/files/${enc(p)}/${tail}${base}` : `${git}/branch-range/diff${base}`), answer };
            }
            const stage = STAGE_NAME[src.stage ?? rpc.stage] ?? 'unstaged';
            return { path: `${git}/changes/files/${enc(p)}/${rpc.sides ? 'content' : 'diff'}?stage=${stage}`, answer };
        }
        case 'ListBranches':
            return {
                path: `${git}/branches?type=${rpc.remote ? 'remote' : 'local'}`,
                answer: b => {
                    const page = (rpc.remote ? b?.remote : b?.local) ?? { branches: [] };
                    return {
                        branches: (page.branches ?? []).map((x: Json) => ({
                            name: x.name, current: x.isCurrent ?? false, remote: x.isRemote ?? false, remoteName: x.remoteName ?? '',
                            lastCommitSubject: x.lastCommitSubject ?? '', lastCommitAt: ts(x.lastCommitDate),
                        })),
                        totalCount: page.totalCount ?? (page.branches ?? []).length, nextPageToken: page.hasMore ? 'more' : '',
                    };
                },
            };
        case 'Blame':
            return {
                path: `${git}/file-blame?path=${encodeURIComponent(rpc.path ?? '')}`,
                answer: b => ({
                    lines: (b?.lines ?? []).map((l: Json) => ({ sha: l.hash, text: l.text })),
                    commits: Object.values(b?.commits ?? {}).map(c => commit(c as Json)),
                }),
            };
        case 'GetOperation':
            return {
                path: rpc.id ? `${git}/ops/${encodeURIComponent(rpc.id)}` : `${git}/ops/latest${rpc.kind ? `?op=${rpc.kind}` : ''}`,
                answer: b => (b ? {
                    operation: {
                        id: b.id, kind: b.op, status: b.status, startedAt: ts(b.startedAt), finishedAt: ts(b.finishedAt),
                        output: b.output ?? '', error: b.error ?? '', ...(b.metadata ? { metadata: b.metadata } : {}),
                    },
                } : {}),
            };
        default:
            return undefined;
    }
}

/** Old git REST read fakes for a page, served over the GitService RPCs. */
export function legacyGitRoutes(page: Page) {
    const fakes: Array<{ match: Match; handler: LegacyGitHandler }> = [];
    let installed: Promise<void> | undefined;

    const install = () => page.route(url => url.pathname.includes(SERVICE), async (route: Route, request) => {
        const method = new URL(request.url()).pathname.split('/').pop() ?? '';
        const rpc = JSON.parse(request.postData() ?? '{}') as Json;
        const legacy = legacyOf(method, rpc);
        if (!legacy) {return route.fallback();}
        const url = new URL(legacy.path, request.url());
        for (const fake of [...fakes].reverse()) {
            if (!fake.match(url)) {continue;}
            let answered: { status?: number; body?: string; json?: unknown } | undefined;
            let passed = false;
            const fakeRequest: FakeRequest = { url: () => url.toString(), method: () => 'GET', postData: () => null };
            await fake.handler({
                request: () => fakeRequest,
                fulfill: async options => { answered = options; },
                continue: async () => { passed = true; },
                fallback: async () => { passed = true; },
            }, fakeRequest);
            if (passed || !answered) {continue;}
            const status = answered.status ?? 200;
            const raw = answered.json !== undefined ? answered.json : answered.body ? JSON.parse(answered.body) : null;
            if (status >= 400) {
                const message = (raw && typeof raw === 'object' && (raw as Json).error) || 'request failed';
                return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ code: status === 404 ? 'not_found' : 'internal', message }) });
            }
            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(legacy.answer(raw)) });
        }
        return route.fallback();
    });

    return {
        /** Like `page.route`, for an old git REST read URL. Later fakes win, as with `page.route`. */
        async route(match: Match | ((url: string) => boolean), handler: LegacyGitHandler): Promise<void> {
            fakes.push({ match: (url: URL) => (match as (u: any) => boolean)(url), handler });
            // Reads not yet on GitService (URL-based diffs) still fetch the REST route.
            await page.route(match as (url: URL) => boolean, handler as never);
            await (installed ??= install());
        },
    };
}

/** The chat bound to a commit on a running server (`''` when none), read through GitService GetCommit. */
export async function commitChatId(serverUrl: string, repoId: string, sha: string): Promise<string> {
    const res = await request(`${serverUrl}${SERVICE}GetCommit`, { method: 'POST', body: JSON.stringify({ repoId, sha, skipFiles: true }) });
    if (res.status !== 200) {throw new Error(`GetCommit failed: ${res.status} ${res.body}`);}
    return (JSON.parse(res.body).commit?.chatId as string | undefined) ?? '';
}

/** Binds a chat to a commit on a running server through GitService Run{bindChat}. */
export async function bindCommitChat(serverUrl: string, repoId: string, sha: string, chatId: string): Promise<void> {
    const res = await request(`${serverUrl}${SERVICE}Run`, { method: 'POST', body: JSON.stringify({ repoId, bindChat: { sha, chatId } }) });
    if (res.status !== 200) {throw new Error(`bindChat failed: ${res.status} ${res.body}`);}
}
