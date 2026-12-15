import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { ChangeStage, CompareBase, FileStatus, GitService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerGitService } from '../../src/server/rpc/git-service';
import { gitCache } from '../../src/server/git/git-cache';
import { createMockProcessStore } from './helpers/mock-process-store';
import { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { initializeDatabase } from '@plusplusoneplusplus/forge';
import { DocumentCollection } from '../../src/server/storage/document-collection';
import { sandboxRepoIds } from '../../src/server/sandboxes/sandbox-repo-ids';

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf-8', env: { ...process.env, GIT_AUTHOR_NAME: 'Dev', GIT_AUTHOR_EMAIL: 'dev@example.com', GIT_COMMITTER_NAME: 'Dev', GIT_COMMITTER_EMAIL: 'dev@example.com' } }).trim();
}

describe('Connect RPC: GitService', () => {
    let tmp: string;
    let repo: string;
    let rpcServer: http.Server;
    let baseUrl: string;
    let store: ReturnType<typeof createMockProcessStore>;

    beforeEach(async () => {
        tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-git-')));
        const remote = path.join(tmp, 'remote.git');
        repo = path.join(tmp, 'repo');
        git(tmp, 'init', '--bare', '-b', 'main', remote);
        git(tmp, 'clone', remote, repo);
        git(repo, 'checkout', '-B', 'main');
        fs.writeFileSync(path.join(repo, 'a.ts'), 'one\ntwo\n');
        git(repo, 'add', '.');
        git(repo, 'commit', '-m', 'first');
        fs.writeFileSync(path.join(repo, 'a.ts'), 'one\ntwo\nthree\n');
        git(repo, 'commit', '-am', 'second', '-m', 'the body');
        git(repo, 'push', '-u', 'origin', 'main');
        git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main');
        git(repo, 'remote', 'set-head', 'origin', 'main');
        store = createMockProcessStore();
        (store.getWorkspaces as any).mockResolvedValue([{ id: 'ws1', name: 'Repo', rootPath: repo }]);
        const db = new NativeDatabase(':memory:');
        initializeDatabase(db);
        (store as any).getDatabase = () => db;
        const handleRpc = createRpcHandler(router => registerGitService(router, { store, dataDir: tmp }));
        rpcServer = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => rpcServer.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(rpcServer.address() as AddressInfo).port}`;
        gitCache.clear();
    });

    afterEach(async () => {
        rpcServer.closeAllConnections();
        await new Promise<void>(resolve => rpcServer.close(() => resolve()));
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    const client = () => createCocClient(GitService, createCocTransport({ baseUrl }));

    it('reads a sandbox checkout by its sandbox-<id>/<repo> id', async () => {
        const db = (store as any).getDatabase();
        new DocumentCollection(db, 'sandboxes').put('_server', 'sb1', {
            id: 'sb1', title: 'Sandbox', status: 'ready', workspaceId: 'sandbox-sb1', rootPath: tmp, branch: 'main',
            repos: [{ url: 'https://example.com/repo.git', name: 'repo', path: repo, readOnly: false }],
            createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
        });
        fs.writeFileSync(path.join(repo, 'n.txt'), 'new\n');
        const status = await client().getStatus({ repoId: 'sandbox-sb1/repo', refresh: true });
        expect(status).toMatchObject({ branch: 'main', rootPath: repo, dirty: true });
        expect(status.changes.map(c => c.path)).toEqual(['n.txt']);
        await expect(client().getStatus({ repoId: 'sandbox-sb1/other' })).rejects.toMatchObject({ code: Code.NotFound });
        await expect(client().getStatus({ repoId: 'sandbox-nope/repo' })).rejects.toMatchObject({ code: Code.NotFound });
        expect(sandboxRepoIds(store, 'sandbox-sb1')).toEqual(['sandbox-sb1/repo']);
        expect(sandboxRepoIds(store, 'ws1')).toEqual([]);
    });

    it('reports status: branch, changes relative to root_path, and the parts asked for', async () => {
        fs.writeFileSync(path.join(repo, 'a.ts'), 'one\ntwo\nthree\nfour\n');
        git(repo, 'add', 'a.ts');
        fs.writeFileSync(path.join(repo, 'a.ts'), 'one\ntwo\nthree\nfour\nfive\n');
        fs.writeFileSync(path.join(repo, 'n.txt'), 'new\n');
        const status = await client().getStatus({ repoId: 'ws1', refresh: true });
        expect(status).toMatchObject({ branch: 'main', upstream: 'origin/main', ahead: 0, behind: 0, dirty: true, rootPath: repo, operation: '' });
        expect(status.changes.map(c => [c.path, c.stage]).sort()).toEqual([
            ['a.ts', ChangeStage.STAGED], ['a.ts', ChangeStage.UNSTAGED], ['n.txt', ChangeStage.UNTRACKED],
        ]);
        const changesOnly = await client().getStatus({ repoId: 'ws1', skipBranch: true });
        expect(changesOnly.branch).toBe('');
        expect(changesOnly.changes).toHaveLength(3);
        const stateOnly = await client().getStatus({ repoId: 'ws1', skipBranch: true, skipChanges: true });
        expect(stateOnly.changes).toEqual([]);
        expect(stateOnly.conflictPaths).toEqual([]);
    });

    it('reads patches and both texts of working-tree and commit changes', async () => {
        fs.writeFileSync(path.join(repo, 'a.ts'), 'one\ntwo\nthree\nfour\n');
        fs.writeFileSync(path.join(repo, 'n.txt'), 'x\ny\n');
        const c = client();
        expect((await c.diff({ repoId: 'ws1', path: 'a.ts', source: { case: 'stage', value: ChangeStage.UNSTAGED } })).diff).toContain('+four');
        expect((await c.diff({ repoId: 'ws1', path: 'n.txt', source: { case: 'stage', value: ChangeStage.UNTRACKED } })).diff)
            .toBe('--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1,2 @@\n+x\n+y\n');
        const sides = await c.diff({ repoId: 'ws1', path: 'a.ts', sides: true, source: { case: 'stage', value: ChangeStage.UNSTAGED } });
        expect(sides.base?.content).toBe('one\ntwo\nthree\n');
        expect(sides.head?.content).toBe('one\ntwo\nthree\nfour\n');
        const head = git(repo, 'rev-parse', 'HEAD');
        expect((await c.diff({ repoId: 'ws1', path: 'a.ts', source: { case: 'commitSha', value: head } })).diff).toContain('+three');
        expect((await c.diff({ repoId: 'ws1', source: { case: 'commitSha', value: head } })).diff).toContain('diff --git a/a.ts b/a.ts');
        const commitSides = await c.diff({ repoId: 'ws1', path: 'a.ts', sides: true, source: { case: 'commitSha', value: head } });
        expect([commitSides.base?.content, commitSides.head?.content]).toEqual(['one\ntwo\n', 'one\ntwo\nthree\n']);
        await expect(c.diff({ repoId: 'ws1', path: 'a.ts' })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('pages history, follows one file, reads a commit, and blames a file', async () => {
        const c = client();
        const page = await c.listCommits({ repoId: 'ws1', pageSize: 1 });
        expect(page.commits.map(x => [x.subject, x.body, x.authorEmail])).toEqual([['second', 'the body', 'dev@example.com']]);
        expect(page).toMatchObject({ nextPageToken: '1', upstream: 'origin/main', unpushedCount: 0 });
        expect((await c.listCommits({ repoId: 'ws1', pageToken: '1' })).commits.map(x => x.subject)).toEqual(['first']);
        const history = await c.listCommits({ repoId: 'ws1', path: 'a.ts' });
        expect(history.commits.map(x => [x.subject, x.file?.path])).toEqual([['second', 'a.ts'], ['first', 'a.ts']]);
        const head = git(repo, 'rev-parse', 'HEAD');
        const detail = await c.getCommit({ repoId: 'ws1', sha: head });
        expect(detail.commit?.subject).toBe('second');
        expect(detail.files.map(f => [f.path, f.status, f.additions])).toEqual([['a.ts', FileStatus.MODIFIED, 1]]);
        expect((await c.getCommit({ repoId: 'ws1', sha: head, skipFiles: true })).files).toEqual([]);
        await expect(c.getCommit({ repoId: 'ws1', sha: '../x' })).rejects.toMatchObject({ code: Code.NotFound });
        const blame = await c.blame({ repoId: 'ws1', path: 'a.ts' });
        expect(blame.lines.map(l => l.text)).toEqual(['one', 'two', 'three']);
        expect(blame.commits.map(x => x.subject).sort()).toEqual(['first', 'second']);
    });

    it('compares the branch with its base and diffs one file of it', async () => {
        const c = client();
        expect(await c.compare({ repoId: 'ws1' })).toMatchObject({ onBase: true, branch: 'main' });
        git(repo, 'checkout', '-b', 'feature');
        fs.writeFileSync(path.join(repo, 'b.ts'), 'b\n');
        git(repo, 'add', '.');
        git(repo, 'commit', '-m', 'feature work');
        const range = await c.compare({ repoId: 'ws1', refresh: true });
        expect(range).toMatchObject({ onBase: false, branch: 'feature', commitCount: 1, fileCount: 1, base: CompareBase.DEFAULT_BRANCH });
        expect(range.files.map(f => f.path)).toEqual(['b.ts']);
        expect(range.commits.map(x => x.subject)).toEqual(['feature work']);
        expect((await c.diff({ repoId: 'ws1', path: 'b.ts', source: { case: 'compare', value: CompareBase.DEFAULT_BRANCH } })).diff).toContain('+b');
    });

    it('pages branches and reads git op jobs', async () => {
        for (const name of ['x1', 'x2', 'x3']) {git(repo, 'branch', name);}
        const c = client();
        const first = await c.listBranches({ repoId: 'ws1', pageSize: 2, query: 'x' });
        expect(first).toMatchObject({ totalCount: 3, nextPageToken: '2' });
        expect((await c.listBranches({ repoId: 'ws1', pageSize: 2, pageToken: first.nextPageToken, query: 'x' })).branches.map(b => b.name)).toEqual(['x3']);
        expect((await c.listBranches({ repoId: 'ws1', remote: true })).branches.map(b => [b.name, b.remote])).toContainEqual(['origin/main', true]);
        expect((await c.getOperation({ repoId: 'ws1' })).operation).toBeUndefined();
        await expect(c.getOperation({ repoId: 'ws1', id: 'nope' })).rejects.toMatchObject({ code: Code.NotFound });
    });

    it('runs writes only on a known repo and only with an op', async () => {
        await expect(client().run({ repoId: 'missing', op: { case: 'stashPop', value: {} } })).rejects.toMatchObject({ code: Code.NotFound });
        await expect(client().run({ repoId: '', op: { case: 'stashPop', value: {} } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client().run({ repoId: 'ws1' })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client().run({ repoId: 'ws1', op: { case: 'commit', value: { message: ' ' } } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client().run({ repoId: 'ws1', op: { case: 'discard', value: { paths: [] } } })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('binds a chat to a commit, shows it on GetCommit, moves it and clears it', async () => {
        const c = client();
        const head = git(repo, 'rev-parse', 'HEAD');
        const first = git(repo, 'rev-parse', 'HEAD~1');
        expect((await c.getCommit({ repoId: 'ws1', sha: head, skipFiles: true })).commit?.chatId).toBe('');
        expect(await c.run({ repoId: 'ws1', op: { case: 'bindChat', value: { sha: head, chatId: 'task-1' } } })).toMatchObject({ success: true, chatId: 'task-1' });
        expect((await c.getCommit({ repoId: 'ws1', sha: head, skipFiles: true })).commit?.chatId).toBe('task-1');
        expect((await c.run({ repoId: 'ws1', op: { case: 'rebindChat', value: { oldSha: head, newSha: first } } })).chatId).toBe('task-1');
        expect((await c.getCommit({ repoId: 'ws1', sha: first, skipFiles: true })).commit?.chatId).toBe('task-1');
        await expect(c.run({ repoId: 'ws1', op: { case: 'rebindChat', value: { oldSha: head, newSha: first } } })).rejects.toMatchObject({ code: Code.NotFound });
        await expect(c.run({ repoId: 'ws1', op: { case: 'bindChat', value: { sha: 'zz', chatId: 'x' } } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await c.run({ repoId: 'ws1', op: { case: 'unbindChat', value: first } });
        expect((await c.getCommit({ repoId: 'ws1', sha: first, skipFiles: true })).commit?.chatId).toBe('');
        await expect(c.run({ repoId: 'ws1', op: { case: 'freshChat', value: first } })).rejects.toMatchObject({ code: Code.NotFound });
    });

    it('exports commits as a patch and applies it to another clone of the same repo', async () => {
        const c = client();
        const head = git(repo, 'rev-parse', 'HEAD');
        const exported = await c.diff({ repoId: 'ws1', source: { case: 'formatPatch', value: { shas: [head] } } });
        expect(exported.diff).toContain('Subject: [PATCH] second');
        expect(exported.patchSource).toMatchObject({ repoId: 'ws1', repoName: 'Repo', commits: [{ sha: head, subject: 'second' }] });
        // A second clone, one commit behind, takes the patch.
        const other = path.join(tmp, 'other');
        git(tmp, 'clone', path.join(tmp, 'remote.git'), other);
        git(other, 'reset', '--hard', 'HEAD~1');
        (store.getWorkspaces as any).mockResolvedValue([{ id: 'ws1', name: 'Repo', rootPath: repo }, { id: 'ws2', name: 'Other', rootPath: other }]);
        const applied = await c.run({ repoId: 'ws2', op: { case: 'applyPatch', value: { patch: exported.diff, source: exported.patchSource } } });
        expect(applied).toMatchObject({ success: true, targetBranch: 'main', appliedCount: 1, stashed: false });
        expect(git(other, 'log', '-1', '--format=%s')).toBe('second');
        expect((await c.getOperation({ repoId: 'ws2', id: applied.jobId })).operation?.kind).toBe('cherry-pick-transfer');
        // No source identity: refused before anything changes.
        const refused = await c.run({ repoId: 'ws2', op: { case: 'applyPatch', value: { patch: exported.diff } } });
        expect(refused).toMatchObject({ success: false, code: 'repo-mismatch' });
    });

    it('refuses a commit message with nothing to commit, lists no worktrees while off, and needs a queue to reorder', async () => {
        const c = client();
        expect(await c.run({ repoId: 'ws1', op: { case: 'generateMessage', value: {} } })).toMatchObject({ success: false, message: 'Nothing to commit', fileCount: 0 });
        expect((await c.listWorktrees({ repoId: 'ws1' })).worktrees).toEqual([]);
        await expect(c.run({ repoId: 'ws1', op: { case: 'removeWorktree', value: 'wt-1' } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(c.run({ repoId: 'ws1', op: { case: 'rebaseReorder', value: { shas: [] } } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(c.run({ repoId: 'ws1', op: { case: 'rebaseReorder', value: { shas: [git(repo, 'rev-parse', 'HEAD')] } } })).rejects.toMatchObject({ code: Code.Aborted });
    });
});
