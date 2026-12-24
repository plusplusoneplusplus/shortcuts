/**
 * The notes' automatic commits, their sync with an origin and My Work's copy on
 * a Git remote must work the same whoever runs them: Node, coc-server with Node
 * passing on its clients' calls (COC_STORE_OWNER_NOTES_SYNC=server), and
 * coc-server that answers GitService as well. The remotes are bare repos in a
 * temp folder. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Code } from '@connectrpc/connect';
import { fromJson, type JsonValue } from '@bufbuild/protobuf';
import { ValueSchema } from '@bufbuild/protobuf/wkt';
import { createCocClient, createCocTransport, GitService, SettingScopeKind, SettingService } from '@plusplusoneplusplus/coc-api';
import { describe, expect, it, vi } from 'vitest';
import { expectCode } from './helpers';
import { rpcAddRepo, rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();
const IN_FRONT = { COC_STORE_OWNER_NOTES_SYNC: 'server', COC_STORE_OWNER_SETTINGS: 'server', COC_STORE_OWNER_AGENT_CATALOG: 'server' };

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' }).trim();
}

describe.skipIf(why !== undefined)(`Rust front notes sync${why ? ` [skipped: ${why}]` : ''}`, () => {
    it.concurrent.each([
        ['Node', {}],
        ['coc-server behind Node', IN_FRONT],
        ['coc-server', { ...IN_FRONT, COC_SERVICE_OWNER_GIT_SERVICE: 'server', COC_SERVICE_OWNER_SETTING_SERVICE: 'server' }],
    ] as [string, Record<string, string>][])('commits and syncs notes, run by %s', async (_, env) => {
        const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-front-notes-')));
        const folder = (name: string) => path.join(dir, name);
        let front: RustFront | undefined;
        const until = (check: () => Promise<void> | void) => vi.waitFor(check, { timeout: 30_000, interval: 100 });
        try {
            fs.mkdirSync(folder('repo'));
            for (const name of ['origin', 'mirror']) {git(dir, 'init', '-q', '--bare', '-b', 'main', name);}
            front = await startRustFront('127.0.0.1', env, false, folder('data'));
            const connect = () => createCocTransport({ baseUrl: front!.url });
            let notesGit = createCocClient(GitService, connect());
            let settings = createCocClient(SettingService, connect());
            const { id: repoId } = await rpcAddRepo(front.url)(folder('repo'), 'notes');
            const set = (id: string, values: Record<string, JsonValue>) => settings.updateSettings({
                scope: { kind: SettingScopeKind.WORKSPACE, id },
                values: Object.fromEntries(Object.entries(values).map(([name, value]) => [name, fromJson(ValueSchema, value)])),
            });
            const run = (op: Parameters<typeof notesGit.run>[0]['op']) => notesGit.run({ repoId, notes: true, op });
            const status = () => notesGit.getStatus({ repoId, notes: true });
            const subjects = async () => (await notesGit.listCommits({ repoId, notes: true })).commits.map(commit => commit.subject);
            const notes = path.join(front.dataDir, 'repos', repoId, 'notes');
            const write = (name: string, text: string) => {
                fs.mkdirSync(notes, { recursive: true });
                fs.writeFileSync(path.join(notes, name), text);
            };

            // Before and after the history starts.
            write('one.md', 'one\n');
            expect(await status()).toMatchObject({ uninitialized: true, autoCommit: { enabled: false, gitInitialized: false, error: '' } });
            expect(await run({ case: 'init', value: {} })).toMatchObject({ success: true });
            expect(await status()).toMatchObject({ uninitialized: false, autoCommit: { enabled: false, gitInitialized: true } });
            await expectCode(run({ case: 'sync', value: {} }), Code.InvalidArgument);
            await expectCode(run({ case: 'resetFromOrigin', value: {} }), Code.InvalidArgument);

            // The setting starts the commits, without a restart.
            write('two.md', 'two\n');
            const autoCommit = { enabled: true, intervalMs: 300 };
            await set(repoId, { notesGit: { enabled: true, autoCommit, remoteUrl: folder('origin'), branch: 'main' } });
            await until(async () => expect((await subjects())[0]).toMatch(/^auto: /));
            await until(async () => expect((await status()).autoCommit).toMatchObject({ enabled: true, intervalMs: 300n, lastCommittedAt: expect.anything(), error: '' }));
            const [newest] = (await notesGit.listCommits({ repoId, notes: true, path: 'two.md' })).commits;
            expect((await notesGit.diff({ repoId, notes: true, source: { case: 'commitSha', value: newest.sha } })).files.map(file => file.path)).toContain('two.md');
            expect((await notesGit.diff({ repoId, notes: true, sides: true, path: 'two.md', source: { case: 'commitSha', value: newest.sha } })).head?.content.trim()).toBe('two');

            // Sync pushes, and brings what another computer pushed.
            expect(await run({ case: 'sync', value: {} })).toMatchObject({ success: true, branch: 'main', pushed: true });
            git(dir, 'clone', '-q', 'origin', 'elsewhere');
            expect(fs.readFileSync(path.join(folder('elsewhere'), 'two.md'), 'utf8')).toBe('two\n');
            fs.writeFileSync(path.join(folder('elsewhere'), 'three.md'), 'three\n');
            git(folder('elsewhere'), 'add', '-A');
            git(folder('elsewhere'), 'commit', '-q', '-m', 'three');
            git(folder('elsewhere'), 'push', '-q');
            expect(await run({ case: 'sync', value: {} })).toMatchObject({ success: true, branch: 'main', pulled: true });
            expect(fs.readFileSync(path.join(notes, 'three.md'), 'utf8')).toBe('three\n');

            // A sync goes on with the commits after it, and a reset takes the origin's notes.
            write('four.md', 'four\n');
            await until(async () => expect((await notesGit.listCommits({ repoId, notes: true, path: 'four.md' })).commits).toHaveLength(1));
            expect(await run({ case: 'resetFromOrigin', value: {} })).toMatchObject({ success: true, branch: 'main' });
            expect(fs.existsSync(path.join(notes, 'four.md'))).toBe(false);

            // My Work's notes are copied to their remote when it is set, and on request.
            const mirror = async () => (await notesGit.getStatus({ repoId: 'my_work', notesMirror: true })).notesMirror;
            expect(await mirror()).toMatchObject({ enabled: false, inProgress: false });
            await expectCode(notesGit.run({ repoId: 'my_work', op: { case: 'syncNotesMirror', value: {} } }), Code.FailedPrecondition);
            const myWork = path.join(front.dataDir, 'repos', 'my_work', 'notes');
            fs.mkdirSync(myWork, { recursive: true });
            fs.writeFileSync(path.join(myWork, 'plan.md'), 'plan\n');
            await set('my_work', { sync: { gitRemote: folder('mirror'), intervalMinutes: 60 } });
            await until(async () => expect(await mirror()).toMatchObject({ enabled: true, inProgress: false, lastSyncTime: expect.anything(), lastError: '', pushPending: false }));
            const copied = () => git(folder('mirror'), 'ls-tree', '-r', '--name-only', 'main');
            expect(copied()).toContain('plan.md');
            fs.writeFileSync(path.join(myWork, 'later.md'), 'later\n');
            expect((await notesGit.run({ repoId: 'my_work', op: { case: 'syncNotesMirror', value: {} } })).notesMirror).toMatchObject({ enabled: true, lastError: '' });
            expect(copied()).toContain('later.md');

            // Both start again with the server.
            await front.kill();
            write('five.md', 'five\n');
            fs.writeFileSync(path.join(myWork, 'restarted.md'), 'restarted\n');
            front = await startRustFront('127.0.0.1', env, false, folder('data'));
            notesGit = createCocClient(GitService, connect());
            settings = createCocClient(SettingService, connect());
            await until(async () => expect((await notesGit.listCommits({ repoId, notes: true, path: 'five.md' })).commits).toHaveLength(1));
            await until(() => expect(copied()).toContain('restarted.md'));

            // Without a remote My Work is no longer synced; without a history nothing is committed.
            await set('my_work', { sync: { gitRemote: '' } });
            await until(async () => expect(await mirror()).toMatchObject({ enabled: false }));
            expect(await run({ case: 'deinit', value: {} })).toMatchObject({ success: true });
            expect(await status()).toMatchObject({ uninitialized: true, autoCommit: { enabled: false, gitInitialized: false } });
            expect(fs.readFileSync(path.join(notes, 'five.md'), 'utf8')).toBe('five\n');
        } finally {
            await front?.close();
            fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        }
    }, 180_000);
});
