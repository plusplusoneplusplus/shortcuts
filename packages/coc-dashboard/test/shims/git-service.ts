import { vi } from 'vitest';

// Git goes over GitService (features/git/gitService), but component tests fake
// it the REST-era way: as `client.git.<op>` (listCommits, getWorkingTreeChanges,
// stageFile, push, cherryPick, ...) on the clone-aware client they hand in. When
// the client carries such a fake, the GitService call goes to the old method it
// replaced and the answer becomes the proto message; a client without one gets
// the real client.
// Tests of gitService itself call `vi.unmock` on it.
vi.mock('../../src/react/features/git/gitService', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/features/git/gitService')>();
    const { timestampFromDate } = await import('@bufbuild/protobuf/wkt');
    type Fn = (...args: unknown[]) => unknown;
    type Fake = Record<string, Fn | undefined>;
    const STAGE: Record<number, string> = { 1: 'staged', 2: 'unstaged', 3: 'untracked' };
    const RESET: Record<number, string> = { 1: 'hard', 2: 'soft', 3: 'mixed' };
    const opts = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== '' && v !== false));

    const toRun = (x: any) => ({
        success: x?.success ?? !x?.error,
        message: x?.error ?? x?.message ?? '',
        conflicts: !!x?.conflicts,
        errors: x?.errors ?? [],
        jobId: x?.jobId ?? '',
        taskId: x?.taskId ?? '',
        sha: x?.hash ?? x?.newCommitHash ?? '',
        fileCount: x?.fileCount ?? x?.discarded ?? 0,
        commitMode: x?.mode ?? '',
        targetBranch: x?.targetBranch ?? '',
        originalBranch: x?.originalBranch ?? '',
        appliedShas: x?.appliedHashes ?? [],
        chatId: x?.taskId ?? x?.archivedTaskId ?? '',
        generatedMessage: x?.generatedMessage ?? '',
        clonedPath: x?.clonedPath ?? '',
    });

    const ts = (iso: unknown) => (typeof iso === 'string' && iso && Number.isFinite(Date.parse(iso)) ? timestampFromDate(new Date(iso)) : undefined);
    /** A REST-era git op job as a proto Operation (null stays null). */
    const operation = (j: any) => (j ? {
        id: j.id ?? '', kind: j.op ?? '', status: j.status ?? '', output: j.output ?? '', error: j.error ?? '',
        startedAt: ts(j.startedAt), finishedAt: ts(j.finishedAt), metadata: j.metadata,
    } : undefined);
    async function getOperationOn(git: Fake, req: { repoId: string; id?: string; kind?: string }) {
        const job = req.id
            ? await (git.getOperation as Fn)(req.repoId, req.id)
            : await (git.getLatestOperation as Fn)(req.repoId, { op: req.kind });
        return { operation: operation(job) };
    }

    /**
     * GetStatus(skip_branch, skip_changes) from the REST-era fakes: the Git tab's
     * auto-pull poll reads `getAutoPullStatus`, everything else `getRepoState`
     * (told apart by the caller, since both send the same request).
     */
    async function getStatusOn(git: Fake, req: { repoId: string }, fromAutoPull: boolean) {
        const base = { branch: '', upstream: '', ahead: 0, behind: 0, dirty: false, operation: '', conflictPaths: [] as string[], changes: [], rootPath: '' };
        if (fromAutoPull) {
            const a = await (git.getAutoPullStatus as Fn)(req.repoId) as any;
            return { ...base, autoPull: a ? { enabled: !!a.enabled, intervalMinutes: a.intervalMinutes ?? 0, nextRunAt: ts(a.nextRunAt), lastRunAt: ts(a.lastRunAt), outcome: a.outcome ?? '', message: a.message ?? '' } : undefined };
        }
        const r = await (git.getRepoState as Fn)(req.repoId) as any;
        return { ...base, operation: r?.operation === 'none' ? '' : (r?.operation ?? ''), conflictPaths: r?.conflictFiles ?? [] };
    }

    const STATUS: Record<string, number> = { M: 1, A: 2, D: 3, R: 4, C: 5, '?': 6, U: 7 };
    /** A REST-era commit (file-history rows carry path/status/oldPath) as a proto Commit. */
    const commit = (c: any) => ({
        sha: c.hash ?? '', shortSha: c.shortHash ?? String(c.hash ?? '').slice(0, 7), subject: c.subject ?? '', body: c.body ?? '',
        author: c.author ?? '', authorEmail: c.authorEmail ?? '', committedAt: ts(c.date), parentShas: c.parentHashes ?? [], chatId: '',
        ...(c.path ? { file: { path: c.path, oldPath: c.oldPath ?? '', status: STATUS[c.status] ?? 0, stage: 0, additions: 0, deletions: 0, binary: false } } : {}),
    });

    const file = (f: any) => ({
        path: f.path ?? '', oldPath: f.oldPath ?? '', status: STATUS[f.status] ?? 0, stage: 0,
        additions: f.additions ?? 0, deletions: f.deletions ?? 0, binary: false,
    });

    /**
     * GetCommit from the REST-era fakes: `getCommit` (skip_files) or
     * `listCommitFiles`, and the commit chat binding as `commit.chatId`.
     */
    async function getCommitOn(git: Fake, req: { repoId: string; sha: string; skipFiles?: boolean }) {
        let chatId = '';
        if (typeof git.getCommitChatBinding === 'function') {
            try {
                chatId = ((await git.getCommitChatBinding(req.repoId, req.sha)) as { taskId?: string } | undefined)?.taskId ?? '';
            } catch (err: any) {
                if (!(err?.status === 404 || String(err?.message ?? '').includes('404'))) {throw err;}
            }
        }
        const base = req.skipFiles && typeof git.getCommit === 'function'
            ? commit(await git.getCommit(req.repoId, req.sha))
            : { sha: req.sha };
        const files = !req.skipFiles && typeof git.listCommitFiles === 'function'
            ? ((await git.listCommitFiles(req.repoId, req.sha)) as any)?.files ?? []
            : [];
        return { commit: { ...base, chatId }, files: files.map(file) };
    }

    const STAGE_OF: Record<string, number> = { staged: 1, unstaged: 2, untracked: 3 };
    /** GetStatus (with changes) from a REST-era `getWorkingTreeChanges` answer: paths relative to one root. */
    async function workingTreeOn(git: Fake, req: { repoId: string; refresh?: boolean }) {
        const r = await (git.getWorkingTreeChanges as Fn)(req.repoId, ...(req.refresh ? [{ refresh: true }] : [])) as any;
        const changes: any[] = r?.changes ?? [];
        const roots = [...new Set(changes.map(c => c.repositoryRoot ?? ''))];
        const root = roots.length === 1 && changes.every(c => String(c.filePath).startsWith(roots[0])) ? roots[0] : '';
        const rel = (p: string) => (root ? p.slice(root.length).replace(/^[\\/]/, '') : p);
        return {
            branch: '', upstream: '', ahead: 0, behind: 0, dirty: changes.length > 0, rootPath: root,
            operation: r?.repoState?.operation === 'none' ? '' : (r?.repoState?.operation ?? ''),
            conflictPaths: r?.repoState?.conflictFiles ?? [],
            untrackedTruncated: !!r?.untrackedTruncated, untrackedTotal: r?.untrackedTotal ?? 0,
            changes: changes.map(c => ({
                path: rel(c.filePath ?? ''), oldPath: c.oldPath ?? c.originalPath ? rel(c.oldPath ?? c.originalPath) : '',
                status: STATUS[c.status] ?? 0, stage: STAGE_OF[c.stage] ?? 0,
                additions: c.additions ?? 0, deletions: c.deletions ?? 0, binary: !!c.isBinary,
            })),
        };
    }

    const BASE_NAME: Record<number, string> = { 1: 'default-branch', 2: 'upstream' };
    /** Compare from REST-era `getBranchRange` and/or `listBranchRangeFiles` fakes. */
    async function compareOn(git: Fake, req: { repoId: string; base?: number; refresh?: boolean }) {
        const base = BASE_NAME[req.base ?? 1] ?? 'default-branch';
        const q = { ...('refresh' in req ? { refresh: req.refresh } : {}), base };
        const r: any = typeof git.getBranchRange === 'function' ? await git.getBranchRange(req.repoId, q) : {};
        let files: any[] | undefined = Array.isArray(r?.files) ? r.files : undefined;
        if (!files && typeof git.listBranchRangeFiles === 'function') {
            files = ((await git.listBranchRangeFiles(req.repoId, { base })) as any)?.files;
        }
        return {
            onBase: !!r?.onDefaultBranch, branch: r?.branchName ?? r?.defaultBranch ?? '',
            baseRef: r?.baseRef ?? '', headRef: r?.headRef ?? '', baseSha: r?.baseSha ?? '', headSha: r?.headSha ?? '',
            mergeBase: r?.mergeBase ?? '', commitCount: r?.commitCount ?? 0, additions: r?.additions ?? 0, deletions: r?.deletions ?? 0,
            fileCount: r?.fileCount ?? files?.length ?? 0, files: (files ?? []).map(file), commits: (r?.commits ?? []).map(commit),
            base: r?.baseMode === 'upstream' ? 2 : 1, baseFallback: !!r?.baseModeFallback,
        };
    }

    const sides = (x: any) => ({
        diff: '', truncated: false, totalLines: 0, files: [], language: x?.language ?? '',
        base: x?.base ? { content: x.base.content ?? '', ref: x.base.ref ?? '', exists: x.base.exists ?? false } : undefined,
        head: x?.head ? { content: x.head.content ?? '', ref: x.head.ref ?? '', exists: x.head.exists ?? false } : undefined,
        binary: !!x?.binary, tooLarge: !!x?.tooLarge, headMatchesWorkingCopy: !!x?.modifiedMatchesWorkingCopy,
    });
    const patch = (x: any) => ({ diff: x?.diff ?? '', truncated: !!x?.truncated, totalLines: x?.totalLines ?? 0, files: [] });

    /** The REST-era git read a Diff request replaced, or undefined when the test did not fake it. */
    function diffOn(git: Fake, req: any): (() => Promise<unknown>) | undefined {
        const has = (name: string) => typeof git[name] === 'function';
        const call = (name: string, ...args: unknown[]) => async () => (git[name] as Fn)(...args);
        const src = req.source ?? {};
        const full = req.full ? { full: true } : {};
        if (src.case === 'commitSha') {
            if (!req.path) {return has('getCommitDiff') ? async () => patch(await call('getCommitDiff', req.repoId, src.value)()) : undefined;}
            if (req.sides) {return has('getCommitFileDiffContent') ? async () => sides(await call('getCommitFileDiffContent', req.repoId, src.value, req.path)()) : undefined;}
            return has('getCommitFileDiff') ? async () => patch(await call('getCommitFileDiff', req.repoId, src.value, req.path, { ...full, ...(req.oldPath ? { oldPath: req.oldPath } : {}) })()) : undefined;
        }
        if (src.case === 'compare') {
            const base = BASE_NAME[src.value] ?? 'default-branch';
            if (req.sides) {return has('getBranchRangeFileDiffContent') ? async () => sides(await call('getBranchRangeFileDiffContent', req.repoId, req.path, { base })()) : undefined;}
            return has('getBranchRangeFileDiff') ? async () => patch(await call('getBranchRangeFileDiff', req.repoId, req.path, { ...full, base })()) : undefined;
        }
        if (src.case === 'stage') {
            const stage = STAGE[src.value] ?? '';
            if (req.sides) {return has('getWorkingTreeFileContent') ? async () => sides(await call('getWorkingTreeFileContent', req.repoId, req.path, stage)()) : undefined;}
            return has('getWorkingTreeFileDiff') ? async () => patch(await call('getWorkingTreeFileDiff', req.repoId, req.path, { stage, full: !!req.full, ...(req.oldPath ? { oldPath: req.oldPath } : {}) })()) : undefined;
        }
        return undefined;
    }

    /** A REST-era worktree record as a proto Worktree. */
    const worktree = (w: any) => ({
        id: w.id ?? '', path: w.path ?? '', branch: w.branch ?? '', baseRef: w.baseRef ?? '', baseSha: w.baseSha ?? '',
        createdAt: ts(w.createdAt), sourceDirty: !!w.sourceDirty, sourceDirtyWarning: w.sourceDirtyWarning ?? '',
        chatId: w.processId ?? '', ralphSessionId: w.ralphSessionId ?? '', status: w.status ?? '', cleanedAt: ts(w.cleanedAt),
    });

    function runOn(git: Fake, repoId: string, op: { case?: string; value?: any }): Promise<unknown> {
        const call = (name: string, ...args: unknown[]) => {
            const fn = git[name];
            if (typeof fn !== 'function') {return Promise.reject(new Error(`client.git.${name} is not faked in this test`));}
            return Promise.resolve(fn.apply(git, args));
        };
        const v = op.value;
        switch (op.case) {
            case 'stage': return v.paths.length === 1 && git.stageFile ? call('stageFile', repoId, v.paths[0]) : call('stageFiles', repoId, v.paths);
            case 'unstage': return v.paths.length === 1 && git.unstageFile ? call('unstageFile', repoId, v.paths[0]) : call('unstageFiles', repoId, v.paths);
            case 'discard': return call('discardFile', repoId, v.paths[0]);
            case 'deleteUntracked': return call('deleteUntrackedFile', repoId, v.paths[0]);
            case 'discardAll': return call('discardAllChanges', repoId);
            case 'revert': return call('revertWorkingTreeChange', repoId, {
                filePath: v.path, stage: STAGE[v.stage] ?? '',
                expected: v.expected.map((r: any) => ({ filePath: r.path, stage: STAGE[r.stage] ?? '', status: r.status, ...(r.oldPath ? { originalPath: r.oldPath } : {}) })),
            });
            case 'commit': return call('commitWorkingTree', repoId, v.message);
            case 'amend': return call('amend', repoId, v.title, v.body);
            case 'branchCreate': return call('createBranch', repoId, v.name, ...(v.checkout ? [{ checkout: true }] : []));
            case 'branchSwitch': return call('switchBranch', repoId, v);
            case 'branchRename': return call('renameBranch', repoId, v.oldName, v.newName);
            case 'branchDelete': return call('deleteBranch', repoId, v.name, ...(v.force ? [{ force: true }] : []));
            case 'fetch': return call('fetch', repoId, opts({ remote: v.remote, currentBranchOnly: v.currentBranchOnly }));
            case 'pull': return call('pull', repoId, opts({ rebase: v.rebase, currentBranchOnly: v.currentBranchOnly }));
            case 'push': return v?.upToSha ? call('pushTo', repoId, v.upToSha) : call('push', repoId, ...(v?.setUpstream ? [{ setUpstream: true }] : []));
            case 'merge': return call('merge', repoId, v);
            case 'stash': return call('stash', repoId, ...(v?.message ? [v.message] : []));
            case 'stashPop': return call('popStash', repoId);
            case 'reset': return call('reset', repoId, v.sha, RESET[v.mode] ?? 'hard');
            case 'cherryPick': return call('cherryPick', repoId, v.shas[0], opts({ hashes: v.shas, targetBranch: v.targetBranch }));
            case 'rebaseAutosquash': return call('rebaseAutosquash', repoId);
            case 'rebaseReorder': return call('rebaseReorder', repoId, v.shas);
            case 'reword': return call('reword', repoId, v.sha, v.title);
            case 'dropCommit': return call('dropCommit', repoId, v);
            case 'continueOperation': return call('continueOperation', repoId);
            case 'abortOperation': return call('abortOperation', repoId);
            case 'rebindChat': return call('rebindCommitChatBinding', repoId, v.oldSha, v.newSha);
            case 'bindChat': return call('createCommitChatBinding', repoId, v.sha, v.chatId);
            case 'unbindChat': return call('deleteCommitChatBinding', repoId, v);
            case 'freshChat': return call('startFreshCommitChat', repoId, v);
            case 'clone': return call('cloneRepository', opts({ url: v.url, parentDir: v.parentDir, dirName: v.dirName }));
            case 'generateMessage': return call('generateCommitMessage', repoId, ...(v?.model ? [{ model: v.model }] : []))
                .then((x: any) => ({ ...x, generatedMessage: x?.message, message: undefined }),
                    (err: any) => (err?.body ? { success: false, error: err.message, ...err.body } : Promise.reject(err)));
            default: return Promise.reject(new Error(`Run op ${String(op.case)} is not faked in this test`));
        }
    }

    return {
        ...actual,
        gitService: ((client: { git?: Fake; options?: unknown }) => {
            const git = client.git;
            if (!git) {return actual.gitService(client as never);}
            let real: Record<PropertyKey, unknown> | undefined;
            const realApi = () => {
                try { real ??= actual.gitService(client as never) as unknown as Record<PropertyKey, unknown>; } catch { real = {}; }
                return real;
            };
            return new Proxy({}, {
                get: (_target, prop) => {
                    if (prop === 'then') {return undefined;}
                    if (prop === 'getCommit' && ['getCommitChatBinding', 'getCommit', 'listCommitFiles'].some(n => typeof git[n] === 'function')) {
                        return (req: { repoId: string; sha: string; skipFiles?: boolean }) => getCommitOn(git, req);
                    }
                    if (prop === 'compare' && (typeof git.getBranchRange === 'function' || typeof git.listBranchRangeFiles === 'function')) {
                        return (req: { repoId: string; base?: number; refresh?: boolean }) => compareOn(git, req);
                    }
                    if (prop === 'diff') {
                        return (req: any) => {
                            const read = diffOn(git, req);
                            if (read) {return read();}
                            const value = realApi().diff as Fn | undefined;
                            return value ? value(req) : Promise.reject(new Error('gitService.diff is not faked in this test'));
                        };
                    }
                    if (prop === 'listWorktrees' && typeof git.listWorktrees === 'function') {
                        return async (req: { repoId: string }) => {
                            const r = await (git.listWorktrees as Fn)(req.repoId) as any;
                            return { worktrees: (r?.worktrees ?? []).map(worktree) };
                        };
                    }
                    if (prop === 'getOperation' && (typeof git.getOperation === 'function' || typeof git.getLatestOperation === 'function')) {
                        return (req: { repoId: string; id?: string; kind?: string }) => {
                            if ((req.id ? git.getOperation : git.getLatestOperation) === undefined) {
                                return Promise.reject(new Error('client.git operation read is not faked in this test'));
                            }
                            return getOperationOn(git, req);
                        };
                    }
                    if (prop === 'getStatus') {
                        return (req: { repoId: string; skipBranch?: boolean; skipChanges?: boolean }) => {
                            const fromAutoPull = /useGitAutoPullController/.test(new Error().stack ?? '');
                            const fake = fromAutoPull ? git.getAutoPullStatus : git.getRepoState;
                            if (req.skipBranch && req.skipChanges && typeof fake === 'function') {return getStatusOn(git, req, fromAutoPull);}
                            if (!req.skipChanges && typeof git.getWorkingTreeChanges === 'function') {return workingTreeOn(git, req);}
                            const value = realApi().getStatus as Fn | undefined;
                            return value ? value(req) : Promise.reject(new Error('gitService.getStatus is not faked in this test'));
                        };
                    }
                    if (prop === 'listBranches' && typeof git.listBranches === 'function') {
                        return async (req: { repoId: string; remote?: boolean; pageSize?: number; pageToken?: string; query?: string }) => {
                            const offset = Number(req.pageToken || 0);
                            const type = req.remote ? 'remote' : 'local';
                            const r = await (git.listBranches as Fn)(req.repoId, { type, limit: req.pageSize, offset, search: req.query || undefined }) as any;
                            const page = r?.[type] ?? { branches: [], hasMore: false, totalCount: 0 };
                            const branches = (page.branches ?? []).map((b: any) => ({
                                name: b.name, current: !!b.isCurrent, remote: !!b.isRemote, remoteName: b.remoteName ?? '',
                                lastCommitSubject: b.lastCommitSubject ?? '', lastCommitAt: ts(b.lastCommitDate),
                            }));
                            return { branches, totalCount: page.totalCount ?? branches.length, nextPageToken: page.hasMore ? String(offset + branches.length) : '' };
                        };
                    }
                    if (prop === 'listCommits' && (typeof git.listFileHistory === 'function' || typeof git.listCommits === 'function')) {
                        return async (req: { repoId: string; path?: string; pageSize?: number; pageToken?: string; query?: string; refresh?: boolean }) => {
                            const skip = Number(req.pageToken || 0);
                            if (req.path) {
                                const r = await (git.listFileHistory as Fn)(req.repoId, req.path, { limit: req.pageSize, skip }) as any;
                                const commits = (r?.commits ?? []).map(commit);
                                return { commits, unpushedCount: 0, upstream: '', nextPageToken: r?.hasMore ? String(skip + commits.length) : '' };
                            }
                            const r = await (git.listCommits as Fn)(req.repoId, { limit: req.pageSize, skip: skip || undefined, ...('refresh' in req ? { refresh: req.refresh } : {}), ...(req.query ? { search: req.query } : {}) }) as any;
                            const commits = (r?.commits ?? []).map(commit);
                            return { commits, unpushedCount: r?.unpushedCount ?? 0, upstream: r?.upstream ?? '', nextPageToken: commits.length >= (req.pageSize ?? 50) ? String(skip + commits.length) : '' };
                        };
                    }
                    if (prop === 'blame' && typeof git.getFileBlame === 'function') {
                        return async (req: { repoId: string; path: string }) => {
                            const r = await (git.getFileBlame as Fn)(req.repoId, req.path) as any;
                            if (Array.isArray(r?.commits)) {return r;} // already a BlameResponse
                            return {
                                lines: (r?.lines ?? []).map((l: any) => ({ sha: l.hash ?? '', text: l.text ?? '' })),
                                commits: Object.values(r?.commits ?? {}).map(commit),
                            };
                        };
                    }
                    if (prop === 'run') {
                        return async (req: { repoId: string; op: { case?: string; value?: unknown } }) => {
                            if (req.op.case === 'removeWorktree') {
                                if (typeof git.cleanupWorktree !== 'function') {throw new Error('client.git.cleanupWorktree is not faked in this test');}
                                const r = await (git.cleanupWorktree as Fn)(req.repoId, req.op.value) as any;
                                return { ...toRun(r), success: true, worktree: worktree(r?.worktree ?? {}), alreadyRemoved: !!r?.alreadyCleaned };
                            }
                            return toRun(await runOn(git, req.repoId, req.op));
                        };
                    }
                    const value = realApi()[prop];
                    return value ?? (() => Promise.reject(new Error(`gitService.${String(prop)} is not faked in this test`)));
                },
            });
        }) as unknown as typeof actual.gitService,
    };
});
