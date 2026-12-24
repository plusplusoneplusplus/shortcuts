/**
 * The task queue with coc-server deciding what starts
 * (`COC_STORE_OWNER_QUEUE=server`), and the same with Node doing it: every task runs once and in order, is
 * stored before a call that changed it answers, and survives coc-server being killed. The
 * tasks are scripts that write down when they start and end.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { AutomationActionKind, AutomationService, ChatService, ProjectService } from '@plusplusoneplusplus/coc-api';
import { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();
const REPO = 'ws-queue';

describe.skipIf(why !== undefined).each(['server', 'node'])(`Rust front task queue, owner %s${why ? ` [skipped: ${why}]` : ''}`, owner => {
    const ENV = { COC_STORE_OWNER_SQLITE: 'server', COC_STORE_OWNER_QUEUE: owner };
    let front: RustFront;
    let root: string;
    let log: string;

    const client = <T extends Parameters<typeof createClient>[0]>(service: T) =>
        createClient(service, createConnectTransport({ baseUrl: `${front.url}/rpc`, httpVersion: '1.1' }));

    beforeAll(async () => {
        root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-queue-')));
        log = path.join(root, 'log.txt');
        fs.writeFileSync(path.join(root, 'task.js'), [
            'const [, , log, name, ms] = process.argv;',
            "const say = what => require('fs').appendFileSync(log, `${what} ${name}\\n`);",
            "say('start');",
            "setTimeout(() => say('end'), Number(ms));",
        ].join('\n'));
        front = await startRustFront('127.0.0.1', ENV);
        await client(ProjectService).createRepo({ id: REPO, rootPath: root, name: 'queue' });
    }, 180_000);
    afterAll(async () => {
        await front?.close();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    const said = (): string[] => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];

    /** How many stored tasks have each status, read as another process sees them. */
    function stored(): Record<string, number> {
        const db = new NativeDatabase(path.join(front.dataDir, 'processes.db'));
        try {
            const rows = db.prepare("SELECT status, COUNT(*) AS n FROM queue_tasks WHERE repo_id = ? GROUP BY status").all(REPO) as { status: string; n: number }[];
            return Object.fromEntries(rows.map(({ status, n }) => [status, Number(n)]));
        } finally {
            db.close();
        }
    }

    const until = (check: () => void) => vi.waitFor(check, { timeout: 30_000, interval: 50 });
    const countQueued = () => stored().queued ?? 0;

    async function queueScript(name: string, ms: number): Promise<void> {
        const before = countQueued();
        const automations = client(AutomationService);
        const { automation } = await automations.createAutomation({ repoId: REPO, automation: {
            name, action: { kind: AutomationActionKind.SCRIPT, prompt: `"${process.execPath}" task.js "${log}" ${name} ${ms}` },
        } });
        // Answers when the script has ended.
        void automations.runAutomation({ id: automation!.id }).catch(() => undefined);
        await until(() => expect(countQueued()).toBe(before + 1));
    }

    const pause = (paused: boolean) => client(ChatService).updateQueue({ repoId: REPO, controls: { paused }, updateMask: { paths: ['paused'] } });

    it('runs each task once, in order', async () => {
        await pause(true);
        for (const name of ['a', 'b', 'c', 'd']) {await queueScript(name, 100);}
        await new Promise(resolve => setTimeout(resolve, 500));
        expect(said()).toEqual([]);
        await pause(false);
        await until(() => expect(stored()).toEqual({ completed: 4 }));
        // Scripts of one repo run one at a time.
        expect(said()).toEqual(['a', 'b', 'c', 'd'].flatMap(name => [`start ${name}`, `end ${name}`]));
        const { queue } = await client(ChatService).getQueue({ repoId: REPO, statsOnly: true });
        expect(queue!.stats).toMatchObject({ queued: 0, running: 0, completed: 4, failed: 0 });
    }, 60_000);

    it('acts on a pause marker when it is reached', async () => {
        fs.rmSync(log);
        await pause(true);
        await queueScript('before', 10);
        await queueScript('after', 10);
        await client(ChatService).updateQueue({ repoId: REPO, addPauseMarker: { afterIndex: 0 } });
        // Stored before the call answered.
        expect(countQueued()).toBe(3);
        await pause(false);
        await until(() => expect(stored()).toEqual({ completed: 5, queued: 1 }));
        await new Promise(resolve => setTimeout(resolve, 500));
        expect(said()).toEqual(['start before', 'end before']);
        const { queue } = await client(ChatService).getQueue({ repoId: REPO, statsOnly: true });
        expect(queue!.stats).toMatchObject({ queued: 1, paused: true });
        await pause(false);
        await until(() => expect(said()).toHaveLength(4));
        await until(() => expect(stored()).toEqual({ completed: 6 }));
    }, 60_000);

    it('loses and repeats nothing when coc-server is killed', async () => {
        fs.rmSync(log);
        await pause(true);
        await queueScript('long', 4_000);
        await queueScript('next', 10);
        await queueScript('last', 10);
        await pause(false);
        await until(() => expect(said()).toEqual(['start long']));
        // It was stored as running before it did anything.
        expect(stored()).toMatchObject({ running: 1, queued: 2 });
        await front.kill();
        expect(stored()).toMatchObject({ running: 1, queued: 2 });

        front = await startRustFront('127.0.0.1', ENV, false, front.dataDir);
        await until(() => expect(said().filter(line => !line.endsWith('long'))).toEqual(['start next', 'end next', 'start last', 'end last']));
        // A script that was cut off is not run again.
        expect(said().filter(line => line === 'start long')).toHaveLength(1);
        await until(() => expect(stored()).toEqual({ completed: 2 }));
    }, 120_000);

    it('runs nothing twice and loses nothing, whenever coc-server is killed', async () => {
        fs.rmSync(log);
        const names = Array.from({ length: 16 }, (_, i) => `t${String(i).padStart(2, '0')}`);
        await pause(true);
        for (const name of names) {await queueScript(name, 60);}
        await pause(false);
        // The names of the tasks that are stored as running when it dies.
        const cutOff: string[] = [];
        for (const delay of [0, 15, 40, 65, 90, 115]) {
            const before = said().length;
            await until(() => expect(said().length).toBeGreaterThan(before));
            await new Promise(resolve => setTimeout(resolve, delay));
            await front.kill();
            const db = new NativeDatabase(path.join(front.dataDir, 'processes.db'));
            const running = db.prepare("SELECT payload FROM queue_tasks WHERE repo_id = ? AND status = 'running'").all(REPO) as { payload: string }[];
            db.close();
            expect(running.length).toBeLessThan(2);
            cutOff.push(...running.map(({ payload }) => / (t\d\d) /.exec(payload)![1]));
            front = await startRustFront('127.0.0.1', ENV, false, front.dataDir);
        }
        await until(() => expect(Object.keys(stored())).toEqual(['completed']));
        const whole = names.filter(name => !cutOff.includes(name));
        expect(said().filter(line => whole.some(name => line.endsWith(name)))).toEqual(whole.flatMap(name => [`start ${name}`, `end ${name}`]));
        for (const name of cutOff) {expect(said().filter(line => line === `start ${name}`).length).toBeLessThan(2);}
    }, 240_000);

    it('runs a cut-off task again as the same task when told to, also when killed while it is put back', async () => {
        await front.close();
        fs.rmSync(log, { force: true });
        front = await startRustFront('127.0.0.1', ENV, false, undefined, ['queue:', '  restartPolicy: requeue']);
        await client(ProjectService).createRepo({ id: REPO, rootPath: root, name: 'queue' });
        await pause(true);
        await queueScript('again', 3_000);
        await queueScript('after', 10);
        const tasks = () => {
            const db = new NativeDatabase(path.join(front.dataDir, 'processes.db'));
            try {
                return (db.prepare("SELECT id, payload FROM queue_tasks WHERE repo_id = ? AND status IN ('queued', 'running')").all(REPO) as { id: string; payload: string }[])
                    .map(({ id, payload }) => `${/ (again|after) /.exec(payload)![1]} ${id}`).sort();
            } finally {
                db.close();
            }
        };
        const both = tasks();
        expect(both).toHaveLength(2);
        await pause(false);
        await until(() => expect(said()).toEqual(['start again']));
        for (const delay of [0, 30, 120]) {
            await front.kill();
            expect(tasks()).toEqual(both);
            front = await startRustFront('127.0.0.1', ENV, false, front.dataDir);
            await new Promise(resolve => setTimeout(resolve, delay));
        }
        await until(() => expect(stored()).toEqual({ completed: 2 }));
        expect(said().slice(-3)).toEqual(['end again', 'start after', 'end after']);
        // The chat of the cut-off run is the one that ends well.
        const db = new NativeDatabase(path.join(front.dataDir, 'processes.db'));
        const chats = db.prepare("SELECT status FROM processes WHERE id LIKE 'queue_%'").all() as { status: string }[];
        db.close();
        expect(chats.map(({ status }) => status)).toEqual(['completed', 'completed']);
    }, 240_000);
});
