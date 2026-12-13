import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import {
    BranchSchema, ChangeStage, CommitSchema, FileChangeSchema, FileStatus, RepoService,
    codePointRange, codePointRangesOf, type Commit, type FileChange,
} from '@plusplusoneplusplus/coc-api';
import { loopbackJson } from './loopback';

export interface RepoServiceDeps {
    /** This server's own REST base URL; every read and the commit go through its repo and git routes. */
    getLocalBaseUrl: () => string;
}

interface TreeEntryJson { name: string; type: 'dir' | 'file'; size?: number; path: string }
interface ChangeJson { filePath: string; oldPath?: string; status: string; stage: string; additions?: number; deletions?: number; isBinary?: boolean }
interface CommitJson { hash: string; shortHash: string; subject: string; author: string; date: string; parentHashes: string[]; body?: string }
interface BranchJson { name: string; isCurrent: boolean; isRemote: boolean; lastCommitSubject?: string; lastCommitDate?: string }

const STATUS: Record<string, FileStatus> = {
    M: FileStatus.MODIFIED, A: FileStatus.ADDED, D: FileStatus.DELETED, R: FileStatus.RENAMED,
    C: FileStatus.COPIED, U: FileStatus.CONFLICTED, '?': FileStatus.UNTRACKED,
};
const STAGE: Record<string, ChangeStage> = { staged: ChangeStage.STAGED, unstaged: ChangeStage.UNSTAGED, untracked: ChangeStage.UNTRACKED };

const ts = (value: string | undefined) => {
    const date = value ? new Date(value) : undefined;
    return date && Number.isFinite(date.getTime()) ? timestampFromDate(date) : undefined;
};

const query = (params: Record<string, string | number | boolean | undefined>) => {
    const q = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== '' && value !== false) {q.set(key, String(value));}
    }
    const text = q.toString();
    return text ? `?${text}` : '';
};

const required = (value: string, name: string) => {
    if (!value) {throw new ConnectError(`${name} is required`, Code.InvalidArgument);}
    return value;
};

/** Encodes a repo-relative path for a `/files/<path>/diff` route segment, keeping its slashes. */
const filePath = (p: string) => p.split('/').map(encodeURIComponent).join('/');

export function toFileChange(c: ChangeJson): FileChange {
    return create(FileChangeSchema, {
        path: c.filePath,
        oldPath: c.oldPath ?? '',
        status: STATUS[c.status] ?? FileStatus.UNSPECIFIED,
        stage: STAGE[c.stage] ?? ChangeStage.UNSPECIFIED,
        additions: c.additions ?? 0,
        deletions: c.deletions ?? 0,
        binary: c.isBinary ?? false,
    });
}

export function toCommit(c: CommitJson): Commit {
    return create(CommitSchema, {
        sha: c.hash, shortSha: c.shortHash, subject: c.subject, body: (c.body ?? '').trim(),
        author: c.author, committedAt: ts(c.date), parentShas: c.parentHashes,
    });
}

export function createRepoService(deps: RepoServiceDeps): ServiceImpl<typeof RepoService> {
    const get = <T>(pathname: string) => loopbackJson<T>(deps.getLocalBaseUrl(), pathname);
    const repo = (id: string) => `/api/repos/${encodeURIComponent(required(id, 'repo_id'))}`;
    const git = (id: string) => `/api/workspaces/${encodeURIComponent(required(id, 'repo_id'))}/git`;

    return {
        async listFiles(req) {
            const result = await get<{ entries: TreeEntryJson[]; truncated?: boolean }>(`${repo(req.repoId)}/tree${query({ path: req.path || undefined })}`);
            return {
                entries: result.entries.map(e => ({ name: e.name, path: e.path, isDir: e.type === 'dir', size: BigInt(e.size ?? 0) })),
                truncated: result.truncated ?? false,
            };
        },

        async readFile(req) {
            const blob = await get<{ content: string; encoding: 'utf-8' | 'base64'; mimeType: string }>(`${repo(req.repoId)}/blob${query({ path: required(req.path, 'path') })}`);
            return { content: blob.content, binary: blob.encoding === 'base64', mimeType: blob.mimeType };
        },

        async findFiles(req) {
            const limit = Math.min(req.limit > 0 ? req.limit : 50, 200);
            const result = await get<{ results: Array<{ path: string; indices?: number[] }>; truncated?: boolean }>(
                `${repo(req.repoId)}/search${query({ q: req.query, limit })}`);
            return {
                files: result.results.map(r => ({ path: r.path, highlights: codePointRangesOf(r.path, r.indices ?? []) })),
                truncated: result.truncated ?? false,
            };
        },

        async searchText(req) {
            const limit = Math.min(req.limit > 0 ? req.limit : 200, 500);
            const result = await get<{ matches: Array<{ path: string; line: number; text: string; startColumn: number; endColumn: number }>; truncated?: boolean }>(
                `${repo(req.repoId)}/search/content${query({
                    q: required(req.query, 'query'), path: req.path || undefined, caseSensitive: req.caseSensitive,
                    wholeWord: req.wholeWord, regex: req.regex, limit,
                })}`);
            // The route returns one row per hit; a line with several hits becomes one match.
            const byLine = new Map<string, { path: string; line: number; text: string; highlights: Array<{ start: number; length: number }> }>();
            for (const m of result.matches) {
                const key = `${m.path}\n${m.line}`;
                const entry = byLine.get(key) ?? { path: m.path, line: m.line, text: m.text, highlights: [] };
                entry.highlights.push(codePointRange(m.text, m.startColumn, m.endColumn));
                byLine.set(key, entry);
            }
            return { matches: [...byLine.values()], truncated: result.truncated ?? false };
        },

        async getStatus(req) {
            const [branch, changes] = await Promise.all([
                get<{ name: string; isDetached: boolean; detachedHash?: string; ahead: number; behind: number; trackingBranch?: string }>(`${git(req.repoId)}/branch-status`),
                get<{ changes: ChangeJson[]; repoState?: { operation?: string }; untrackedTruncated?: boolean }>(`${git(req.repoId)}/changes`),
            ]);
            const operation = changes.repoState?.operation;
            return {
                branch: branch.isDetached ? '' : branch.name,
                detachedSha: branch.isDetached ? branch.detachedHash ?? '' : '',
                upstream: branch.trackingBranch ?? '',
                ahead: branch.ahead,
                behind: branch.behind,
                changes: changes.changes.map(toFileChange),
                untrackedTruncated: changes.untrackedTruncated ?? false,
                operation: operation && operation !== 'none' ? operation : '',
            };
        },

        async getDiff(req) {
            const path = filePath(required(req.path, 'path'));
            let result: { diff: string; truncated?: boolean };
            if (req.source.case === 'commitSha') {
                result = await get(`${git(req.repoId)}/commits/${encodeURIComponent(req.source.value)}/files/${path}/diff${query({ oldPath: req.oldPath || undefined })}`);
            } else if (req.source.case === 'stage' && req.source.value === ChangeStage.UNTRACKED) {
                // An untracked file has no patch; show its whole text as added lines.
                const blob = await get<{ content: string; encoding: string }>(`${repo(req.repoId)}/blob${query({ path: req.path })}`);
                const lines = blob.encoding === 'base64' ? [] : blob.content.replace(/\n$/, '').split('\n');
                result = { diff: blob.encoding === 'base64' ? '' : `--- /dev/null\n+++ b/${req.path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map(l => `+${l}`).join('\n')}\n` };
            } else {
                const stage = req.source.case === 'stage' && req.source.value === ChangeStage.STAGED ? 'staged' : undefined;
                result = await get(`${git(req.repoId)}/changes/files/${path}/diff${query({ stage })}`);
            }
            return { diff: result.diff, truncated: result.truncated ?? false };
        },

        async listCommits(req) {
            const limit = Math.min(req.pageSize > 0 ? req.pageSize : 50, 200);
            const skip = Number.parseInt(req.pageToken || '0', 10) || 0;
            const result = await get<{ commits: CommitJson[]; unpushedCount: number }>(
                `${git(req.repoId)}/commits${query({ limit: limit + 1, skip, search: req.query || undefined })}`);
            const more = result.commits.length > limit;
            return {
                commits: result.commits.slice(0, limit).map(toCommit),
                nextPageToken: more ? String(skip + limit) : '',
                unpushedCount: result.unpushedCount,
            };
        },

        async getCommit(req) {
            if (!/^[a-f0-9]{4,40}$/.test(req.sha)) {throw new ConnectError(`commit ${req.sha} not found`, Code.NotFound);}
            const [commit, files] = await Promise.all([
                get<CommitJson>(`${git(req.repoId)}/commits/${req.sha}`),
                get<{ files: Array<{ path: string; oldPath?: string; status: string; additions?: number; deletions?: number }> }>(`${git(req.repoId)}/commits/${req.sha}/files`),
            ]);
            return {
                commit: toCommit(commit),
                files: files.files.map(f => toFileChange({ filePath: f.path, oldPath: f.oldPath, status: f.status, stage: '', additions: f.additions, deletions: f.deletions })),
            };
        },

        async listBranches(req) {
            const type = req.remote ? 'remote' : 'local';
            const result = await get<Partial<Record<'local' | 'remote', { branches: BranchJson[] }>>>(`${git(req.repoId)}/branches${query({ type, limit: 500 })}`);
            return {
                branches: (result[type]?.branches ?? []).map(b => create(BranchSchema, {
                    name: b.name, current: b.isCurrent, remote: b.isRemote,
                    lastCommitSubject: b.lastCommitSubject ?? '', lastCommitAt: ts(b.lastCommitDate),
                })),
            };
        },

        async commit(req) {
            const message = required(req.message.trim(), 'message');
            const result = await loopbackJson<{ hash?: string; fileCount?: number }>(deps.getLocalBaseUrl(), `${git(req.repoId)}/commit`, 'POST', { message });
            return { sha: result.hash ?? '', fileCount: result.fileCount ?? 0 };
        },
    };
}

export function registerRepoService(router: ConnectRouter, deps: RepoServiceDeps): void {
    router.service(RepoService, createRepoService(deps));
}
