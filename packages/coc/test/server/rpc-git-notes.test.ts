/**
 * GitService on a repo's notes folder (`notes: true`): the real notes git
 * repo under a temp data dir, served over Connect.
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { ChangeStage, FileStatus, GitService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { getRepoDataPath } from '@plusplusoneplusplus/forge';
import { execGitAsync } from '@plusplusoneplusplus/coc-native';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerGitService } from '../../src/server/rpc/git-service';
import { readRepoPreferences, writeRepoPreferences } from '../../src/server/preferences-handler';
import { createMockProcessStore } from './helpers/mock-process-store';
import { safeRm } from '../helpers/safe-rm';

const WS = 'ws1';

async function code(p: Promise<unknown>): Promise<Code | undefined> {
    try { await p; return undefined; } catch (err) { return ConnectError.from(err).code; }
}

describe('Connect RPC: GitService on notes', { timeout: 60_000 }, () => {
    let dataDir: string;
    let originDir = '';
    let rpcServer: http.Server;
    let baseUrl: string;

    beforeEach(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-git-notes-'));
        const store = createMockProcessStore();
        (store.getWorkspaces as any).mockResolvedValue([{ id: WS, name: 'Repo', rootPath: dataDir }]);
        const handleRpc = createRpcHandler(router => registerGitService(router, { store, dataDir }));
        rpcServer = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => rpcServer.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(rpcServer.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        rpcServer.closeAllConnections();
        await new Promise<void>(resolve => rpcServer.close(() => resolve()));
        await safeRm(dataDir);
        if (originDir) { await safeRm(originDir); originDir = ''; }
    });

    const client = () => createCocClient(GitService, createCocTransport({ baseUrl }));
    const notesRoot = () => getRepoDataPath(dataDir, WS, 'notes');
    const writeNote = (rel: string, content: string) => {
        const file = path.join(notesRoot(), rel);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content, 'utf-8');
    };
    const init = () => client().run({ repoId: WS, notes: true, op: { case: 'init', value: {} } });
    const commit = (message = '', paths: string[] = []) => client().run({ repoId: WS, notes: true, op: { case: 'commit', value: { message, paths } } });

    it('reports an uninitialized notes folder, then init (idempotent) and untracked files', async () => {
        const c = client();
        expect(await c.getStatus({ repoId: WS, notes: true })).toMatchObject({ uninitialized: true, changes: [] });
        expect((await init()).success).toBe(true);
        expect((await init()).success).toBe(true);
        writeNote('new.md', '# new');
        const status = await c.getStatus({ repoId: WS, notes: true });
        expect(status.uninitialized).toBe(false);
        expect(status.changes.map(ch => [ch.path, ch.stage, ch.status])).toContainEqual(['new.md', ChangeStage.UNTRACKED, FileStatus.UNTRACKED]);
    });

    it('commits everything with an automatic or custom message, and reports nothing to commit', async () => {
        await init();
        writeNote('a.md', 'a');
        const auto = await commit();
        expect(auto).toMatchObject({ success: true, committed: true });
        expect(auto.sha).toMatch(/^[a-f0-9]{40}$/);
        writeNote('b.md', 'b');
        expect(await commit('My notes')).toMatchObject({ committed: true, message: 'My notes' });
        expect((await commit()).committed).toBe(false);
        expect(await code(commit('x'.repeat(501)))).toBe(Code.InvalidArgument);
    });

    it('refuses to commit before init', async () => {
        expect(await code(commit('msg'))).toBe(Code.FailedPrecondition);
    });

    it('pages the log', async () => {
        await init();
        for (const n of [1, 2, 3]) { writeNote(`${n}.md`, String(n)); await commit(`c${n}`); }
        const first = await client().listCommits({ repoId: WS, notes: true, pageSize: 2 });
        expect(first.commits.map(c => c.subject)).toEqual(['c3', 'c2']);
        expect(first.commits[0].filesChanged).toBe(1);
        expect(first.nextPageToken).toBe('2');
        const rest = await client().listCommits({ repoId: WS, notes: true, pageSize: 2, pageToken: first.nextPageToken });
        expect(rest.commits.map(c => c.subject)).toContain('c1');
    });

    it('lists no commits on a folder that was never initialized', async () => {
        expect((await client().listCommits({ repoId: WS, notes: true })).commits).toEqual([]);
    });

    it('diffs the working tree and a commit, and validates the sha', async () => {
        await init();
        writeNote('d.md', 'one\n');
        await commit('first');
        writeNote('d.md', 'two\n');
        const working = await client().diff({ repoId: WS, notes: true });
        expect(working.files.map(f => f.path)).toEqual(['d.md']);
        expect(working.files[0].diff).toContain('+two');
        expect((await client().diff({ repoId: WS, notes: true, path: 'd.md' })).diff).toContain('-one');

        const sha = (await client().listCommits({ repoId: WS, notes: true })).commits[0].sha;
        const atCommit = await client().diff({ repoId: WS, notes: true, source: { case: 'commitSha', value: sha } });
        expect(atCommit.files[0].diff).toContain('+one');
        expect(await code(client().diff({ repoId: WS, notes: true, source: { case: 'commitSha', value: 'zzzz' } }))).toBe(Code.InvalidArgument);
        expect(await code(client().diff({ repoId: WS, notes: true, source: { case: 'commitSha', value: 'abcdef1234' } }))).toBe(Code.NotFound);
    });

    it('keeps named checkpoints in a file history, reads old revisions and restores them', async () => {
        await init();
        writeNote('n.md', 'v1');
        await commit('plain');
        writeNote('other.md', 'x');
        writeNote('n.md', 'v2');
        const checkpoint = await commit('[v] Draft', ['n.md']);
        expect(checkpoint).toMatchObject({ committed: true, message: '[v] Draft' });
        // other.md was not part of the checkpoint.
        const status = await client().getStatus({ repoId: WS, notes: true });
        expect(status.changes.map(ch => ch.path)).toContain('other.md');
        expect(await code(commit('[v] Again', ['n.md']))).toBe(Code.InvalidArgument);

        const history = await client().listCommits({ repoId: WS, notes: true, path: 'n.md' });
        expect(history.commits.map(c => [c.subject, c.checkpoint])).toEqual([['[v] Draft', true], ['plain', false]]);
        const oldSha = history.commits[1].sha;
        expect((await client().diff({ repoId: WS, notes: true, sides: true, path: 'n.md', source: { case: 'commitSha', value: oldSha } })).head?.content).toBe('v1');

        const restored = await client().run({ repoId: WS, notes: true, op: { case: 'restoreFile', value: { path: 'n.md', sha: oldSha } } });
        expect(restored.mtimeMs).toBeGreaterThan(0);
        expect(fs.readFileSync(path.join(notesRoot(), 'n.md'), 'utf-8')).toBe('v1');
    });

    it('rejects paths outside the notes folder', async () => {
        await init();
        expect(await code(client().listCommits({ repoId: WS, notes: true, path: '../escape.md' }))).toBe(Code.PermissionDenied);
        expect(await code(client().diff({ repoId: WS, notes: true, sides: true, path: '../../x', source: { case: 'commitSha', value: 'abcd' } }))).toBe(Code.PermissionDenied);
        expect(await code(commit('[v] x', ['../x.md']))).toBe(Code.PermissionDenied);
        expect(await code(client().run({ repoId: WS, notes: true, op: { case: 'restoreFile', value: { path: '../x.md', sha: 'abcd' } } }))).toBe(Code.PermissionDenied);
    });

    it('restore needs an initialized repo', async () => {
        expect(await code(client().run({ repoId: WS, notes: true, op: { case: 'restoreFile', value: { path: 'n.md', sha: 'abcd' } } }))).toBe(Code.FailedPrecondition);
    });

    it('deinit removes git but keeps the notes', async () => {
        await init();
        writeNote('keep.md', 'keep');
        expect((await client().run({ repoId: WS, notes: true, op: { case: 'deinit', value: {} } })).success).toBe(true);
        expect(fs.existsSync(path.join(notesRoot(), '.git'))).toBe(false);
        expect(fs.existsSync(path.join(notesRoot(), 'keep.md'))).toBe(true);
        expect((await client().getStatus({ repoId: WS, notes: true })).uninitialized).toBe(true);
    });

    it('syncs to the configured origin and keeps tracking on', async () => {
        await init();
        expect(await code(client().run({ repoId: WS, notes: true, op: { case: 'sync', value: {} } }))).toBe(Code.InvalidArgument);
        originDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-git-notes-origin-'));
        await execGitAsync(['init', '--bare', '-b', 'main'], originDir);
        writeRepoPreferences(dataDir, WS, { notesGit: { enabled: true, remoteUrl: originDir, branch: 'main' } });
        writeNote('local.md', '# local');
        const synced = await client().run({ repoId: WS, notes: true, op: { case: 'sync', value: {} } });
        expect(synced).toMatchObject({ success: true, branch: 'main', pushed: true });
        expect((await execGitAsync(['ls-tree', '--name-only', 'main'], originDir)).split('\n')).toContain('local.md');
        expect(readRepoPreferences(dataDir, WS).notesGit?.enabled).toBe(true);
    });

    it('keeps the notes when the remote URL or branch is one git would read as an option', async () => {
        await init();
        writeNote('kept.md', 'keep me');
        for (const notesGit of [{ enabled: true, remoteUrl: '--version' }, { enabled: true, remoteUrl: '/tmp/x', branch: '--all' }]) {
            writeRepoPreferences(dataDir, WS, { notesGit });
            for (const op of ['resetFromOrigin', 'sync'] as const) {
                await expect(client().run({ repoId: WS, notes: true, op: { case: op, value: {} } })).rejects.toThrow('must not start with "-"');
            }
        }
        expect(fs.readFileSync(path.join(notesRoot(), 'kept.md'), 'utf-8')).toBe('keep me');
    });

    it('resets from origin, turning tracking on', async () => {
        originDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-git-notes-origin-'));
        await execGitAsync(['init', '-b', 'main'], originDir);
        await execGitAsync(['config', 'user.email', 'origin@test.local'], originDir);
        await execGitAsync(['config', 'user.name', 'Origin Test'], originDir);
        fs.writeFileSync(path.join(originDir, 'from-origin.md'), '# From origin', 'utf-8');
        await execGitAsync(['add', '-A'], originDir);
        await execGitAsync(['commit', '-m', 'origin state'], originDir);
        await init();
        writeNote('local-only.md', 'wipe me');
        writeRepoPreferences(dataDir, WS, { notesGit: { enabled: false, remoteUrl: originDir } });

        const reset = await client().run({ repoId: WS, notes: true, op: { case: 'resetFromOrigin', value: {} } });
        expect(reset).toMatchObject({ success: true, branch: 'main' });
        expect(fs.existsSync(path.join(notesRoot(), 'from-origin.md'))).toBe(true);
        expect(fs.existsSync(path.join(notesRoot(), 'local-only.md'))).toBe(false);
        expect(readRepoPreferences(dataDir, WS).notesGit).toMatchObject({ enabled: true, remoteUrl: originDir });

        writeRepoPreferences(dataDir, WS, { notesGit: { enabled: true, remoteUrl: originDir, branch: 'nope' } });
        expect(await code(client().run({ repoId: WS, notes: true, op: { case: 'resetFromOrigin', value: {} } }))).toBe(Code.Internal);
    });

    it('answers NotFound for an unknown repo and keeps notes-only ops off repos', async () => {
        expect(await code(client().getStatus({ repoId: 'nope', notes: true }))).toBe(Code.NotFound);
        expect(await code(client().run({ repoId: WS, op: { case: 'init', value: {} } }))).toBe(Code.InvalidArgument);
        expect(await code(client().run({ repoId: WS, notes: true, op: { case: 'push', value: {} } }))).toBe(Code.InvalidArgument);
        expect(await code(client().diff({ repoId: WS, notes: true, sides: true, path: 'a.md', source: { case: 'stage', value: ChangeStage.STAGED } }))).toBe(Code.InvalidArgument);
    });
});
