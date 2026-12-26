/**
 * Project notifications on EventService.Watch, which coc-server makes of the
 * chats' changes, follow each project's switches and are the same through Node.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCocClient, createCocTransport, ProjectService } from '@plusplusoneplusplus/coc-api';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { mutateRepoGroup } from '../../src/server/workspaces/repo-group-workspace';
import { addChat } from './front-chats';
import { openBoth, until, type Stream, type Transport } from './front-streams';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();

describe.skipIf(why)('project notifications in the Rust front', () => {
    let front: RustFront;
    let store: SqliteProcessStore;
    let control: string;

    beforeAll(async () => {
        control = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-turns-')), 'port');
        front = await startRustFront('127.0.0.1', {
            COC_STORE_OWNER_SQLITE: 'server', COC_SERVICE_OWNER_EVENT_SERVICE: 'server', COC_TURN_CONTROL: control,
            NODE_OPTIONS: `--import=${pathToFileURL(path.join(__dirname, 'turn-control.mjs')).href}`,
        });
        store = new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') });
        await until('the turn control', () => fs.existsSync(control) && fs.readFileSync(control, 'utf-8') !== '');
    }, 180_000);
    afterAll(async () => {
        store?.close();
        await front?.close();
        fs.rmSync(path.dirname(control), { recursive: true, force: true });
    });

    async function turn(...steps: unknown[][]): Promise<void> {
        const res = await fetch(`http://127.0.0.1:${fs.readFileSync(control, 'utf-8')}`, { method: 'POST', body: JSON.stringify(steps) });
        expect(res.status, await res.text()).toBe(200);
    }
    /** The notifications sent, without their time: each server stamps its own. */
    const told = (stream: Stream) => stream.sent.filter(message => message.includes('"notification"'))
        .map(message => message.replace(/"at":"[^"]+"/, '"at":""'));

    it.each<[Transport, object | undefined]>([['json', undefined], ['socket', { threads: true }], ['gzip', { needsInput: false }]])('sends the same (%s, switches %j)', async (transport, notifications) => {
        const { project } = await createCocClient(ProjectService, createCocTransport({ baseUrl: front.url })).createProject({ name: `P "${transport}"` });
        const [main, thread, other] = ['main', 'thread', 'other'].map(id => `${id}-${transport}`);
        await mutateRepoGroup(front.dataDir, project!.id, file => ({ ...file, orchestratorProcessId: main, notifications }));
        for (const id of [main, thread]) {await addChat(store, id, project!.id, { status: 'running' });}
        await addChat(store, other, 'elsewhere', { status: 'running' });

        const streams = await openBoth(front.url, transport, { subscriptions: [{ id: 'n', notifications: {} }] });
        await until('both to listen', () => streams.every(s => s.sent.length > 0));
        await new Promise(resolve => setTimeout(resolve, 300));
        const ask = { batchId: 'b', questionId: 'q', question: 'Which branch?', type: 'text' };
        const decision = { id: 'dec_1', question: 'Keep SQLite?', options: [], recommended: 0, state: 'open', createdAt: '', kind: 'not-authorized' };
        for (const [id, changes] of [
            [main, { title: 'Main' }], [thread, { customTitle: 'Zoë\'s <thread>' }], [other, {}],
            [thread, { pendingAskUser: [ask] }],
            [thread, { pendingAskUser: [], decisions: [decision] }],
            [thread, { status: 'failed', error: 'Usage limit reached\nat 5' }],
            [thread, { status: 'running' }], [thread, { status: 'completed', result: '# Done\n\nAll **good**' }],
            [other, { status: 'completed', result: 'not told' }],
            [main, { status: 'completed', result: `Opened PR 12. ${'long '.repeat(60)}` }],
        ] as const) {
            await turn(['update', id, changes]);
            // Each is read back from the database, so let it be told first.
            await until(`${id}: ${JSON.stringify(changes)}`, () => told(streams[0]).length === told(streams[1]).length);
            await new Promise(resolve => setTimeout(resolve, 150));
        }
        const [ours, node] = streams.map(told);
        expect(ours).toEqual(node);
        const heard = ours.map(message => (JSON.parse(message.slice(message.indexOf('{'))) as { notification: Record<'chatId' | 'kind' | 'title' | 'body', string> }).notification)
            .map(({ chatId, kind, title, body }) => [chatId, kind, title, body]);
        const title = 'Zoë\'s <thread>';
        const asked = [[thread, 'needs_input', title, 'Which branch?'], [thread, 'needs_input', title, 'Keep SQLite?'], [thread, 'needs_input', title, 'Usage limit reached']];
        expect(heard.slice(0, -1)).toEqual(notifications === undefined ? asked : 'threads' in notifications ? [...asked, [thread, 'thread', title, '# Done']] : []);
        expect(heard.at(-1)).toEqual([main, 'project_chat', 'Main', expect.stringMatching(/^Opened PR 12\. long /)]);
        expect(front.log()).toContain('first project notification made here');
        streams.forEach(s => s.close());
    }, 60_000);
});
