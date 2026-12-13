import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import {
    BranchSchema, ChangeStage, CommitSchema, FileChangeSchema, FileStatus, RepoService,
    type Branch, type Commit, type FileChange,
} from '../gen/coc/v1/repo_pb';
import { snippetAround } from '../search';

/** One mock repo: its files, history and uncommitted changes. */
export interface MockRepo {
    files: Record<string, string>;
    branch: string;
    upstream: string;
    ahead: number;
    behind: number;
    changes: FileChange[];
    /** Unified diffs by `stage:path` or `sha:path`. */
    diffs: Record<string, string>;
    commits: { commit: Commit; files: FileChange[] }[];
    branches: Branch[];
}

const MINUTE = 60_000;

export function defaultMockRepos(now: Date = new Date()): Record<string, MockRepo> {
    const at = (minutesAgo: number) => timestampFromDate(new Date(now.getTime() - minutesAgo * MINUTE));
    const change = (path: string, status: FileStatus, stage: ChangeStage, additions = 0, deletions = 0) =>
        create(FileChangeSchema, { path, status, stage, additions, deletions });
    const commit = (sha: string, subject: string, minutesAgo: number, parent: string) => create(CommitSchema, {
        sha, shortSha: sha.slice(0, 7), subject, author: 'Mock Author', committedAt: at(minutesAgo), parentShas: parent ? [parent] : [],
    });
    const c2 = 'b2c3d4e5f60718293a4b5c6d7e8f901234567890';
    const c1 = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
    return {
        'repo-shortcuts': {
            files: {
                'README.md': '# shortcuts\n\nCoC lives here.\n',
                'package.json': '{\n  "name": "shortcuts",\n  "private": true\n}\n',
                'packages/coc-api/README.md': '# coc-api\n\nProtos and generated clients.\n',
                'packages/coc-api/src/index.ts': "export * from './client';\nexport const API_VERSION = 5;\n",
                'packages/coc/src/server/index.ts': '// The CoC server.\nexport function startServer() {\n  return listen(4000);\n}\n',
                'media/logo.png': 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
            },
            branch: 'main',
            upstream: 'origin/main',
            ahead: 1,
            behind: 0,
            changes: [
                change('README.md', FileStatus.MODIFIED, ChangeStage.STAGED, 1, 0),
                change('packages/coc/src/server/index.ts', FileStatus.MODIFIED, ChangeStage.UNSTAGED, 2, 1),
                change('notes.txt', FileStatus.UNTRACKED, ChangeStage.UNTRACKED),
            ],
            diffs: {
                'staged:README.md': '--- a/README.md\n+++ b/README.md\n@@ -1,3 +1,4 @@\n # shortcuts\n \n CoC lives here.\n+See packages/coc-api for the API.\n',
                'unstaged:packages/coc/src/server/index.ts': '--- a/packages/coc/src/server/index.ts\n+++ b/packages/coc/src/server/index.ts\n@@ -1,4 +1,5 @@\n // The CoC server.\n export function startServer() {\n-  return listen(4000);\n+  const port = 4000;\n+  return listen(port);\n }\n',
                [`${c2}:packages/coc-api/src/index.ts`]: "--- a/packages/coc-api/src/index.ts\n+++ b/packages/coc-api/src/index.ts\n@@ -1,2 +1,2 @@\n export * from './client';\n-export const API_VERSION = 4;\n+export const API_VERSION = 5;\n",
            },
            commits: [
                { commit: commit(c2, 'coc-api: RepoService', 30, c1), files: [change('packages/coc-api/src/index.ts', FileStatus.MODIFIED, ChangeStage.UNSPECIFIED, 1, 1)] },
                { commit: commit(c1, 'Initial commit', 600, ''), files: [change('README.md', FileStatus.ADDED, ChangeStage.UNSPECIFIED, 3, 0)] },
            ],
            branches: [
                create(BranchSchema, { name: 'main', current: true, lastCommitSubject: 'coc-api: RepoService', lastCommitAt: at(30) }),
                create(BranchSchema, { name: 'feature/ios', lastCommitSubject: 'Mock UI', lastCommitAt: at(300) }),
                create(BranchSchema, { name: 'origin/main', remote: true, lastCommitSubject: 'Initial commit', lastCommitAt: at(600) }),
            ],
        },
    };
}

/** Fuzzy match: every query character in order; ranges cover the matched characters. */
function fuzzy(path: string, query: string): { start: number; length: number }[] | undefined {
    const chars = Array.from(path.toLowerCase());
    const ranges: { start: number; length: number }[] = [];
    let at = 0;
    for (const q of Array.from(query.toLowerCase())) {
        while (at < chars.length && chars[at] !== q) {at++;}
        if (at >= chars.length) {return undefined;}
        const last = ranges[ranges.length - 1];
        if (last && last.start + last.length === at) {last.length++;} else {ranges.push({ start: at, length: 1 });}
        at++;
    }
    return ranges;
}

export function createMockRepoService(repos: Record<string, MockRepo>): ServiceImpl<typeof RepoService> {
    const repo = (id: string) => {
        const found = repos[id];
        if (!found) {throw new ConnectError(`repo ${id} not found`, Code.NotFound);}
        return found;
    };
    const clean = (p: string) => p.replace(/^\/+|\/+$/g, '');
    return {
        listFiles(req) {
            const r = repo(req.repoId);
            const dir = clean(req.path);
            const prefix = dir ? `${dir}/` : '';
            const entries = new Map<string, { isDir: boolean; size: number }>();
            for (const [p, content] of Object.entries(r.files)) {
                if (!p.startsWith(prefix)) {continue;}
                const [head, ...rest] = p.slice(prefix.length).split('/');
                entries.set(head, rest.length > 0 ? { isDir: true, size: 0 } : { isDir: false, size: content.length });
            }
            if (dir && entries.size === 0) {throw new ConnectError(`folder ${dir} not found`, Code.NotFound);}
            return {
                entries: [...entries].map(([name, e]) => ({ name, path: prefix + name, isDir: e.isDir, size: BigInt(e.size) }))
                    .sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name)),
            };
        },
        readFile(req) {
            const content = repo(req.repoId).files[clean(req.path)];
            if (content === undefined) {throw new ConnectError(`file ${req.path} not found`, Code.NotFound);}
            const binary = /\.(png|jpe?g|gif)$/i.test(req.path);
            return { content, binary, mimeType: binary ? 'image/png' : 'text/plain' };
        },
        findFiles(req) {
            const limit = Math.min(req.limit > 0 ? req.limit : 50, 200);
            const files = Object.keys(repo(req.repoId).files).flatMap(path => {
                const highlights = req.query ? fuzzy(path, req.query) : [];
                return highlights ? [{ path, highlights }] : [];
            }).sort((a, b) => a.highlights.length - b.highlights.length || a.path.length - b.path.length);
            return { files: files.slice(0, limit), truncated: files.length > limit };
        },
        searchText(req) {
            if (!req.query) {throw new ConnectError('query is required', Code.InvalidArgument);}
            const limit = Math.min(req.limit > 0 ? req.limit : 200, 500);
            const under = clean(req.path);
            const matches = Object.entries(repo(req.repoId).files)
                .filter(([p]) => !under || p.startsWith(`${under}/`))
                .flatMap(([path, content]) => content.split('\n').flatMap((text, i) => {
                    const hit = req.caseSensitive ? (text.includes(req.query) ? snippetAround(text, req.query, 10_000) : undefined) : snippetAround(text, req.query, 10_000);
                    return hit ? [{ path, line: i + 1, text, highlights: hit.highlights }] : [];
                }));
            return { matches: matches.slice(0, limit), truncated: matches.length > limit };
        },
        getStatus(req) {
            const r = repo(req.repoId);
            return { branch: r.branch, upstream: r.upstream, ahead: r.ahead, behind: r.behind, changes: r.changes };
        },
        getDiff(req) {
            const r = repo(req.repoId);
            const key = req.source.case === 'commitSha' ? `${req.source.value}:${req.path}`
                : `${req.source.value === ChangeStage.STAGED ? 'staged' : 'unstaged'}:${req.path}`;
            return { diff: r.diffs[key] ?? '' };
        },
        listCommits(req) {
            const r = repo(req.repoId);
            const all = r.commits.map(c => c.commit).filter(c => !req.query || c.subject.toLowerCase().includes(req.query.toLowerCase()));
            const start = Number.parseInt(req.pageToken || '0', 10) || 0;
            const end = start + Math.min(req.pageSize > 0 ? req.pageSize : 50, 200);
            return { commits: all.slice(start, end), nextPageToken: end < all.length ? String(end) : '', unpushedCount: r.ahead };
        },
        getCommit(req) {
            const found = repo(req.repoId).commits.find(c => c.commit.sha.startsWith(req.sha) && req.sha.length >= 4);
            if (!found) {throw new ConnectError(`commit ${req.sha} not found`, Code.NotFound);}
            return { commit: found.commit, files: found.files };
        },
        listBranches(req) {
            return { branches: repo(req.repoId).branches.filter(b => b.remote === req.remote) };
        },
        commit(req) {
            const r = repo(req.repoId);
            if (!req.message.trim()) {throw new ConnectError('message is required', Code.InvalidArgument);}
            const staged = r.changes.filter(c => c.stage === ChangeStage.STAGED);
            const taken = staged.length > 0 ? staged : r.changes;
            if (taken.length === 0) {throw new ConnectError('nothing to commit', Code.FailedPrecondition);}
            const sha = Array.from({ length: 40 }, (_, i) => '0123456789abcdef'[(i * 7 + r.commits.length) % 16]).join('');
            const made = create(CommitSchema, {
                sha, shortSha: sha.slice(0, 7), subject: req.message.split('\n')[0], body: req.message.split('\n').slice(1).join('\n').trim(),
                author: 'Mock Author', committedAt: timestampFromDate(new Date()), parentShas: r.commits[0] ? [r.commits[0].commit.sha] : [],
            });
            r.commits.unshift({ commit: made, files: taken.map(c => create(FileChangeSchema, { ...c, stage: ChangeStage.UNSPECIFIED })) });
            r.changes = r.changes.filter(c => !taken.includes(c));
            r.ahead++;
            return { sha, fileCount: taken.length };
        },
    };
}
