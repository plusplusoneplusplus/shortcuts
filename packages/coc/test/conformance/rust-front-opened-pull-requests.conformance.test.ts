/**
 * With `COC_STORE_OWNER_PR_WATCHES=server` coc-server binds the pull requests
 * a chat opened to it when a turn ends, and gives a project's thread a watch on
 * each, once. Node does so only after a chat's first turn. Some servers are
 * killed on the way. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-web';
import { AutomationService, ChatService, ProjectService } from '@plusplusoneplusplus/coc-api';
import { SqliteProcessStore, type AIProcess } from '@plusplusoneplusplus/forge';
import { TriggerStore } from '../../src/server/triggers/trigger-store';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();
const WATCHES = { COC_STORE_OWNER_PR_WATCHES: 'server' };
const ALL = { ...WATCHES, COC_STORE_OWNER_QUEUE: 'server', COC_STORE_OWNER_CHAT_DELIVERY: 'server' };
const ORIGIN = 'gh_acme_app';
/** The first row of a task that has begun, and of a watch. */
const BEGUN = "SELECT 1 FROM queue_tasks WHERE started_at IS NOT NULL";
const WATCHED = 'SELECT 1 FROM triggers';

describe.skipIf(why !== undefined)(`Rust front opened pull requests${why ? ` [skipped: ${why}]` : ''}`, () => {
    const cleanups: (() => Promise<void> | void)[] = [];
    afterAll(async () => {
        for (const cleanup of cleanups.reverse()) {await cleanup();}
    }, 60_000);

    /**
     * End a turn of a project's chat whose agent opened a pull request before.
     * No agent is signed in here, so the turn fails; it is looked at all the same.
     */
    async function setUp(owners: Record<string, string>) {
        const dataDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-opened-')));
        cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
        fs.writeFileSync(path.join(dataDir, 'config.yaml'), 'skills:\n  autoUpdate: false\n  defaultSkills: []\n');
        const root = path.join(dataDir, 'app');
        fs.mkdirSync(root);
        const serve = () => startRustFront('127.0.0.1', { COC_STORE_OWNER_SQLITE: 'server', ...owners }, false, dataDir);
        let front: RustFront = await serve();
        cleanups.push(() => front.close());
        const transport = () => createConnectTransport({ baseUrl: `${front.url}/rpc` });
        const projects = createClient(ProjectService, transport());
        await projects.createRepo({ id: 'app', rootPath: root, name: 'app' });
        const { id: projectId } = (await projects.createProject({ name: 'Thread', repoIds: ['app'] })).project!;
        const store = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
        cleanups.push(() => store.close());
        await store.updateWorkspace('app', { remoteUrl: 'https://github.com/acme/app.git' });
        const at = new Date();
        const toolCall = { id: 't1', name: 'bash', args: { command: 'gh pr create --fill' }, result: 'https://github.com/acme/app/pull/7', status: 'completed', startTime: at };
        await store.addProcess({
            id: 'thread', type: 'chat', status: 'completed', promptPreview: 'x', fullPrompt: 'x', startTime: at, metadata: { type: 'chat', workspaceId: projectId, provider: 'claude' },
            conversationTurns: [
                { role: 'user', turnIndex: 0, timestamp: at, content: 'open it', timeline: [] },
                { role: 'assistant', turnIndex: 1, timestamp: at, content: 'Opened', timeline: [{ type: 'tool-complete', timestamp: at, toolCall }] },
            ],
        } as unknown as AIProcess);

        const db = store.getDatabase();
        const turns = async () => ((await store.getProcess('thread'))?.conversationTurns ?? []).filter(turn => turn.role === 'assistant' && !turn.streaming).length;
        return {
            row: (sql: string) => db.prepare(sql).get(),
            say: (text: string) => createClient(ChatService, transport()).sendMessage({ chatId: 'thread', text }),
            async restart() {
                await front.kill();
                front = await serve();
            },
            async turnOff() {
                const automations = createClient(AutomationService, transport());
                const { automations: listed } = await automations.listAutomations({ repoId: projectId, includeChats: true });
                for (const { id } of listed) {await automations.deleteAutomation({ id });}
            },
            /** Once no turn runs any more. */
            async ended(count: number) {
                await vi.waitFor(async () => {
                    expect(await turns()).toBeGreaterThanOrEqual(count);
                    expect(db.prepare("SELECT count(*) AS n FROM queue_tasks WHERE status IN ('queued', 'running')").get()).toEqual({ n: 0 });
                }, { timeout: 60_000, interval: 50 });
                return {
                    bound: db.prepare('SELECT workspace_id AS origin, pr_id AS pr, task_id AS chat FROM pull_request_chat_bindings').all(),
                    watches: new TriggerStore(db).getAll().map(({ processId, status, event }) => ({ processId, status, event: { originId: event.originId, prId: event.prId, repairScope: (event as { repairScope?: string }).repairScope } })),
                };
            },
        };
    }

    const BOUND = [{ origin: ORIGIN, pr: '7', chat: 'thread' }];
    const ONCE = { bound: BOUND, watches: [{ processId: 'thread', status: 'active', event: { originId: ORIGIN, prId: '7', repairScope: 'ci-and-conflicts' } }] };

    it('watches it once, and not again after it was turned off', async () => {
        const run = async (owners: Record<string, string>) => {
            const host = await setUp(owners);
            await host.say('go on');
            const first = await host.ended(2);
            await host.say('and on');
            const second = await host.ended(3);
            await host.turnOff();
            await host.say('once more');
            return { first, second, off: await host.ended(4) };
        };
        const results = await Promise.all([WATCHES, ALL].map(run));
        for (const result of results) {expect(result).toEqual({ first: ONCE, second: ONCE, off: { bound: BOUND, watches: [] } });}
    }, 180_000);

    it.each([
        { cutOff: 'while the turn runs', kill: BEGUN },
        { cutOff: 'once the watch is made', kill: WATCHED },
    ])('watches it once when the servers are killed $cutOff', async ({ kill }) => {
        const run = async (owners: Record<string, string>) => {
            const host = await setUp(owners);
            await host.say('go on');
            await vi.waitFor(() => expect(host.row(kill)).toBeDefined(), { timeout: 60_000, interval: 1 });
            await host.restart();
            await host.say('and on');
            return host.ended(2);
        };
        expect(await Promise.all([WATCHES, ALL].map(run))).toEqual([ONCE, ONCE]);
    }, 180_000);
});
