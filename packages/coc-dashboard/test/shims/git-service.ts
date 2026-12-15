import { vi } from 'vitest';

// Git goes over GitService (features/git/gitService), but component tests fake
// it the REST-era way: as `client.git.<op>` (stageFile, push, cherryPick, ...)
// on the clone-aware client they hand in. When the client carries such a fake,
// `gitService(client).run(...)` calls the old method the op replaced and turns
// its answer into a RunResponse; a client without one gets the real client.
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

    /** GetCommit from the REST-era fakes: the commit chat binding becomes `commit.chatId`. */
    async function getCommitOn(git: Fake, req: { repoId: string; sha: string }) {
        let chatId = '';
        if (typeof git.getCommitChatBinding === 'function') {
            try {
                chatId = ((await git.getCommitChatBinding(req.repoId, req.sha)) as { taskId?: string } | undefined)?.taskId ?? '';
            } catch (err: any) {
                if (!(err?.status === 404 || String(err?.message ?? '').includes('404'))) {throw err;}
            }
        }
        return { commit: { sha: req.sha, chatId }, files: [] };
    }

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
                    if (prop === 'getCommit' && typeof git.getCommitChatBinding === 'function') {
                        return (req: { repoId: string; sha: string }) => getCommitOn(git, req);
                    }
                    if (prop === 'getOperation' && (typeof git.getOperation === 'function' || typeof git.getLatestOperation === 'function')) {
                        return (req: { repoId: string; id?: string; kind?: string }) => {
                            if ((req.id ? git.getOperation : git.getLatestOperation) === undefined) {
                                return Promise.reject(new Error('client.git operation read is not faked in this test'));
                            }
                            return getOperationOn(git, req);
                        };
                    }
                    if (prop === 'run') {
                        return async (req: { repoId: string; op: { case?: string; value?: unknown } }) => toRun(await runOn(git, req.repoId, req.op));
                    }
                    const value = realApi()[prop];
                    return value ?? (() => Promise.reject(new Error(`gitService.${String(prop)} is not faked in this test`)));
                },
            });
        }) as unknown as typeof actual.gitService,
    };
});
