import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { createMockNotesMirror } from './mock-notes-mirror';
import { mockPullAll } from './mock-project-activity';
import type { MockProjectMember } from './mock-project-search';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import {
    BranchSchema, ChangeStage, CommitSchema, CompareBase, FileChangeSchema, FileStatus, GitService, ResetMode,
    RunResponseSchema, type Branch, type Commit, type FileChange, type RunRequest,
} from '../gen/coc/v1/git_pb';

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
    /** Absolute folder on the "server"; absolute paths under it count as in the repo. */
    rootPath?: string;
    /** A stopped merge or rebase ('merge' | 'rebase'); empty when none. */
    operation?: string;
    /** Chat bound to a commit, by full sha. */
    chatBindings?: Record<string, string>;
}

/** A repo with one commit and a clean tree, for repos the fixtures give no contents. */
export function blankMockRepo(name: string, rootPath = '', now: Date = new Date()): MockRepo {
    const sha = Array.from(`${name}0123456789abcdef`.repeat(4)).map(c => '0123456789abcdef'[c.charCodeAt(0) % 16]).join('').slice(0, 40);
    const at = timestampFromDate(new Date(now.getTime() - 60 * MINUTE));
    return {
        files: { 'README.md': `# ${name}\n` },
        branch: 'main', upstream: 'origin/main', ahead: 0, behind: 0, changes: [], diffs: {},
        commits: [{
            commit: create(CommitSchema, { sha, shortSha: sha.slice(0, 7), subject: 'Initial commit', author: 'Mock Author', committedAt: at }),
            files: [create(FileChangeSchema, { path: 'README.md', status: FileStatus.ADDED, stage: ChangeStage.UNSPECIFIED, additions: 1 })],
        }],
        branches: [create(BranchSchema, { name: 'main', current: true, lastCommitSubject: 'Initial commit', lastCommitAt: at })],
        rootPath,
    };
}

/**
 * `p` as a repo-relative path with `/`, or undefined when it leaves the repo
 * (`../x`, or an absolute path outside `rootPath`), as the real server checks.
 */
export function mockRepoPath(rootPath: string | undefined, p: string): string | undefined {
    let rest = p.trim().replace(/\\/g, '/');
    if (rest.startsWith('/') || /^[a-zA-Z]:\//.test(rest)) {
        const root = (rootPath ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
        if (!root || !(rest === root || rest.startsWith(`${root}/`))) {return undefined;}
        rest = rest.slice(root.length);
    }
    const out: string[] = [];
    for (const part of rest.split('/')) {
        if (part === '' || part === '.') {continue;}
        if (part === '..') {
            if (out.length === 0) {return undefined;}
            out.pop();
        } else {
            out.push(part);
        }
    }
    return out.length > 0 ? out.join('/') : undefined;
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
                'notes.txt': 'Scratch notes, not committed yet.\n',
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
export function fuzzy(path: string, query: string): { start: number; length: number }[] | undefined {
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

function repoIn(repos: Record<string, MockRepo>) {
    return (id: string) => {
        if (!id || !id.trim()) {throw new ConnectError('repo_id is required', Code.InvalidArgument);}
        const found = repos[id];
        if (!found) {throw new ConnectError(`repo ${id} not found`, Code.NotFound);}
        return found;
    };
}

const shaFor = (seed: number) => Array.from({ length: 40 }, (_, i) => '0123456789abcdef'[(i * 7 + seed) % 16]).join('');

/** Commits the staged changes, or every change when nothing is staged. */
function commitChanges(r: MockRepo, message: string): { sha: string; fileCount: number; mode: string } {
    const staged = r.changes.filter(c => c.stage === ChangeStage.STAGED);
    const taken = staged.length > 0 ? staged : r.changes;
    if (taken.length === 0) {throw new ConnectError('nothing to commit', Code.FailedPrecondition);}
    const sha = shaFor(r.commits.length);
    const made = create(CommitSchema, {
        sha, shortSha: sha.slice(0, 7), subject: message.split('\n')[0], body: message.split('\n').slice(1).join('\n').trim(),
        author: 'Mock Author', committedAt: timestampFromDate(new Date()), parentShas: r.commits[0] ? [r.commits[0].commit.sha] : [],
    });
    r.commits.unshift({ commit: made, files: taken.map(c => create(FileChangeSchema, { ...c, stage: ChangeStage.UNSPECIFIED })) });
    r.changes = r.changes.filter(c => !taken.includes(c));
    r.ahead++;
    return { sha, fileCount: taken.length, mode: staged.length > 0 ? 'staged' : 'all' };
}

/** A repo's notes folder in the mock: its own tiny git history. */
interface MockNotes {
    initialized: boolean;
    /** Uncommitted note edits: path -> current text. */
    changes: Map<string, string>;
    commits: Array<{ sha: string; subject: string; at: Date; files: Map<string, string> }>;
}

function mockNotesRun(n: MockNotes, op: RunRequest['op'], shaFor: (i: number) => string): MessageInitShape<typeof RunResponseSchema> {
    const needInit = () => { if (!n.initialized) {throw new ConnectError('Notes git repository is not initialized', Code.FailedPrecondition);} };
    const commit = (subject: string, paths: string[]) => {
        const files = new Map([...n.changes].filter(([p]) => paths.length === 0 || paths.includes(p)));
        if (files.size === 0) {return undefined;}
        const sha = shaFor(1000 + n.commits.length);
        n.commits.unshift({ sha, subject, at: new Date(), files });
        for (const p of files.keys()) {n.changes.delete(p);}
        return sha;
    };
    switch (op.case) {
        case 'init': n.initialized = true; return { success: true };
        case 'deinit': n.initialized = false; return { success: true };
        case 'sync': {
            needInit();
            const committed = !!commit('Sync notes', []);
            return { success: true, branch: 'main', committed, pulled: false, pushed: true };
        }
        case 'resetFromOrigin': n.initialized = true; n.changes.clear(); return { success: true, branch: 'main' };
        case 'commit': {
            needInit();
            if (op.value.paths.length > 0 && !op.value.message.trim()) {throw new ConnectError('message is required when committing paths', Code.InvalidArgument);}
            const sha = commit(op.value.message.trim() || 'Update notes', op.value.paths);
            if (!sha && op.value.paths.length > 0) {throw new ConnectError('No changes to commit for these files', Code.InvalidArgument);}
            return { success: true, committed: !!sha, sha: sha ?? '', message: sha ? n.commits[0].subject : '' };
        }
        case 'restoreFile': {
            needInit();
            const found = n.commits.find(c => c.sha.startsWith(op.value.sha))?.files.get(op.value.path);
            if (found === undefined) {throw new ConnectError(`File not found at revision ${op.value.sha}`, Code.NotFound);}
            n.changes.set(op.value.path, found);
            return { success: true, mtimeMs: Date.now() };
        }
        default: throw new ConnectError(`${op.case ?? 'op'} is not supported on notes`, Code.InvalidArgument);
    }
}

export function createMockGitService(
    repos: Record<string, MockRepo>,
    projectMembers: (projectId: string) => MockProjectMember[] | undefined = () => undefined,
): ServiceImpl<typeof GitService> {
    const repo = repoIn(repos);
    const notesByRepo = new Map<string, MockNotes>();
    const notes = (repoId: string): MockNotes => {
        repo(repoId);
        let n = notesByRepo.get(repoId);
        if (!n) {
            n = { initialized: true, changes: new Map([['Journal/today.md', '# Today\n\nShip notes on GitService.\n']]), commits: [
                { sha: shaFor(999), subject: 'Add the journal', at: new Date(Date.now() - 3_600_000), files: new Map([['Journal/today.md', '# Today\n']]) },
                { sha: shaFor(998), subject: '[v] First draft', at: new Date(Date.now() - 7_200_000), files: new Map([['Journal/today.md', '# Draft\n']]) },
            ] };
            notesByRepo.set(repoId, n);
        }
        return n;
    };
    const notesCommit = (c: MockNotes['commits'][number]) => create(CommitSchema, {
        sha: c.sha, shortSha: c.sha.slice(0, 7), subject: c.subject, committedAt: timestampFromDate(c.at),
        filesChanged: c.files.size, checkpoint: c.subject.startsWith('[v] '),
    });
    let jobs = 0;
    type Answer = MessageInitShape<typeof RunResponseSchema>;
    const ok = (extra: Omit<Answer, '$typeName'> = {}): Answer => ({ success: true, ...extra });
    const job = () => ok({ jobId: `mock-job-${++jobs}` });
    const need = (value: string, name: string) => {
        if (!value.trim()) {throw new ConnectError(`${name} is required`, Code.InvalidArgument);}
        return value.trim();
    };
    const branch = (r: MockRepo, name: string) => r.branches.find(b => !b.remote && b.name === name);
    const mirrors = createMockNotesMirror();
    const formatPatch = (repoId: string, shas: string[]) => {
        const r = repo(repoId);
        if (shas.length === 0) {throw new ConnectError('format_patch.shas is required', Code.InvalidArgument);}
        const commits = shas.map(sha => {
            const found = r.commits.find(c => c.commit.sha.startsWith(sha) && sha.length >= 4);
            if (!found) {throw new ConnectError(`commit ${sha} not found`, Code.NotFound);}
            return { sha: found.commit.sha, subject: found.commit.subject, author: found.commit.author, authoredAt: found.commit.committedAt };
        });
        const diff = commits.map(c => `From ${c.sha} Mon Sep 17 00:00:00 2001\nSubject: [PATCH] ${c.subject}\n\n`).join('');
        return { diff, patchSource: { repoId, repoName: repoId, commits, repoSlug: repoId.toLowerCase() } };
    };
    return {
        getStatus(req) {
            if (req.notesMirror) {return { notesMirror: mirrors.get(req.repoId) };}
            if (req.notes) {
                const n = notes(req.repoId);
                if (!n.initialized) {return { uninitialized: true };}
                return { branch: 'main', changes: [...n.changes.keys()].map(path => create(FileChangeSchema, { path, status: FileStatus.MODIFIED, stage: ChangeStage.UNSTAGED })) };
            }
            const r = repo(req.repoId);
            return { branch: r.branch, upstream: r.upstream, ahead: r.ahead, behind: r.behind, changes: req.skipChanges ? [] : r.changes, operation: r.operation ?? '', rootPath: `/mock/${req.repoId}` };
        },
        diff(req) {
            if (req.source.case === 'formatPatch') {return formatPatch(req.repoId, req.source.value.shas);}
            if (req.notes && req.sides) {
                const sha = req.source.case === 'commitSha' ? req.source.value : '';
                const content = notes(req.repoId).commits.find(c => c.sha.startsWith(sha) && sha.length >= 4)?.files.get(req.path);
                if (content === undefined) {throw new ConnectError(`File not found at revision ${sha}`, Code.NotFound);}
                return { head: { content, ref: sha, exists: true } };
            }
            if (req.notes) {
                const n = notes(req.repoId);
                const source = req.source.case === 'commitSha' ? n.commits.find(c => c.sha.startsWith(req.source.value as string))?.files : n.changes;
                if (!source) {throw new ConnectError(`Commit not found: ${req.source.value}`, Code.NotFound);}
                const files = [...source].map(([path, text]) => ({ path, status: FileStatus.MODIFIED, diff: `--- a/${path}\n+++ b/${path}\n${text.split('\n').map(l => `+${l}`).join('\n')}\n` }));
                return req.path ? { diff: files.find(f => f.path === req.path)?.diff ?? '' } : { files };
            }
            const r = repo(req.repoId);
            need(req.path, 'path');
            const rel = mockRepoPath(r.rootPath, req.path);
            if (!rel) {throw new ConnectError('Path is outside the workspace', Code.InvalidArgument);}
            // A compare diff is the path's change on the branch: the newest unpushed commit that touched it.
            const branchSha = () => r.commits.slice(0, r.ahead).find(c => c.files.some(f => f.path === rel))?.commit.sha ?? '';
            const key = req.source.case === 'commitSha' ? `${req.source.value}:${rel}`
                : req.source.case === 'compare' ? `${branchSha()}:${rel}`
                : `${req.source.value === ChangeStage.STAGED ? 'staged' : 'unstaged'}:${rel}`;
            return { diff: r.diffs[key] ?? '' };
        },
        listCommits(req) {
            if (req.notes) {
                const all = notes(req.repoId).commits.filter(c => !req.path || c.files.has(req.path)).map(notesCommit);
                const start = Number.parseInt(req.pageToken || '0', 10) || 0;
                const end = start + Math.min(req.pageSize > 0 ? req.pageSize : 50, 200);
                return { commits: all.slice(start, end), nextPageToken: end < all.length ? String(end) : '' };
            }
            const r = repo(req.repoId);
            const all = r.commits.map(c => c.commit).filter(c => !req.query || c.subject.toLowerCase().includes(req.query.toLowerCase()));
            const start = Number.parseInt(req.pageToken || '0', 10) || 0;
            const end = start + Math.min(req.pageSize > 0 ? req.pageSize : 50, 200);
            return { commits: all.slice(start, end), nextPageToken: end < all.length ? String(end) : '', unpushedCount: r.ahead };
        },
        getCommit(req) {
            const found = repo(req.repoId).commits.find(c => c.commit.sha.startsWith(req.sha) && req.sha.length >= 4);
            if (!found) {throw new ConnectError(`commit ${req.sha} not found`, Code.NotFound);}
            const chatId = repo(req.repoId).chatBindings?.[found.commit.sha] ?? '';
            return { commit: chatId ? create(CommitSchema, { ...found.commit, chatId }) : found.commit, files: req.skipFiles ? [] : found.files };
        },
        listBranches(req) {
            const all = repo(req.repoId).branches.filter(b => b.remote === req.remote && (!req.query || b.name.includes(req.query)));
            const start = Number.parseInt(req.pageToken || '0', 10) || 0;
            const end = start + Math.min(req.pageSize > 0 ? req.pageSize : 100, 500);
            return { branches: all.slice(start, end), nextPageToken: end < all.length ? String(end) : '', totalCount: all.length };
        },
        compare(req) {
            const r = repo(req.repoId);
            const base = req.base === CompareBase.UPSTREAM ? CompareBase.UPSTREAM : CompareBase.DEFAULT_BRANCH;
            const unpushed = r.commits.slice(0, r.ahead);
            if (!unpushed.length) {return { onBase: true, branch: r.branch, base, baseRef: r.upstream };}
            const files = unpushed.flatMap(c => c.files);
            return {
                branch: r.branch, base, baseRef: r.upstream, headRef: 'HEAD',
                headSha: unpushed[0].commit.sha, baseSha: r.commits[r.ahead]?.commit.sha ?? '', mergeBase: r.commits[r.ahead]?.commit.sha ?? '',
                commitCount: unpushed.length, fileCount: files.length, files, commits: unpushed.map(c => c.commit),
                additions: files.reduce((n, f) => n + f.additions, 0), deletions: files.reduce((n, f) => n + f.deletions, 0),
            };
        },
        blame(req) {
            const r = repo(req.repoId);
            const text = r.files[need(req.path, 'path')];
            const head = r.commits[0]?.commit;
            if (text === undefined || !head) {return {};}
            return {
                lines: text.replace(/\n$/, '').split('\n').map(line => ({ sha: head.sha, text: line })),
                commits: [create(CommitSchema, { ...head, file: create(FileChangeSchema, { path: req.path }) })],
            };
        },
        listWorktrees(req) {
            repo(req.repoId);
            return { worktrees: [] };
        },
        getOperation(req) {
            repo(req.repoId);
            if (!req.id) {return {};}
            return { operation: { id: req.id, kind: 'pull', status: 'success', startedAt: timestampFromDate(new Date()), finishedAt: timestampFromDate(new Date()) } };
        },
        run(req: RunRequest): Answer {
            if (req.notes) {return mockNotesRun(notes(req.repoId), req.op, shaFor);}
            if (req.op.case === 'init' || req.op.case === 'deinit' || req.op.case === 'sync' || req.op.case === 'resetFromOrigin' || req.op.case === 'restoreFile') {
                throw new ConnectError(`${req.op.case} is only for notes`, Code.InvalidArgument);
            }
            if (req.op.case === 'clone') {return mockClone(req.op.value);}
            if (req.op.case === 'syncNotesMirror') {return ok({ notesMirror: mirrors.sync(req.repoId) });}
            if (req.op.case === 'pullAll') {return mockPullAll(req.repoId, projectMembers(req.repoId), id => Boolean(repos[id]));}
            const r = repo(req.repoId);
            const op = req.op;
            if (op.case === 'stage' || op.case === 'unstage' || op.case === 'discard' || op.case === 'deleteUntracked') {
                // Same checks as the real server, before anything changes.
                const list = op.value.paths;
                if (list.some(p => !p.trim()) || ((op.case === 'discard' || op.case === 'deleteUntracked') && list.length === 0)) {
                    throw new ConnectError('paths must be non-empty', Code.InvalidArgument);
                }
                const rel = list.map(p => mockRepoPath(r.rootPath, p));
                if (rel.some(p => !p)) {throw new ConnectError('Path is outside the workspace', Code.InvalidArgument);}
                op.value.paths = rel as string[];
            }
            const paths = (p: { paths: string[] }) => new Set(p.paths);
            switch (op.case) {
                case 'stage': {
                    const set = paths(op.value);
                    r.changes = r.changes.map(c => set.has(c.path) ? create(FileChangeSchema, { ...c, stage: ChangeStage.STAGED }) : c);
                    return ok();
                }
                case 'unstage': {
                    const set = paths(op.value);
                    r.changes = r.changes.map(c => set.has(c.path) && c.stage === ChangeStage.STAGED
                        ? create(FileChangeSchema, { ...c, stage: c.status === FileStatus.UNTRACKED ? ChangeStage.UNTRACKED : ChangeStage.UNSTAGED }) : c);
                    return ok();
                }
                case 'discard': {
                    const set = paths(op.value);
                    r.changes = r.changes.filter(c => !(set.has(c.path) && c.stage === ChangeStage.UNSTAGED));
                    return ok();
                }
                case 'deleteUntracked': {
                    const set = paths(op.value);
                    r.changes = r.changes.filter(c => !(set.has(c.path) && c.stage === ChangeStage.UNTRACKED));
                    return ok();
                }
                case 'discardAll': {
                    const fileCount = r.changes.length;
                    r.changes = [];
                    return ok({ fileCount });
                }
                case 'revert': {
                    r.changes = r.changes.filter(c => !(c.path === op.value.path && c.stage === op.value.stage));
                    return ok();
                }
                case 'commit': {
                    const made = commitChanges(r, need(op.value.message, 'message'));
                    return ok({ sha: made.sha, fileCount: made.fileCount, commitMode: made.mode });
                }
                case 'amend': {
                    const head = r.commits[0];
                    if (!head) {throw new ConnectError('no commit to amend', Code.FailedPrecondition);}
                    head.commit = create(CommitSchema, { ...head.commit, subject: need(op.value.title, 'title'), body: op.value.body });
                    return ok({ sha: head.commit.sha });
                }
                case 'branchCreate': {
                    const name = need(op.value.name, 'name');
                    if (branch(r, name)) {return { success: false, message: `a branch named '${name}' already exists` };}
                    r.branches.push(create(BranchSchema, { name, current: false }));
                    if (op.value.checkout) {r.branches.forEach(b => { b.current = !b.remote && b.name === name; }); r.branch = name;}
                    return ok();
                }
                case 'branchSwitch': {
                    const name = need(op.value, 'branch');
                    if (!branch(r, name)) {return { success: false, message: `no branch named '${name}'` };}
                    if (r.changes.some(c => c.stage !== ChangeStage.UNTRACKED)) {
                        throw new ConnectError('Commit or stash your changes before switching branches', Code.FailedPrecondition);
                    }
                    r.branches.forEach(b => { b.current = !b.remote && b.name === name; });
                    r.branch = name;
                    return ok();
                }
                case 'branchRename': {
                    const found = branch(r, need(op.value.oldName, 'old_name'));
                    if (!found) {return { success: false, message: `no branch named '${op.value.oldName}'` };}
                    found.name = need(op.value.newName, 'new_name');
                    if (found.current) {r.branch = found.name;}
                    return ok();
                }
                case 'branchDelete': {
                    const found = branch(r, need(op.value.name, 'name'));
                    if (!found) {return { success: false, message: `no branch named '${op.value.name}'` };}
                    if (found.current) {return { success: false, message: 'cannot delete the current branch' };}
                    r.branches = r.branches.filter(b => b !== found);
                    return ok();
                }
                case 'push':
                    r.ahead = 0;
                    return ok();
                case 'pull':
                    r.behind = 0;
                    return job();
                case 'fetch':
                case 'stash':
                case 'stashPop':
                    return ok();
                case 'continueOperation':
                case 'abortOperation':
                    if (r.operation !== 'merge' && r.operation !== 'rebase') {
                        throw new ConnectError('No merge or rebase is in progress', Code.FailedPrecondition);
                    }
                    r.operation = '';
                    return op.case === 'continueOperation' ? job() : ok();
                case 'merge':
                    need(op.value, 'branch');
                    return ok();
                case 'reset': {
                    need(op.value.sha, 'sha');
                    if (op.value.mode === ResetMode.HARD || op.value.mode === ResetMode.UNSPECIFIED) {r.changes = [];}
                    return ok();
                }
                case 'cherryPick': {
                    if (op.value.shas.length === 0) {throw new ConnectError('shas is required', Code.InvalidArgument);}
                    return ok({ appliedShas: op.value.shas, targetBranch: op.value.targetBranch, originalBranch: op.value.targetBranch ? r.branch : '' });
                }
                case 'rebaseAutosquash':
                case 'reword':
                case 'dropCommit':
                    return job();
                case 'rebaseReorder':
                    if (op.value.shas.length === 0) {throw new ConnectError('shas is required', Code.InvalidArgument);}
                    return { ...job(), taskId: `task-${Date.now()}` };
                case 'applyPatch': {
                    if (!op.value.patch.trim()) {throw new ConnectError('Missing or invalid format-patch payload', Code.InvalidArgument);}
                    if (r.changes.some(c => c.stage !== ChangeStage.UNTRACKED) && !op.value.stash) {
                        return { success: false, dirty: true, message: 'Target workspace has uncommitted changes' };
                    }
                    const count = op.value.source?.commits.length || 1;
                    return ok({ sha: r.commits[0]?.commit.sha ?? '', targetBranch: r.branch, stashed: op.value.stash, appliedCount: count, jobId: `job-${Date.now()}` });
                }
                case 'generateMessage': {
                    const files = r.changes.some(c => c.stage === ChangeStage.STAGED) ? r.changes.filter(c => c.stage === ChangeStage.STAGED) : r.changes;
                    if (files.length === 0) {return { success: false, message: 'Nothing to commit' };}
                    return ok({ generatedMessage: `Update ${files.map(f => f.path).join(', ')}`, fileCount: files.length, commitMode: files === r.changes ? 'all' : 'staged' });
                }
                case 'bindChat': {
                    const found = r.commits.find(c => c.commit.sha.startsWith(need(op.value.sha, 'sha')));
                    (r.chatBindings ??= {})[found?.commit.sha ?? op.value.sha] = need(op.value.chatId, 'chat_id');
                    return ok({ chatId: op.value.chatId });
                }
                case 'unbindChat':
                case 'freshChat': {
                    const key = Object.keys(r.chatBindings ?? {}).find(k => k.startsWith(need(op.value, 'sha')));
                    const chatId = key ? r.chatBindings![key] : '';
                    if (key) {delete r.chatBindings![key];}
                    return ok({ chatId: op.case === 'freshChat' ? chatId : '' });
                }
                case 'rebindChat': {
                    const key = Object.keys(r.chatBindings ?? {}).find(k => k.startsWith(need(op.value.oldSha, 'old_sha')));
                    if (!key) {throw new ConnectError('Binding not found', Code.NotFound);}
                    const chatId = r.chatBindings![key];
                    delete r.chatBindings![key];
                    r.chatBindings![need(op.value.newSha, 'new_sha')] = chatId;
                    return ok({ chatId });
                }
                case 'removeWorktree':
                    throw new ConnectError(`Worktree "${op.value}" not found`, Code.NotFound);
                default:
                    throw new ConnectError('op is required', Code.InvalidArgument);
            }
        },
    };
}

/** Run{clone} on the mock: checks the request like the real server and reports where the clone would land (nothing is cloned). */
function mockClone(op: { url: string; parentDir: string; dirName: string }): MessageInitShape<typeof RunResponseSchema> {
    const url = op.url.trim();
    const parentDir = op.parentDir.trim();
    if (!url || !parentDir) {throw new ConnectError('url and parent_dir are required', Code.InvalidArgument);}
    const dir = op.dirName.trim() || url.replace(/[?#].*$/, '').replace(/[\/\\]+$/, '').split(/[\/\\:]/).pop()!.replace(/\.git$/, '');
    return { success: true, clonedPath: `${parentDir.replace(/[\/\\]+$/, '')}/${dir}` };
}
