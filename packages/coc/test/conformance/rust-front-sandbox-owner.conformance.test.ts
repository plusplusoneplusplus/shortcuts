/**
 * With `COC_STORE_OWNER_SANDBOXES=server` the sandboxes are made, parked,
 * restored and deleted in coc-server. The same steps on a server where Node
 * does it must give the same answers and the same folders, and so must a
 * coc-server that runs without Node. Everything is on
 * temporary folders; `https://github.com/o/app` is a local repo. Runs with
 * COC_CONFORMANCE_TARGET=rust-front.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { toJson } from '@bufbuild/protobuf';
import { Code, type Client } from '@connectrpc/connect';
import { ChatService, createCocClient, createCocTransport, ProjectService, SandboxApplyMode, SandboxApplyResultSchema, SandboxCloseCheckSchema, SandboxFirstChatState, SandboxPullRequestResultSchema, SandboxSchema, SandboxService, SandboxState, SandboxThreadSchema, type SandboxThread } from '@plusplusoneplusplus/coc-api';
import { getOrCreateServerIdentity, NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { everythingInRust } from '../helpers/rust-switches';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();
const URL_APP = 'https://github.com/o/app';
const URL_LIB = 'https://github.com/o/lib';
const SETUP = 'node -e "require(\'fs\').writeFileSync(\'setup.txt\', \'done\')"';

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });

/** What each step answered, with what differs between two servers replaced. */
type Transcript = Record<string, unknown>;

describe.skipIf(why !== undefined)(`Rust front owning the sandboxes${why ? ` [skipped: ${why}]` : ''}`, () => {
    let tmp: string;
    let env: Record<string, string>;
    /** A Node entry that ends whoever starts it. */
    let noNode: string;
    const fronts: RustFront[] = [];

    beforeAll(() => {
        tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-owner-')));
        const remote = path.join(tmp, 'app.git');
        execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
        const work = path.join(tmp, 'work');
        execFileSync('git', ['clone', '-q', remote, work], { stdio: 'ignore' });
        git(work, 'checkout', '-q', '-b', 'main');
        fs.writeFileSync(path.join(work, 'README.md'), 'hello\n');
        fs.writeFileSync(path.join(work, '.gitignore'), '.env\nsetup.txt\n');
        git(work, 'add', '-A');
        git(work, '-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'one');
        git(work, 'push', '-q', 'origin', 'main');
        const config = path.join(tmp, 'gitconfig');
        fs.writeFileSync(config, '');
        execFileSync('git', ['config', '--file', config, `url.${remote.replace(/\\/g, '/')}.insteadOf`, URL_APP]);
        execFileSync('git', ['config', '--file', config, '--add', `url.${remote.replace(/\\/g, '/')}.insteadOf`, URL_LIB]);
        noNode = path.join(tmp, 'entry.cjs');
        fs.writeFileSync(noNode, 'throw new Error("this server runs without Node");\n');
        fs.mkdirSync(path.join(tmp, 'node_modules/@plusplusoneplusplus/forge/resources'), { recursive: true });
        env = { GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' };
    });

    afterAll(async () => {
        await Promise.all(fronts.map(front => front.close()));
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    async function start(switches: Record<string, string>): Promise<{ front: RustFront; client: Client<typeof SandboxService> }> {
        const front = await startRustFront('127.0.0.1', { ...env, ...switches }, false, undefined, ['sandboxes:', '  hostEnabled: true', '  prewarm: false', '  maxPerRepo: 3', '  minFreeGb: 0', '  diskWarningMinFreeGb: 1'], switches.COC_SERVER_WITHOUT_NODE ? noNode : undefined);
        fronts.push(front);
        return { front, client: createCocClient(SandboxService, createCocTransport({ baseUrl: front.url })) };
    }

    async function transcript(switches: Record<string, string>): Promise<Transcript> {
        const { front, client } = await start(switches);
        const root = path.join(fs.realpathSync(front.dataDir), 'sandboxes');
        const seen: Transcript = {};
        const told = new Map<string, string>();
        const plain = (value: unknown): unknown => {
            let text = JSON.stringify(value);
            for (const dir of [front.dataDir, fs.realpathSync(front.dataDir)]) {text = text.replaceAll(JSON.stringify(dir).slice(1, -1), 'DATA');}
            for (const [from, to] of told) {text = text.replaceAll(from, to);}
            return JSON.parse(text
                .replace(/"\d{4}-\d\d-\d\dT[\d:.]+Z"/g, '"TIME"')
                .replace(/"nanos":\d+/g, '"nanos":0')
                .replace(/"recordMs":"?\d+"?/g, '"recordMs":0').replace(/coc-attach-\w{6}/g, 'FILES').replace(/(coc\/[a-z-]+)-[0-9a-f]{8}/g, '$1-HASH'),
            // A zero time is left out of the answer.
            (key, item: unknown) => key === 'durationMs' || key === 'totalMs' ? undefined : item);
        };
        const get = async (id: string) => (await client.getSandbox({ id })).sandbox!;
        const show = (sandbox: Awaited<ReturnType<typeof get>>) => plain(toJson(SandboxSchema, sandbox));
        const settled = async (id: string) => {
            for (let tries = 0; tries < 300; tries++) {
                const sandbox = await get(id);
                if (sandbox.state !== SandboxState.PREPARING) {return sandbox;}
                await new Promise(resolve => setTimeout(resolve, 100));
            }
            throw new Error('the sandbox is still being prepared');
        };
        const files = (id: string) => ['app/README.md', 'app/.env', 'app/setup.txt', 'app/new.txt'].filter(file => fs.existsSync(path.join(root, id, file)));
        const refusal = (call: Promise<unknown>) => call.then(() => 'no error', (error: { code?: number; rawMessage?: string }) => plain([error.code, error.rawMessage]));
        const setState = (id: string, state: SandboxState, extra: object = {}) =>
            client.updateSandbox({ sandbox: { id, state }, updateMask: { paths: ['state'] }, ...extra });

        const made = (await client.createSandbox({ title: 'First', requestId: 'req-1', repos: [{ url: URL_APP, setupCommand: SETUP }], origin: { server: 'srv', project: 'p' } })).sandbox!;
        told.set(made.id, 'ID');
        seen.preparing = made.state;
        const ready = await settled(made.id);
        seen.ready = show(ready);
        seen.readyFiles = files(made.id);
        const repo = path.join(root, made.id, 'app');
        seen.head = git(repo, 'log', '--format=%s').trim();
        // The same request again answers the same sandbox.
        seen.again = (await client.createSandbox({ title: 'First', requestId: 'req-1', repos: [{ url: URL_APP }], origin: { server: 'srv', project: 'p' } })).sandbox!.id === made.id;

        fs.writeFileSync(path.join(repo, '.env'), 'mine');
        fs.writeFileSync(path.join(repo, 'new.txt'), 'work');
        const closing = async () => plain(toJson(SandboxCloseCheckSchema, (await client.getSandbox({ id: made.id, closeCheck: true })).closeCheck!));
        seen.closeCheck = await closing();
        seen.busyClose = await refusal(client.deleteSandbox({ id: made.id }));
        seen.parked = plain(toJson(SandboxSchema, (await setState(made.id, SandboxState.PARKED)).sandbox!));
        seen.parkedRead = show(await get(made.id));
        seen.parkedCheck = await closing();
        seen.parkedFiles = files(made.id);
        seen.restored = plain(toJson(SandboxSchema, (await setState(made.id, SandboxState.READY)).sandbox!));
        seen.restoredFiles = files(made.id);
        seen.env = fs.readFileSync(path.join(repo, '.env'), 'utf8');

        const failed = (await client.createSandbox({ title: 'Wrong', repos: [{ url: URL_APP, baseRef: 'nowhere' }], origin: { server: 'srv', project: 'p' } })).sandbox!;
        told.set(failed.id, 'FAILED');
        seen.failed = show(await settled(failed.id));
        seen.noUrl = await refusal(client.createSandbox({ title: 'Bad', repos: [{ url: '/etc' }], origin: { server: 'srv', project: 'p' } }));
        seen.missingCheck = await refusal(client.getSandbox({ id: 'sbnone', closeCheck: true }));
        seen.missing = await refusal(client.deleteSandbox({ id: 'sbnone' }));
        const { cacheBytes: _cache, largestSandboxes: _scan, freeBytes: _free, hostLoad: _load, ...capacity } = await client.getSandboxCapacity({});
        seen.capacity = plain(JSON.parse(JSON.stringify(capacity, (_key, value) => typeof value === 'bigint' ? 0 : value)));

        // What an update refuses, and adding a repo the project also has.
        const update = (sandbox: object, paths: string[]) => refusal(client.updateSandbox({ sandbox, updateMask: { paths } }));
        seen.refused = [
            await update({ id: 'a-b', state: SandboxState.READY }, ['state']), await update({ id: made.id }, []), await update({ id: made.id }, ['title']),
            await update({ id: made.id, state: SandboxState.FAILED }, ['state']), await update({ id: 'sbnone', state: SandboxState.READY }, ['state']),
            await update({ id: 'sbnone', state: SandboxState.PARKED }, ['state']), await update({ id: failed.id, state: SandboxState.PARKED }, ['state']),
            await update({ id: 'sbnone', repos: ['app'] }, ['repos']), await update({ id: made.id, repos: ['lib'] }, ['repos']),
            await update({ id: made.id, repos: ['app', 'nothing'] }, ['repos']),
            await refusal(client.createSandbox({ title: 'No server', repos: [{ url: URL_APP }], origin: { server: ' ' } })),
            await refusal(client.deleteSandbox({ id: '../x' })), await refusal(client.deleteSandbox({ id: made.id, purge: true })),
            await refusal(client.deleteSandbox({ id: 'sbnone', purge: true })),
        ];
        const setRepos = async (repos: string[]) => plain(toJson(SandboxSchema, (await client.updateSandbox({ sandbox: { id: two.id, repos }, updateMask: { paths: ['repos'] } })).sandbox!));
        const two = (await client.createSandbox({ title: 'Two', repos: [{ url: URL_APP }], available: [{ url: URL_LIB, readOnly: true }], origin: { server: 'srv' } })).sandbox!;
        told.set(two.id, 'TWO');
        told.set(getOrCreateServerIdentity(front.dataDir), 'SERVER');
        await settled(two.id);
        seen.sameRepos = await setRepos(['app']);
        seen.addedRepo = await setRepos(['app', 'lib']);
        seen.libHead = git(path.join(root, two.id, 'lib'), 'log', '--format=%s').trim();

        // Pull requests: nothing is opened for a repo without commits, or with work that isn't committed.
        const open = async () => (await client.createSandboxPullRequests({ id: two.id })).results.map(result => plain(toJson(SandboxPullRequestResultSchema, result)));
        const twoRepo = path.join(root, two.id, 'app');
        seen.nothingToOpen = await open();
        fs.writeFileSync(path.join(twoRepo, 'work.txt'), 'work');
        seen.uncommitted = await open();
        const commit = (cwd: string, message: string) => {
            git(cwd, 'add', '-A');
            git(cwd, '-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message);
        };
        commit(twoRepo, 'work');
        seen.noPullRequests = [
            await refusal(client.createSandboxPullRequests({ id: 'a-b' })), await refusal(client.createSandboxPullRequests({ id: 'sbnone' })),
            await refusal(client.createSandboxPullRequests({ id: failed.id })),
        ];

        // Bringing a sandbox's work into the project's folder; nothing makes a local sandbox here, so its record is changed.
        const folder = path.join(front.dataDir, 'folder');
        execFileSync('git', ['clone', '-q', path.join(tmp, 'app.git'), folder], { stdio: 'ignore' });
        for (const [key, value] of [['user.name', 'T'], ['user.email', 't@example.com'], ['commit.gpgsign', 'false']]) {git(folder, 'config', key, value);}
        const db = new NativeDatabase(path.join(front.dataDir, 'processes.db'));
        db.prepare('INSERT INTO workspaces (id, name, root_path, remote_url) VALUES (?, ?, ?, ?)').run('ws-app', 'App', folder, URL_APP);
        fs.mkdirSync(path.join(front.dataDir, 'repos', 'group-p'), { recursive: true });
        fs.writeFileSync(path.join(front.dataDir, 'repos', 'group-p', 'group.json'), JSON.stringify({ name: 'P', members: ['ws-app'], pinnedThreads: { 'sandbox:rc1': '2026-01-02T03:04:05.000Z', 'sandbox:rc1:failed-1': '2026-01-02T03:04:06.000Z' } }));
        const addLink = (id: string, link: object) => db.prepare('INSERT INTO documents (collection, workspace_id, id, json, updated_at) VALUES (?, ?, ?, ?, ?)')
            .run('remote-project-chats', 'group-p', id, JSON.stringify({ id, projectId: 'group-p', title: 'T', state: 'started', createdAt: '2026-01-02T03:04:05.000Z', ...link }), 0);
        addLink('rc1', { serverId: 'local', sandboxId: two.id });
        addLink('rc2', { serverId: 'elsewhere', sandboxId: two.id });
        addLink('rc3', { serverId: 'local', sandboxId: 'sbnone' });
        const apply = async (id: string, projectId = 'group-p', mode = SandboxApplyMode.UNSPECIFIED) =>
            client.applySandboxThread({ projectId, id, mode }).then(({ results }) => results.map(({ commit: hash, ...result }) => plain([!!hash, toJson(SandboxApplyResultSchema, { ...result, commit: '' })])), (error: { code?: number; rawMessage?: string }) => plain([error.code, error.rawMessage]));
        seen.notLocal = await apply('rc1');
        db.prepare("UPDATE documents SET json = json_set(json, '$.local', json('true')) WHERE collection = 'sandboxes' AND id = ?").run(two.id);
        // Node reads its records again once it saves one.
        await client.createSandboxPullRequests({ id: made.id });
        seen.applyRefused = [await apply('rc1', ''), await apply('a-b'), await apply('rcnone'), await apply('rc2'), await apply('rc3')];
        fs.writeFileSync(path.join(folder, 'README.md'), 'changed\n');
        seen.dirtyFolder = await apply('rc1');
        git(folder, 'checkout', '-q', '--', '.');
        seen.squashed = await apply('rc1');
        seen.folderLog = git(folder, 'log', '--format=%s').trim();
        fs.writeFileSync(path.join(twoRepo, 'README.md'), 'theirs\n');
        commit(twoRepo, 'theirs');
        seen.merged = await apply('rc1', 'group-p', SandboxApplyMode.MERGE);
        fs.writeFileSync(path.join(twoRepo, 'README.md'), 'more\n');
        commit(twoRepo, 'more');
        fs.writeFileSync(path.join(folder, 'README.md'), 'mine\n');
        commit(folder, 'mine');
        seen.conflict = await apply('rc1', 'group-p', SandboxApplyMode.SQUASH);
        seen.folderAfter = [fs.readFileSync(path.join(folder, 'README.md'), 'utf8'), git(folder, 'status', '--porcelain').trim()];

        // The project's threads: one here, one on a server that is not registered, one whose sandbox is gone.
        const threads = async (projectId = 'group-p') => (await client.listSandboxThreads({ projectId })).threads.map(thread => plain(toJson(SandboxThreadSchema, thread)));
        const link = (id: string) => plain(JSON.parse((db.prepare("SELECT json FROM documents WHERE collection = 'remote-project-chats' AND id = ?").get(id) as { json: string }).json));
        const setLink = (id: string, key: string, value: string) => db.prepare(`UPDATE documents SET json = json_set(json, '$.${key}', ?) WHERE collection = 'remote-project-chats' AND id = ?`).run(value, id);
        seen.otherOrigin = await threads();
        db.prepare("UPDATE documents SET json = json_set(json, '$.origin', json(?)) WHERE collection = 'sandboxes' AND id = ?")
            .run(JSON.stringify({ server: getOrCreateServerIdentity(front.dataDir), project: 'group-p' }), two.id);
        await client.createSandboxPullRequests({ id: made.id });
        seen.threads = await threads();
        seen.noThreads = [await threads('group-none'), await refusal(client.listSandboxThreads({}))];

        // Chats are resolved when their sandbox closes, and deleted with a purge.
        const chats = () => (db.prepare('SELECT id, metadata FROM processes WHERE workspace_id = ? ORDER BY id').all(two.workspaceId) as { id: string; metadata: string }[])
            .map(({ id, metadata }) => [id, (JSON.parse(metadata ?? '{}') as { threadResolution?: { resolved: boolean }; note?: string })]).map(([id, meta]) => plain([id, meta]));
        const insert = db.prepare('INSERT INTO processes (id, workspace_id, type, prompt_preview, full_prompt, status, start_time, end_time, metadata) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
        for (const [id, status] of [['done-1', 'completed'], ['failed-1', 'failed']]) {
            insert.run(id, two.workspaceId, 'chat', 'Do it', 'Do it', status, '2026-01-02T03:04:05.000Z', '2026-01-02T03:05:05.000Z', JSON.stringify({ workspaceId: two.workspaceId, note: 'kept' }));
        }
        setLink('rc1', 'processId', 'done-1');
        seen.threadChats = await threads();
        seen.link = link('rc1');
        seen.parkedTwo = plain(toJson(SandboxSchema, (await setState(two.id, SandboxState.PARKED, { stopChats: true })).sandbox!));
        seen.resolved = chats();
        seen.parkedAgain = plain(toJson(SandboxSchema, (await setState(two.id, SandboxState.PARKED)).sandbox!));
        seen.removedTwo = plain(toJson(SandboxSchema, (await client.deleteSandbox({ id: two.id, force: true })).sandbox!));
        seen.kept = chats().length;
        seen.purged = plain(toJson(SandboxSchema, (await client.deleteSandbox({ id: two.id, purge: true })).sandbox!));
        seen.leftChats = chats();
        seen.removedThreads = await threads();
        seen.removedLink = link('rc1');

        // Removing a thread deletes the chats of its deleted sandbox, once no other thread uses it.
        const chatOf = (id: string, workspaceId: string) => insert.run(id, workspaceId, 'chat', 'Do it', 'Do it', 'completed', '2026-01-02T03:04:05.000Z', '2026-01-02T03:05:05.000Z', JSON.stringify({ workspaceId }));
        const chatCount = (id: string) => (db.prepare('SELECT count(*) AS n FROM processes WHERE id = ?').get(id) as { n: number }).n;
        chatOf('live-1', made.workspaceId);
        chatOf('gone-1', two.workspaceId);
        addLink('rc4', { serverId: 'local', sandboxId: made.id });
        addLink('rc5', { serverId: 'local', sandboxId: two.id });
        const forget = async (id: string, projectId = 'group-p') => [id, await refusal(client.deleteSandboxThread({ projectId, id })), chatCount('live-1'), chatCount('gone-1')];
        seen.forgotten = [
            await forget('rc1', ''), await forget('a-b'), await forget('rcnone'), await forget('rc2'), await forget('rc3'),
            await forget('rc4'), await forget('rc1'), await forget('rc5'), await forget('rc5'),
        ];
        seen.leftThreads = await threads();
        db.close();

        for (const id of [made.id, failed.id]) {await client.deleteSandbox({ id, force: true });}
        seen.deleted = files(made.id);
        seen.left = (await client.listSandboxes({ origin: 'srv' })).sandboxes.length;
        // At the limit: who holds the slots.
        const slots = [];
        for (let n = 0; n < 3; n++) {
            const { sandbox } = await client.createSandbox({ title: `Slot ${n}`, repos: [{ url: URL_APP }], origin: { server: 'srv' } });
            told.set(sandbox!.id, `SLOT${n}`);
            slots.push(await settled(sandbox!.id));
        }
        const [code, message] = await refusal(client.createSandbox({ title: 'Fourth', repos: [{ url: URL_APP }], origin: { server: 'srv' } })) as [number, string];
        // Listed in the order of their random ids.
        seen.full = [code, message.split('\n').sort()];
        for (const { id } of slots) {await client.deleteSandbox({ id, force: true });}
        seen.gone = await refusal(client.getSandbox({ id: made.id }));

        // An environment's setup command and variables, and what another server sends along.
        const projects = createCocClient(ProjectService, createCocTransport({ baseUrl: front.url }));
        const environment = (await projects.createSavedEnvironment({
            environment: { name: 'Env', repos: [{ repoUrl: URL_APP, command: 'node -e "require(\'fs\').writeFileSync(\'env.txt\', process.env.COLOR + process.env.HIDDEN)"' }], variables: { COLOR: 'blue' } },
            secrets: { HIDDEN: '-made-up' },
        })).environment!;
        told.set(environment.id, 'ENV');
        const content = (text: string) => Buffer.from(text).toString('base64');
        const snapshot = {
            globalEnabled: true, globalDisabledSkills: ['off'], globalSkills: [{ name: 'shared', files: [{ path: 'SKILL.md', content: content('# Shared') }] }],
            plugins: [{ id: 'tool@market', source: { kind: 'files', files: [{ path: 'run.sh', content: content('exit 0'), executable: true }] } }],
        };
        const extensions = {
            mcpServersJson: '{"docs":{"command":"docs","env":{"KEY":"value"}}}', mcpOff: ['m'], skillsOff: ['s'],
            skills: [{ name: 'own', files: [{ path: 'SKILL.md', content: Buffer.from('# Own é') }, { path: '../out', content: Buffer.from('x') }] }, { name: '../out', files: [] }],
        };
        const custom = { title: 'Custom', repos: [{ url: `${URL_APP}.git` }, { url: URL_LIB, setupCommand: SETUP }], origin: { server: 'srv' } };
        const kept = (workspaceId: string) => {
            const at = path.join(front.dataDir, 'repos', workspaceId);
            const names = fs.existsSync(at) ? (fs.readdirSync(at, { recursive: true }) as string[]).sort() : [];
            return names.map(name => [name, fs.statSync(path.join(at, name)).isFile() ? fs.readFileSync(path.join(at, name), 'utf8') : '']);
        };
        seen.custom = [];
        const customs = [
            { ...custom, requestId: 'custom', environmentId: ` ${environment.id} `, projectExtensions: extensions, pluginSnapshotJson: JSON.stringify(snapshot) },
            // The same request again, with other plugins and extensions.
            { ...custom, requestId: 'custom', projectExtensions: { mcpServersJson: 'no JSON', skillsOff: ['other'] }, pluginSnapshotJson: JSON.stringify({ ...snapshot, plugins: [] }) },
            { ...custom, environmentId: '  ', projectExtensions: {} },
        ];
        const ids = new Set<string>();
        for (const [n, request] of customs.entries()) {
            const { sandbox } = await client.createSandbox(request);
            ids.add(sandbox!.id);
            if (!told.has(sandbox!.id)) {told.set(sandbox!.id, `CUSTOM${n}`);}
            const done = await settled(sandbox!.id);
            const own = (file: string) => { const at = path.join(root, done.id, file); return fs.existsSync(at) ? fs.readFileSync(at, 'utf8') : 'none'; };
            (seen.custom as unknown[]).push([show(done), own('app/env.txt'), own('lib/setup.txt'), kept(done.workspaceId)]);
        }
        seen.customRefused = [];
        for (const wrong of [{ environmentId: 'none' }, { pluginSnapshotJson: '{' }, { pluginSnapshotJson: '{}' }, { pluginSnapshotJson: 'null' }, { pluginSnapshotJson: JSON.stringify({ ...snapshot, more: 1 }) }, { environmentId: 'none', origin: { server: ' ' } }]) {
            (seen.customRefused as unknown[]).push(await refusal(client.createSandbox({ ...custom, ...wrong })));
        }
        for (const id of ids) {await client.deleteSandbox({ id, force: true });}

        // Threads of a project that runs in sandboxes here. The queues are paused, so no chat runs.
        const chatApi = createCocClient(ChatService, createCocTransport({ baseUrl: front.url }));
        await chatApi.updateQueue({ controls: { paused: true }, updateMask: { paths: ['paused'] } });
        const links = new NativeDatabase(path.join(front.dataDir, 'processes.db'));
        const stored = () => (links.prepare("SELECT id, json FROM documents WHERE collection = 'remote-project-chats' AND workspace_id = 'group-p' ORDER BY rowid").all() as { id: string; json: string }[])
            .map(({ json }) => JSON.parse(json) as { id: string; state: string; sandboxId: string });
        const setProject = (project: object) => fs.writeFileSync(path.join(front.dataDir, 'repos', 'group-p', 'group.json'), JSON.stringify({ name: 'P', members: ['ws-app'], ...project }));
        fs.writeFileSync(path.join(folder, '.env'), 'copied');
        const begin = (request: object) => client.createSandboxThread({ projectId: 'group-p', content: 'Do it\nplease', ...request });
        const started = async (thread: SandboxThread | undefined, name: string) => {
            told.set(thread!.id, name);
            told.set(thread!.sandboxId, `${name}-BOX`);
            await settled(thread!.sandboxId);
            for (let tries = 0; tries < 200 && stored().find(({ id }) => id === thread!.id)?.state === 'preparing'; tries++) {await new Promise(resolve => setTimeout(resolve, 100));}
            const [row] = stored().filter(({ id }) => id === thread!.id);
            const listed = async () => (await client.listSandboxThreads({ projectId: 'group-p' })).threads.filter(({ id }) => id === thread!.id);
            let list = await listed();
            // A listing that began before the thread's last change isn't used for it, so the chat can come one listing later.
            for (let tries = 0; tries < 100 && !list[0]?.chatStatus; tries++) {
                await new Promise(resolve => setTimeout(resolve, 100));
                list = await listed();
            }
            return plain([toJson(SandboxThreadSchema, thread!), { ...row, recordMs: 0 }, list.map(item => toJson(SandboxThreadSchema, item)), files(thread!.sandboxId)]);
        };
        const attachment = { name: 'a.txt', mimeType: '', data: Buffer.from('attached') };
        seen.threadRefusals = [];
        const refuseThread = async (request: object) => { (seen.threadRefusals as unknown[]).push(await refusal(begin(request)), stored().length); };
        setProject({});
        for (const request of [{ projectId: '' }, { projectId: 'group-none' }, { content: ' ' }, {}, { attachments: [{ data: Buffer.from('x') }] }]) {await refuseThread(request);}
        for (const project of [{ runOn: { serverId: 'nowhere' } }, { runOn: { serverId: 'local' }, members: [] }, { runOn: { serverId: 'local' }, members: ['gone'] }]) {
            setProject(project);
            await refuseThread({});
        }
        setProject({
            runOn: { serverId: 'local' }, environmentId: environment.id, instructions: 'Be kind', repoPins: { 'ws-app': ['README.md'] },
            sandboxSetup: { 'ws-app': { copy: ['.env'] } }, remoteRepos: [{ url: URL_LIB, readOnly: true }], models: { threads: { provider: 'claude', effortTier: 'low' } },
        });
        const one = (await begin({ attachments: [attachment] })).thread;
        seen.threadStarted = await started(one, 'THREAD1');
        const two2 = (await begin({ title: ' Named ', mode: 'ask', provider: 'codex', model: 'gpt-5', reasoningEffort: 'high' })).thread;
        seen.threadNamed = await started(two2, 'THREAD2');
        seen.restartRefused = [
            await refusal(client.restartSandboxThread({ projectId: '', id: one!.id })), await refusal(client.restartSandboxThread({ projectId: 'group-p', id: 'a-b' })),
            await refusal(client.restartSandboxThread({ projectId: 'group-p', id: 'rcnone' })),
        ];
        const third = (await client.restartSandboxThread({ projectId: 'group-p', id: two2!.id })).thread;
        seen.threadRestarted = await started(third, 'THREAD3');
        seen.threadsLeft = plain(stored().map(({ id }) => id));
        const [noSlot, slotMessage] = await refusal(begin({})) as [number, string];
        seen.threadNoSlot = [noSlot, slotMessage.split('\n').sort(), stored().length];
        // A thread stored before briefs were kept.
        links.prepare("UPDATE documents SET json = json_remove(json, '$.startRequest') WHERE collection = 'remote-project-chats' AND id = ?").run(one!.id);
        seen.noBrief = await refusal(client.restartSandboxThread({ projectId: 'group-p', id: one!.id }));

        // Sandboxes another server asks for with a first chat; its queue is paused too.
        for (const { id, sandboxId } of [...stored(), { id: two2!.id, sandboxId: two2!.sandboxId }]) {
            await chatApi.stopChat({ id: `queue_first-${id}` });
            await client.deleteSandbox({ id: sandboxId, force: true });
        }
        const autoCompact = { enabled: true, thresholdTokens: 90_000n };
        const ask = (requestId: string, firstChat: object, repo: object = {}) => client.createSandbox({
            title: requestId, requestId, repos: [{ url: URL_APP, ...repo }], origin: { server: 'srv', project: 'p' }, firstChat,
        });
        const firstChatOf = async (id: string) => {
            for (let tries = 0; tries < 200; tries++) {
                const { firstChat } = await get(id);
                if (firstChat && firstChat.state !== SandboxFirstChatState.PENDING) {break;}
                await new Promise(resolve => setTimeout(resolve, 100));
            }
            const sandbox = await get(id);
            const tasks = links.prepare('SELECT * FROM queue_tasks WHERE id = ?').all(`first-${id}`) as Record<string, unknown>[];
            const asJson = (value: unknown) => typeof value === 'string' && /^[[{]/.test(value) ? JSON.parse(value) as unknown : value;
            const { firstChat } = sandbox;
            return plain([
                sandbox.state, { ...firstChat, queuedAt: !!firstChat!.queuedAt },
                tasks.map(task => Object.fromEntries(Object.entries(task).map(([key, value]) => [key, /_at$/.test(key) ? !!value : asJson(value)]))),
            ]);
        };
        const brief = {
            content: ' Look at it ', mode: 'ask', provider: 'codex', model: 'gpt-5', reasoningEffort: 'high', effortTier: 'low', autoCompact,
            attachmentsJson: JSON.stringify([{ name: 'a.txt', mimeType: 'text/plain', size: 8, dataUrl: `data:text/plain;base64,${Buffer.from('attached').toString('base64')}` }]),
        };
        seen.firstChatRefused = [
            await refusal(ask('no-text', { content: ' ' })), await refusal(ask('compact', { content: 'Go', autoCompact: { enabled: true } })),
        ];
        const chatty = (await ask('brief', brief)).sandbox!;
        told.set(chatty.id, 'CHATTY');
        seen.firstChatPending = plain({ ...chatty.firstChat });
        seen.firstChat = await firstChatOf(chatty.id);
        // Sent again, and once more as after a stop between queuing the chat and keeping that it was.
        await ask('brief', brief);
        links.prepare("DELETE FROM documents WHERE collection = 'sandbox-first-chats' AND id = ?").run(chatty.id);
        await ask('brief', brief);
        seen.firstChatAgain = await firstChatOf(chatty.id);
        const plainChat = (await ask('plain', { content: 'Go', effortTier: 'low', attachmentsJson: '{' })).sandbox!;
        told.set(plainChat.id, 'PLAIN');
        seen.firstChatPlain = await firstChatOf(plainChat.id);
        const chatId = `queue_first-${plainChat.id}`;
        const process = links.prepare('SELECT workspace_id, status FROM processes WHERE id = ?').get(chatId);
        expect(process).toEqual({ workspace_id: plainChat.workspaceId, status: 'queued' });
        await chatApi.sendMessage({ chatId, text: 'Next message' });
        expect((await chatApi.getChat({ id: chatId })).chat?.queued.map(message => message.text)).toEqual(['Next message']);
        expect(await refusal(client.deleteSandbox({ id: plainChat.id, force: true })))
            .toEqual([Code.FailedPrecondition, 'A chat in this sandbox is still running']);
        await chatApi.stopChat({ id: chatId });
        await client.deleteSandbox({ id: plainChat.id, force: true });
        const broken = (await ask('broken', { content: 'Go' }, { baseRef: 'nowhere' })).sandbox!;
        told.set(broken.id, 'BROKEN');
        seen.firstChatFailed = await firstChatOf(broken.id);
        links.close();
        return seen;
    }

    it('makes, parks, restores and deletes a sandbox as Node does', async () => {
        const owner = { COC_STORE_OWNER_SQLITE: 'server', COC_STORE_OWNER_SANDBOXES: 'server' };
        const answering = { ...owner, COC_STORE_OWNER_QUEUE: 'server', COC_SERVICE_OWNER_SANDBOX_SERVICE: 'server' };
        const [node, rust, answered, starting, alone] = await Promise.all([
            transcript({}), transcript(owner), transcript(answering),
            transcript({ ...answering, COC_STORE_OWNER_REMOTE_SERVERS: 'server', COC_STORE_OWNER_PEER_CHANNEL: 'server' }),
            transcript({ ...everythingInRust(), COC_SERVER_WITHOUT_NODE: '1' }),
        ]);
        expect(node.readyFiles).toEqual(['app/README.md', 'app/setup.txt']);
        expect(node.parkedFiles).toEqual([]);
        expect(node.restoredFiles).toContain('app/new.txt');
        expect(node.env).toBe('mine');
        expect(node.deleted).toEqual([]);
        expect(node.closeCheck).toMatchObject({ repos: [{ name: 'app', uncommitted: true }] });
        expect(node.parkedCheck).toMatchObject({ repos: [{ name: 'app', unpushedCommits: 1 }] });
        expect(rust).toEqual(node);
        const [first, again, plainOne] = node.custom as [unknown, string, string, string[][]][];
        expect([first[1], first[2], again[1], plainOne[1]]).toEqual(['blue-made-up', 'done', 'blue-made-up', 'none']);
        expect(first[3].map(([name]) => name)).toEqual(expect.arrayContaining([expect.stringContaining('SKILL.md'), expect.stringContaining('snapshot.json')]));
        const [, startedLink, , threadFiles] = node.threadStarted as [unknown, Record<string, unknown>, unknown, string[]];
        expect([startedLink.state, startedLink.processId, threadFiles]).toEqual(['started', 'queue_first-THREAD1', ['app/README.md', 'app/.env']]);
        expect(node.threadsLeft).toEqual(['THREAD1', 'THREAD3']);
        expect(node.threadNoSlot).toEqual([Code.ResourceExhausted, expect.any(Array), 2]);
        expect((node.restartRefused as unknown[][]).map(([code]) => code)).toEqual([Code.InvalidArgument, Code.InvalidArgument, Code.NotFound]);
        expect(node.firstChatRefused).toEqual([
            [Code.InvalidArgument, 'firstChat.content is required'], [Code.InvalidArgument, 'thresholdTokens must be a finite positive safe integer'],
        ]);
        const [, startedChat, tasks] = node.firstChat as [unknown, object, object[]];
        expect([startedChat, tasks.length]).toMatchObject([{ state: SandboxFirstChatState.STARTED, chatId: 'queue_first-CHATTY', queuedAt: true }, 1]);
        expect(node.firstChatAgain).toEqual(node.firstChat);
        expect(node.firstChatFailed).toMatchObject([SandboxState.FAILED, { state: SandboxFirstChatState.FAILED, error: expect.stringContaining('nowhere') }, []]);
        expect(node.noBrief).toEqual([Code.FailedPrecondition, 'This thread has no saved brief to start again']);
        expect((node.customRefused as unknown[][]).map(([code]) => code)).toEqual(Array(6).fill(Code.InvalidArgument));
        expect(node.full).toEqual([Code.ResourceExhausted, expect.arrayContaining([expect.stringContaining('Sandboxes holding a slot')])]);
        expect(node.resolved).toEqual([
            ['done-1', { workspaceId: expect.any(String), note: 'kept', threadResolution: { resolved: true, at: 'TIME' } }],
            ['failed-1', { workspaceId: expect.any(String), note: 'kept', threadResolution: { resolved: true, at: 'TIME' } }],
        ]);
        expect(node.leftChats).toEqual([]);
        expect(node.squashed).toMatchObject([[true, { repo: 'app', outcome: 'SANDBOX_APPLY_OUTCOME_APPLIED' }]]);
        expect(node.merged).toMatchObject([[true, { outcome: 'SANDBOX_APPLY_OUTCOME_APPLIED' }]]);
        expect(node.conflict).toMatchObject([[false, { outcome: 'SANDBOX_APPLY_OUTCOME_CONFLICT' }]]);
        expect(node.folderAfter).toEqual(['mine\n', '']);
        expect(node.threadChats).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'rc1', chatStatus: 'completed', online: true })]));
        expect((node.forgotten as unknown[][]).slice(3).map(([, answer, live, gone]) => [answer, live, gone])).toEqual([
            ['no error', 1, 1], ['no error', 1, 1], ['no error', 1, 1], ['no error', 1, 1], ['no error', 1, 0], [[Code.NotFound, 'Remote chat not found'], 1, 0],
        ]);
        expect(node.leftThreads).toEqual([]);
        // The same with coc-server answering the calls it can.
        expect(answered).toEqual(node);
        // And with it starting the threads too.
        expect(starting).toEqual(node);
        // And without Node.
        expect(alone).toEqual(node);
    }, 120_000);
});
