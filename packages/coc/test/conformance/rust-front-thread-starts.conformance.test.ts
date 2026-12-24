/**
 * A project's thread in a sandbox on another CoC server, started by
 * coc-server or by Node on either side: one sandbox and one first message,
 * whichever server is killed on the way, and a clear error when the thread
 * can't start. The servers reach each other over the event channel. Runs with
 * COC_CONFORMANCE_TARGET=rust-front.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Code } from '@connectrpc/connect';
import { ChatService, createCocClient, createCocTransport, ProjectService, RemoteServerKind, SandboxService, ServerService, SettingScopeKind, SettingService } from '@plusplusoneplusplus/coc-api';
import { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();
const URL_APP = 'https://github.com/o/app';
const RUST = {
    COC_STORE_OWNER_SQLITE: 'server', COC_STORE_OWNER_SANDBOXES: 'server', COC_STORE_OWNER_QUEUE: 'server',
    COC_STORE_OWNER_REMOTE_SERVERS: 'server', COC_STORE_OWNER_PEER_CHANNEL: 'server', COC_SERVICE_OWNER_SANDBOX_SERVICE: 'server',
};
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore' });

interface Link { id: string; state: string; sandboxId: string; processId?: string; error?: string; firstChatOnHost?: boolean }

describe.skipIf(why !== undefined).each([
    ['server', 'server'], ['server', 'node'], ['node', 'server'],
])(`threads started by %s on a server run by %s${why ? ` [skipped: ${why}]` : ''}`, (home, host) => {
    let dir: string;
    let env: Record<string, string>;
    let here: RustFront;
    let far: RustFront;
    let farId: string;
    let project: string;

    const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 60_000, interval: 200 });
    const client = (front: RustFront) => {
        const transport = createCocTransport({ baseUrl: front.url });
        return {
            chats: createCocClient(ChatService, transport), projects: createCocClient(ProjectService, transport),
            sandboxes: createCocClient(SandboxService, transport), servers: createCocClient(ServerService, transport), settings: createCocClient(SettingService, transport),
        };
    };
    const open = (name: 'here' | 'far') => startRustFront('127.0.0.1', {
        ...env, ...((name === 'here' ? home : host) === 'server' ? RUST : {}),
    }, false, path.join(dir, name));
    const read = <T>(name: 'here' | 'far', sql: string, ...args: string[]): T[] => {
        const db = new NativeDatabase(path.join(dir, name, 'processes.db'));
        try { return db.prepare(sql).all(...args) as T[]; } finally { db.close(); }
    };
    const links = () => read<{ json: string }>('here', "SELECT json FROM documents WHERE collection = 'remote-project-chats' ORDER BY rowid").map(({ json }) => JSON.parse(json) as Link);
    const link = (id: string) => links().find(item => item.id === id)!;
    const madeFor = (title: string) => read<{ json: string }>('far', "SELECT json FROM documents WHERE collection = 'sandboxes'")
        .map(({ json }) => JSON.parse(json) as { id: string; title: string }).filter(sandbox => sandbox.title === title);
    /**
     * The first message is queued once in the only sandbox of the thread.
     * `restarted`: the other server may have started again after the task
     * ended, and Node drops the tasks that ended when it starts: then the
     * chat of the message is what shows it was queued.
     */
    const startedOnce = async (id: string, title: string, restarted = false) => {
        await until(() => expect(link(id), JSON.stringify(link(id))).toMatchObject({ state: 'started' }));
        const made = madeFor(title);
        expect(made).toHaveLength(1);
        expect(link(id)).toMatchObject({ sandboxId: made[0].id, processId: `queue_first-${made[0].id}` });
        const tasks = read('far', 'SELECT id FROM queue_tasks WHERE id = ?', `first-${made[0].id}`);
        if (restarted && host === 'node' && tasks.length === 0) {
            // It ran: a chat still queued with no task would be a lost message.
            const chats = read<{ status: string }>('far', 'SELECT status FROM processes WHERE id = ?', `queue_first-${made[0].id}`);
            expect(chats).toHaveLength(1);
            expect(chats[0].status).not.toBe('queued');
            // Started once: the chat has the message once.
            const asked = read('far', "SELECT id FROM conversation_turns WHERE process_id = ? AND role = 'user'", `queue_first-${made[0].id}`);
            expect(asked).toHaveLength(1);
        } else {
            expect(tasks).toHaveLength(1);
        }
        const [chat] = read<{ json: string }>('far', "SELECT json FROM documents WHERE collection = 'sandbox-first-chats' AND id = ?", made[0].id);
        expect(JSON.parse(chat.json)).toMatchObject({ state: 'started' });
    };
    /** A server started again has another port. */
    const reconnect = () => client(here).servers.updateRemoteServer({ server: { id: farId, address: far.url }, updateMask: { paths: ['address'] } });
    /** The first thread, once the other server is known. */
    const connect = async () => {
        await until(async () => {
            const { thread } = await client(here).sandboxes.createSandboxThread({ projectId: project, content: 'Hello', title: 'Connected' });
            expect(thread!.id).toBeTruthy();
        });
    };

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-thread-starts-')));
        const bare = path.join(dir, 'app.git');
        const repo = path.join(dir, 'app');
        git('init', '-q', '--bare', '-b', 'main', bare);
        git('clone', '-q', bare, repo);
        git('-C', repo, 'checkout', '-q', '-b', 'main');
        git('-C', repo, 'commit', '-q', '--allow-empty', '-m', 'one');
        git('-C', repo, 'push', '-q', '-u', 'origin', 'main');
        const config = path.join(dir, 'gitconfig');
        fs.writeFileSync(config, '');
        execFileSync('git', ['config', '--file', config, `url.${bare.replace(/\\/g, '/')}.insteadOf`, URL_APP]);
        env = { GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' };
        for (const name of ['here', 'far']) {
            fs.mkdirSync(path.join(dir, name));
            fs.writeFileSync(path.join(dir, name, 'config.yaml'), 'skills:\n  autoUpdate: false\n  defaultSkills: []\n'
                + 'sandboxes:\n  hostEnabled: true\n  prewarm: false\n  minFreeGb: 0\n  diskWarningMinFreeGb: 1\n');
        }
        [far, here] = await Promise.all([open('far'), open('here')]);
        await client(far).chats.updateQueue({ controls: { paused: true }, updateMask: { paths: ['paused'] } });
        const own = client(here);
        farId = (await own.servers.createRemoteServer({ kind: RemoteServerKind.URL, label: 'Far box', address: far.url })).server!.id;
        project = (await own.projects.createProject({ name: 'P', runServerId: farId })).project!.id;
        const group = path.join(dir, 'here', 'repos', project, 'group.json');
        fs.writeFileSync(group, JSON.stringify({ ...JSON.parse(fs.readFileSync(group, 'utf8')), remoteRepos: [{ url: URL_APP }] }));
    }, 120_000);

    afterAll(async () => {
        await Promise.all([here?.kill(), far?.kill()]);
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it('starts it once, when either server is killed on the way', async () => {
        await connect();
        const [first] = links();
        await startedOnce(first.id, 'Connected');

        // The project's server is killed right after it kept the thread.
        const { thread } = await client(here).sandboxes.createSandboxThread({ projectId: project, content: 'Go on', title: 'Home killed' });
        await here.kill();
        here = await open('here');
        await startedOnce(thread!.id, 'Home killed');

        // The other server is killed while it makes the sandbox.
        const again = await client(here).sandboxes.createSandboxThread({ projectId: project, content: 'Go on', title: 'Host killed' });
        await far.kill();
        far = await open('far');
        await reconnect();
        await until(() => expect(link(again.thread!.id).state).not.toBe('preparing'));
        expect(madeFor('Host killed')).toHaveLength(1);
        const cutOff = link(again.thread!.id);
        // A checkout that was cut off fails, and says why.
        if (cutOff.state === 'failed') {
            expect(cutOff.error).toEqual(expect.stringMatching(/./));
        } else {
            // Killed after it started the message, whose task may have ended by then.
            await startedOnce(cutOff.id, 'Host killed', true);
        }

        // Killed after it queued the first message, and before it kept that it did.
        const { sandboxId } = link(first.id);
        const cutOffAfter = async (...changes: string[]) => {
            await far.kill();
            const db = new NativeDatabase(path.join(dir, 'far', 'processes.db'));
            db.prepare("UPDATE documents SET json = ? WHERE collection = 'sandbox-first-chats' AND id = ?")
                .run(JSON.stringify({ sandboxId, state: 'pending', request: { content: 'Hello', mode: 'autopilot' } }), sandboxId);
            for (const change of changes) {db.prepare(change).run(`first-${sandboxId}`);}
            db.close();
            far = await open('far');
            await until(() => startedOnce(first.id, 'Connected'));
        };
        await cutOffAfter();
        // Killed after it stored the chat, and before it queued it: coc-server stores the queue on its own.
        if (host === 'server') {await cutOffAfter('DELETE FROM queue_tasks WHERE id = ?');}
        await reconnect();
        const { thread: last } = await client(here).sandboxes.createSandboxThread({ projectId: project, content: 'Go on', title: 'Back' });
        await startedOnce(last!.id, 'Back');
    }, 240_000);

    it('says why a thread cannot start, and keeps nothing of it', async () => {
        const before = links();
        await client(far).settings.updateSettings({ scope: { kind: SettingScopeKind.SERVER }, values: { 'sandboxes.hostEnabled': { kind: { case: 'boolValue', value: false } } } });
        await expect(client(here).sandboxes.createSandboxThread({ projectId: project, content: 'Go', title: 'Refused' }))
            .rejects.toMatchObject({ code: Code.PermissionDenied, rawMessage: expect.stringContaining('does not host sandboxes') });
        expect(madeFor('Refused')).toEqual([]);
        expect(links()).toEqual(before);
        await client(far).settings.updateSettings({ scope: { kind: SettingScopeKind.SERVER }, values: { 'sandboxes.hostEnabled': { kind: { case: 'boolValue', value: true } } } });
    }, 60_000);

    it('says that the other server does not answer, and starts the thread when it does', async () => {
        const address = far.url;
        await far.kill();
        const { thread } = await client(here).sandboxes.createSandboxThread({ projectId: project, content: 'Go', title: 'Away' });
        expect(thread!.error || link(thread!.id).error).toMatch(/^Far box has not answered yet, asking again/);
        far = await open('far');
        expect(far.url).not.toBe(address);
        await reconnect();
        await startedOnce(thread!.id, 'Away');
    }, 240_000);
});
