/**
 * The git status in repo lists, asked directly and through the Node server,
 * which passes `ListRepos` on: two servers list the same folders. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ConnectError, createClient, type Client } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { toJson } from '@bufbuild/protobuf';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { GitService, ProjectService, RepoGitSchema } from '@plusplusoneplusplus/coc-api';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const selected = (process.env.COC_CONFORMANCE_TARGET ?? '').split(',').map(n => n.trim().toLowerCase()).includes('rust-front');
const why = !selected ? 'COC_CONFORMANCE_TARGET does not include rust-front' : rustFrontUnavailable();

describe.skipIf(why !== undefined)(`Rust front repo status${why ? ` [skipped: ${why}]` : ''}`, () => {
    /** The first one's ProjectService is asked through its Node server. */
    const fronts: RustFront[] = [];
    let clients: Client<typeof ProjectService>[];
    let dir: string;
    const ids: string[] = [];

    const git = (cwd: string, ...args: string[]) => {
        execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' });
    };
    const transport = (front: RustFront, node = false) => createConnectTransport({
        baseUrl: `${front.url}/rpc`, httpVersion: '1.1', interceptors: node ? [next => req => next({ ...req, url: `${req.url}?node` })] : [],
    });

    async function repo(id: string, prepare: (root: string) => void = () => undefined): Promise<void> {
        const rootPath = path.join(dir, id);
        fs.mkdirSync(rootPath);
        prepare(rootPath);
        for (const front of fronts) {
            const store = new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') });
            await store.registerWorkspace({ id, name: id, rootPath, ...(id === 'plain' ? {} : { remoteUrl: `https://github.com/owner/${id}.git` }) });
            store.close();
        }
        ids.push(id);
    }
    const status = async (client: Client<typeof ProjectService>, refresh: boolean) => {
        const { repos } = await client.listRepos({ ids, git: true, refresh });
        return Object.fromEntries(repos.map(r => [r.id, r.git && toJson(RepoGitSchema, r.git)]));
    };
    /** Every server's answer, which must be the same. */
    async function same(refresh: boolean) {
        const [node, rust] = await Promise.all(clients.map(client => status(client, refresh)));
        expect(rust).toEqual(node);
        return node;
    }

    beforeAll(async () => {
        fronts.push(...await Promise.all([0, 1].map(() => startRustFront('127.0.0.1', { COC_STORE_OWNER_SQLITE: 'server' }))));
        clients = fronts.map((front, n) => createClient(ProjectService, transport(front, n === 0)));
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-status-')));
        const commit = (root: string, name: string) => { git(root, 'commit', '-q', '--allow-empty', '-m', name); };
        const init = (root: string) => { git(root, 'init', '-q', '-b', 'main'); commit(root, 'one'); };
        await repo('plain');
        await repo('folder');
        await repo('gone', root => fs.rmdirSync(root));
        await repo('broken', root => fs.writeFileSync(path.join(root, '.git'), 'nonsense'));
        await repo('unborn', root => git(root, 'init', '-q', '-b', 'tôpic/a-b'));
        await repo('clean', init);
        await repo('untracked', root => { init(root); fs.writeFileSync(path.join(root, 'new.txt'), 'new\n'); });
        await repo('detached', root => { init(root); commit(root, 'two'); git(root, 'checkout', '-q', '--detach', 'HEAD~1'); });
        await repo('diverged', root => {
            init(root);
            git(root, 'branch', 'base');
            commit(root, 'theirs');
            commit(root, 'theirs too');
            git(root, 'switch', '-q', '-c', 'topic', 'base');
            commit(root, 'ours');
            git(root, 'branch', '-q', '--set-upstream-to=main');
        });
        await repo('upstream-gone', root => {
            init(root);
            git(root, 'config', 'branch.main.remote', 'origin');
            git(root, 'config', 'branch.main.merge', 'refs/heads/main');
            git(root, 'remote', 'add', 'origin', 'https://github.com/owner/x.git');
        });
    }, 180_000);
    afterAll(async () => {
        await Promise.all(fronts.map(front => front.close()));
        if (dir) {fs.rmSync(dir, { recursive: true, force: true });}
    });

    it('is the same on a first read and after a refresh', async () => {
        const first = await same(false);
        const remote = (id: string) => ({ remoteUrl: `https://github.com/owner/${id}.git` });
        const on = (id: string, branch: string) => ({ ...remote(id), isGitRepo: true, branch });
        expect(first).toEqual({
            plain: {}, folder: remote('folder'), gone: remote('gone'), broken: remote('broken'),
            unborn: on('unborn', 'tôpic/a-b'), clean: on('clean', 'main'), untracked: { ...on('untracked', 'main'), dirty: true },
            detached: { ...on('detached', expect.any(String)), detached: true },
            diverged: { ...on('diverged', 'topic'), ahead: 1, behind: 2, upstream: 'main' },
            'upstream-gone': { ...on('upstream-gone', 'main'), upstream: 'origin/main' },
        });
        expect((await same(true)).broken).toEqual({ error: true });
    });

    it('goes with the same answers about which repos the pages show', async () => {
        const report = async (clientId: string, repoId: string) => {
            const answers = await Promise.all(clients.map(client => client.reportActiveRepo({ clientId, repoId }).then(r => r.activeRepoIds, e => ConnectError.from(e).message)));
            expect(new Set(answers.map(answer => JSON.stringify(answer))).size, JSON.stringify(answers)).toBe(1);
            return answers[0];
        };
        expect(await report('tab-a', ' clean ')).toEqual(['clean']);
        expect(await report('tab-b', 'unborn')).toEqual(['clean', 'unborn']);
        expect(await report(' tab-a ', 'broken')).toEqual(['broken', 'unborn']);
        expect(await report('tab-b', 'no-such-repo')).toBe('[not_found] repo no-such-repo not found');
        expect(await report(' ', 'clean')).toBe('[invalid_argument] client_id is required');
        expect(await report('tab-b', '')).toEqual(['broken']);
        // One that a phone's gate leaves to Node and one of a page count together.
        const viaNode = createClient(ProjectService, transport(fronts[1]));
        const phone = await viaNode.reportActiveRepo({ clientId: 'phone', repoId: 'clean' }, { headers: { 'X-Coc-Device': 'phone' } });
        expect(phone.activeRepoIds).toEqual(['broken', 'clean']);
        expect((await viaNode.reportActiveRepo({ clientId: 'tab-a', repoId: '' })).activeRepoIds).toEqual(['clean']);
    });

    it('is kept until a refresh or a change made through the server', async () => {
        const root = path.join(dir, 'clean');
        fs.writeFileSync(path.join(root, 'a.txt'), 'a\n');
        expect((await same(false)).clean).not.toHaveProperty('dirty');
        expect((await same(true)).clean).toMatchObject({ dirty: true });
        // Each server makes a change of its own and then finds what is there.
        for (const front of fronts) {
            fs.writeFileSync(path.join(root, 'b.txt'), `${front.url}\n`);
            await createClient(GitService, transport(front)).run({ repoId: 'clean', op: { case: 'stage', value: { paths: ['a.txt', 'b.txt'] } } });
        }
        // No read of those changes is left to see the commit, which no server hears of.
        expect((await same(true)).clean).toMatchObject({ dirty: true });
        git(root, 'commit', '-q', '-m', 'all');
        expect((await same(false)).clean).toMatchObject({ dirty: true });
        for (const front of fronts) {
            await createClient(GitService, transport(front)).run({ repoId: 'clean', op: { case: 'branchCreate', value: { name: `made-${fronts.indexOf(front)}` } } });
        }
        await vi.waitFor(async () => expect((await same(false)).clean).not.toHaveProperty('dirty'), { timeout: 20_000, interval: 100 });
    });
});
