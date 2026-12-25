/**
 * A chat's row and messages on EventService.Watch (what the phone apps
 * follow), which coc-server follows, are the same directly and through Node:
 * the chat, the messages after a known one, a growing
 * reply, a rewind, a chat that waits in its queue first, and the same again
 * after a reconnect. A Codex turn coc-server writes itself
 * (COC_TURN_OWNER_CODEX=server) is followed from its live turn, and GetChat
 * and UpdateChat put its reply over the stored turns from there too.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import type { JsonValue } from '@bufbuild/protobuf';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GLOBAL_WORKSPACE_ID } from '@plusplusoneplusplus/coc-native';
import { AutomationActionKind, AutomationService, ChatService, ChatView, ProjectService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { CHATS, addChat } from './front-chats';
import { oneAnswer, sameAnswer } from './front-parity';
import { expectLogged, loggedUpdates } from './answer-log';
import { openBoth, until, type Stream, type Transport } from './front-streams';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();
const HEARTBEAT = /"heartbeat":true|^0 5801$/;
/** Past one read of the chat, which is once a second. */
const nextRead = () => new Promise(resolve => setTimeout(resolve, 1_600));

interface Sent { chat?: object; message?: { id: string; parts?: { id: string }[] }; part?: { messageId: string; part: { id: string } }; removedMessageId?: string; ended?: object }

describe.skipIf(why)('a chat\'s messages watched in the Rust front', () => {
    let front: RustFront;
    let store: SqliteProcessStore;
    let dir: string;
    const control = () => path.join(dir, 'port');
    const chats = () => createCocClient(ChatService, createCocTransport({ baseUrl: front.url }));

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-messages-')));
        front = await startRustFront('127.0.0.1', {
            COC_STORE_OWNER_SQLITE: 'server', COC_STORE_OWNER_QUEUE: 'server', COC_STORE_OWNER_AGENT_TOOLS: 'server', COC_SERVICE_OWNER_EVENT_SERVICE: 'server', COC_SERVICE_OWNER_CHAT_SERVICE: 'server', COC_TURN_OWNER_CODEX: 'server', COC_TURN_CONTROL: control(),
            NODE_OPTIONS: `--import=${pathToFileURL(path.join(__dirname, 'turn-control.mjs')).href}`,
        });
        store = new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') });
        for (const [id, chat] of Object.entries(CHATS)) {await addChat(store, id, GLOBAL_WORKSPACE_ID, chat);}
        await until('the turn control', () => fs.existsSync(control()) && fs.readFileSync(control(), 'utf-8') !== '');
    }, 180_000);
    afterAll(async () => {
        store?.close();
        await front?.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    async function turn(...steps: unknown[][]): Promise<void> {
        const res = await fetch(`http://127.0.0.1:${fs.readFileSync(control(), 'utf-8')}`, { method: 'POST', body: JSON.stringify(steps) });
        expect(res.status, await res.text()).toBe(200);
    }
    const events = (stream: Stream) => stream.sent.filter(message => !HEARTBEAT.test(message));
    async function open(transport: Transport, chat: JsonValue): Promise<Stream[]> {
        const streams = await openBoth(front.url, transport, { subscriptions: [{ id: 'm', chat }] });
        await until('both to send the chat', () => streams.every(s => events(s).length > 0));
        return streams;
    }
    const same = ([ours, node]: Stream[], what: string) => expect(events(ours), what).toEqual(events(node));

    /** What a client shows after all of a stream's events. */
    function shown(stream: Stream) {
        let chat: object | undefined;
        const messages = new Map<string, NonNullable<Sent['message']>>();
        for (const sent of events(stream).map(message => JSON.parse(message.replace(/^\d /, '')) as Sent)) {
            chat = sent.chat ?? chat;
            if (sent.message) {messages.set(sent.message.id, sent.message);}
            if (sent.removedMessageId) {messages.delete(sent.removedMessageId);}
            if (sent.part) {
                const { messageId, part } = sent.part;
                const parts = messages.get(messageId)?.parts ?? [];
                messages.set(messageId, { ...messages.get(messageId)!, parts: [...parts.filter(p => p.id !== part.id), part] });
            }
        }
        return { chat, messages: [...messages.values()] };
    }

    it('sends the same for every stored chat, and for one that is not there', async () => {
        const log = new Map<string, string[]>();
        await Promise.all([...Object.keys(CHATS), 'nowhere'].map(async chatId => {
            const streams = await open('json', { chatId, afterMessageId: 'none', toolOutputMaxBytes: 5, keepToolNames: ['Bash'], omitAttachmentData: true });
            await nextRead();
            same(streams, chatId);
            log.set(chatId, loggedUpdates(events(streams[0])));
            streams.forEach(s => s.close());
        }));
        expectLogged(Object.fromEntries([...log].sort(([a], [b]) => a < b ? -1 : 1)));
        expect(front.log()).toContain('first chat messages followed here');
        const streams = await open('json', { chatId: 'plan', afterMessageId: 't0' });
        await nextRead();
        same(streams, 'after a message');
        streams.forEach(s => s.close());
    }, 60_000);

    it.concurrent.each<Transport>(['json', 'proto', 'gzip', 'socket'])('sends the same reply as it grows, also after a reconnect (%s)', async transport => {
        const id = await addChat(store, `growing-${transport}`, GLOBAL_WORKSPACE_ID, { status: 'running' });
        await turn(['start', id], ['say', id, 'First'], ['store', id]);
        for (const round of ['first', 'reconnected']) {
            const streams = await open(transport, { chatId: id, afterMessageId: 't0' });
            const change = async (what: string, ...steps: unknown[][]) => {
                await nextRead();
                const before = streams.map(s => events(s).length);
                await turn(...steps);
                await until(`${round}: ${what}`, () => streams.every((s, i) => events(s).length > before[i]));
                await nextRead();
                same(streams, `${round}: ${what}`);
            };
            await change('more text', ['say', id, ` ${round}`]);
            await change('a tool call', ['tool', id, { id: `call-${round}`, name: 'Bash', args: { command: 'ls', 1: 'one' }, result: 'a\nb' }]);
            await change('text after it', ['say', id, 'After']);
            streams.forEach(s => s.close());
        }
    }, 90_000);

    it('ends the reply, takes rewound messages away and ends with the chat', async () => {
        const id = await addChat(store, 'ending', GLOBAL_WORKSPACE_ID, { status: 'running' });
        await turn(['start', id], ['say', id, 'So'], ['store', id]);
        const streams = await open('json', { chatId: id, afterMessageId: 'none' });
        await Promise.all(Array.from({ length: 40 }, async (_, i) => {
            await new Promise(resolve => setTimeout(resolve, i * 20));
            await turn(['say', id, ` w${i}`]);
        }));
        // GetChat answers here too while the reply streams.
        const chat = await chats().getChat({ id, view: ChatView.LIGHT });
        expect(chat.chat?.id).toBe(id);
        await turn(['finish', id, 'completed']);
        await nextRead();
        await nextRead();
        const [ours, node] = streams.map(shown);
        expect(ours).toEqual(node);
        expect(JSON.stringify(ours.messages.at(-1))).toMatch(/So w0 .*w39/);
        await store.truncateConversationTurns(id, 1);
        await until('the rewind', () => streams.every(s => events(s).some(message => message.includes('"removedMessageId":"t1"'))));
        await nextRead();
        expect(shown(streams[0])).toEqual(shown(streams[1]));
        await store.removeProcess(id);
        await until('the end', () => streams.every(s => events(s).some(message => message.includes('"ended"'))));
        expect(events(streams[0]).at(-1)).toBe(events(streams[1]).at(-1));
        streams.forEach(s => s.close());
    }, 60_000);

    it('sends the same for a turn coc-server writes itself, and reads its reply there for GetChat and UpdateChat', async () => {
        const id = await addChat(store, 'written', GLOBAL_WORKSPACE_ID, { status: 'running' });
        await turn(['codex', id, 'files wait']);
        const streams = await open('json', { chatId: id, afterMessageId: 'none' });
        // coc-server stores the reply's row before its first read, Node a moment later: what the client shows is the same.
        const getChat = () => sameAnswer(front.url, 'getChat', { id });
        await nextRead();
        expect(shown(streams[0]), 'the reply before its text').toEqual(shown(streams[1]));
        // Its checklist comes from the reply's plan.
        expect(JSON.stringify(await getChat())).toContain('write a.txt');
        const before = streams.map(s => events(s).length);
        await turn(['steer', id, 'go left']);
        await until('the reply\'s text', () => streams.every((s, i) => events(s).slice(before[i]).some(message => message.includes('steered: go left'))));
        await nextRead();
        expect(shown(streams[0]), 'the reply with its text').toEqual(shown(streams[1]));
        await getChat();
        // Node renames it; coc-server then answers with the same chat, the reply put over it.
        const rename = { chat: { id, title: 'Written' }, updateMask: 'title' };
        const [node, ours] = [await oneAnswer(front.url, 'updateChat', rename, true), await oneAnswer(front.url, 'updateChat', rename)];
        expect(ours.byFront).toBe(true);
        expect(ours).toMatchObject({ status: 200, body: node.body });
        await turn(['finish', id, 'completed']);
        await nextRead();
        await nextRead();
        expect(shown(streams[0]), 'the end of the reply').toEqual(shown(streams[1]));
        expect(shown(streams[0]).chat).toMatchObject({ state: 'CHAT_STATE_IDLE' });
        await getChat();
        expect(front.log()).not.toContain('could not write');
        streams.forEach(s => s.close());
    }, 60_000);

    it('shows a chat that waits in its queue, then follows it', async () => {
        const repoId = 'ws-waiting';
        await createCocClient(ProjectService, createCocTransport({ baseUrl: front.url })).createRepo({ id: repoId, rootPath: dir, name: 'waiting' });
        const pause = (paused: boolean) => chats().updateQueue({ repoId, controls: { paused }, updateMask: { paths: ['paused'] } });
        await pause(true);
        const automations = createCocClient(AutomationService, createCocTransport({ baseUrl: front.url }));
        const { automation } = await automations.createAutomation({ repoId, automation: { name: 'later', action: { kind: AutomationActionKind.SCRIPT, prompt: `"${process.execPath}" -e "console.log(1)"` } } });
        void automations.runAutomation({ id: automation!.id }).catch(() => undefined);
        let task: string | undefined;
        for (const end = Date.now() + 15_000; !task && Date.now() < end;) {
            const item = (await chats().getQueue({ repoId })).queue?.queued[0]?.kind;
            task = item?.case === 'task' ? item.value.id : undefined;
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        const streams = await open('json', { chatId: `queue_${task}` });
        same(streams, 'the waiting chat');
        expect(events(streams[0])[0]).toContain('"queue"');
        await pause(false);
        await until('the chat to end', () => streams.every(s => /CHAT_STATE_(IDLE|DONE)/.test(events(s).at(-1)!)));
        await nextRead();
        expect(shown(streams[0]).chat).toEqual(shown(streams[1]).chat);
        streams.forEach(s => s.close());
    }, 60_000);

    it.each([true, false])('watches a stopped chat created by Node=%s with a queued follow-up', async node => {
        const repoId = node ? 'ws-watch-node-waiting' : 'ws-watch-rust-waiting';
        const rootPath = path.join(dir, repoId);
        fs.mkdirSync(rootPath);
        await createCocClient(ProjectService, createCocTransport({ baseUrl: front.url })).createRepo({ id: repoId, rootPath, name: repoId });
        await chats().updateQueue({ repoId, controls: { paused: true }, updateMask: { paths: ['paused'] } });
        const created = await oneAnswer(front.url, 'createChat', { repoId, text: 'First waiting message', mode: 'CHAT_MODE_ASK' }, node);
        expect(created).toMatchObject({ status: 200, byFront: !node });
        const id = (created.body as { chat: { id: string } }).chat.id;
        const sent = await chats().sendMessage({ chatId: id, text: 'Second waiting message' });
        expect(sent.delivery?.delivery).toBe('queued');
        const streams = await open('json', { chatId: id, afterMessageId: 'none' });
        await until('both streams to show the first message', () => streams.every(s => events(s).some(event => event.includes('First waiting message'))));
        await nextRead();
        same(streams, 'queued chat and first message');
        expect(shown(streams[0]).messages).toHaveLength(1);
        expect(JSON.stringify(shown(streams[0]).chat)).toContain('Second waiting message');
        streams.forEach(s => s.close());

        const activity = await openBoth(front.url, 'json', { subscriptions: [{ id: 'm', chat: { chatId: id, activity: true } }] });
        await until('both activity snapshots', () => activity.every(s => events(s).some(event => event.includes('conversation-snapshot'))));
        expect(events(activity[0])).toEqual(events(activity[1]));
        expect(events(activity[0]).join()).toContain('First waiting message');
        activity.forEach(s => s.close());
    }, 60_000);
});
