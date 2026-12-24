/**
 * Messages to a chat whose turn runs, on a coc-server without a Node server
 * (`COC_SERVER_WITHOUT_NODE`): what a person or another chat's agent sends joins the turn, once, and
 * comes before the reply it joined; what waits joins an idle agent at once and a long turn later.
 * The CLIs are the fake ones of other tests. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { ChatMode, ChatService, DeliveryMode, ProjectService } from '@plusplusoneplusplus/coc-api';
import { rustFrontUnavailable, type RustFront } from './targets';
import { startWithoutNode } from './without-node';

const why = rustFrontUnavailable();
const REPO = 'ws-running';
const until = <T>(check: () => T | Promise<T>, timeout = 20_000) => vi.waitFor(check, { timeout, interval: 50 });

describe.skipIf(why !== undefined)(`Messages into running turns without Node${why ? ` [skipped: ${why}]` : ''}`, () => {
    let dir: string;
    let front: RustFront;

    const client = <T extends Parameters<typeof createClient>[0]>(service: T) =>
        createClient(service, createConnectTransport({ baseUrl: `${front.url}/rpc`, httpVersion: '1.1' }));
    const sql = (text: string, ...values: string[]) => {
        const database = new NativeDatabase(path.join(dir, 'data/processes.db'));
        try {
            return database.prepare(text).all(...values) as Record<string, unknown>[];
        } finally {
            database.close();
        }
    };
    const words = (id: string) => sql('SELECT role, content FROM conversation_turns WHERE process_id = ? ORDER BY turn_index', id).map(turn => [turn.role, turn.content]);
    const metadata = (id: string) => JSON.parse(String(sql('SELECT metadata FROM processes WHERE id = ?', id)[0].metadata)) as Record<string, unknown>;
    const change = (id: string, fields: object) => sql('UPDATE processes SET metadata = ? WHERE id = ?', JSON.stringify({ ...metadata(id), ...fields }), id);
    const waits = (id: string) => (metadata(id).__pendingMessages ?? []) as { content: string; createdAt: string }[];
    const ended = (id: string) => until(() => expect(sql('SELECT status FROM processes WHERE id = ?', id)[0]?.status).toBe('completed'));
    /** What the agent got, without the requests for a chat's title, which quote it. */
    const log = (provider: string) => {
        const file = path.join(dir, provider === 'claude' ? 'claude.log' : 'cli.log');
        const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n') : [];
        return lines.filter(line => !line.includes('Summarise the following conversation as a short title')).join('\n');
    };
    const send = (chatId: string, text: string, delivery = DeliveryMode.STEER, idempotencyKey = '') =>
        client(ChatService).sendMessage({ chatId, workspaceId: REPO, text, delivery, idempotencyKey });

    /** A chat whose agent has its first message `text`. */
    async function running(provider: string, text = 'please wait') {
        const before = log(provider).length;
        const { chat } = await client(ChatService).createChat({ repoId: REPO, text, mode: ChatMode.ASK, title: 'Runs', model: { provider } });
        await until(() => expect(log(provider).slice(before)).toContain(text));
        return chat!.id;
    }

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-running-')));
        front = await startWithoutNode(dir, REPO);
        await client(ProjectService).createRepo({ id: REPO, rootPath: path.join(dir, 'repo'), name: 'running' });
    }, 120_000);

    afterAll(async () => {
        await front?.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it.each(['copilot', 'claude'])('a message joins the running turn of %s, once', async provider => {
        const id = await running(provider);
        const first = await send(id, 'hurry up', DeliveryMode.STEER, 'once');
        expect(first.delivery).toMatchObject({ processId: id, delivery: 'steered', userTurn: { steered: true, content: 'hurry up' } });
        expect(first.message?.parts).toMatchObject([{ kind: { value: 'hurry up' } }]);
        await ended(id);
        await send(id, 'hurry up', DeliveryMode.STEER, 'once');
        const turns = words(id);
        expect(turns.map(([role]) => role)).toEqual(['user', 'user', 'assistant']);
        expect(turns[1][1]).toBe('hurry up');
        expect(turns[2][1]).toContain('steered: hurry up');
        const { messages } = await client(ChatService).listMessages({ chatId: id, workspaceId: REPO });
        // The reply is shown from where the message came.
        expect(messages.at(-1)!.role).toBe(messages[0].role + 1);
        expect(log(provider).split('hurry up').length - 1).toBe(1);
        expect(waits(id)).toEqual([]);
    }, 60_000);

    it('a message says which posted questions are still open, to the agent only', async () => {
        const id = await running('copilot');
        const asked = { questionId: 'q-1', batchId: 'b-1', index: 0, batchSize: 1, turnIndex: 1, type: 'text', question: 'Which colour?', detached: true };
        change(id, { __pendingAskUser: [asked] });
        await send(id, 'the blue one');
        await ended(id);
        expect(words(id)[1][1]).toBe('the blue one');
        expect(String(words(id)[2][1])).toMatch(/^steered: [^]*Which colour\?[^]*the blue one$/);
    }, 60_000);

    it('a message of another chat joins the turn', async () => {
        const id = await running('claude');
        const { chat } = await client(ChatService).createChat({
            repoId: REPO, mode: ChatMode.AUTOPILOT, title: 'Sends', model: { provider: 'copilot' },
            text: `call tool send_message ${JSON.stringify({ processId: id, content: 'from a friend' })}`,
        });
        await ended(chat!.id);
        expect(String(words(chat!.id)[1][1])).toContain('steered');
        await ended(id);
        expect(words(id).map(([, content]) => content)).toEqual([expect.stringMatching(/please wait$/), 'from a friend', expect.stringContaining('steered: from a friend')]);
    }, 60_000);

    it('a message for later joins an agent that only waits for background work', async () => {
        const id = await running('claude', 'slow background');
        expect((await send(id, 'this in the background', DeliveryMode.QUEUE)).delivery).toMatchObject({ delivery: 'queued' });
        await until(() => expect(words(id).map(([, content]) => content)).toContain('this in the background'));
        expect(waits(id)).toEqual([]);
        // Its answer to that is there soon.
        await new Promise(resolve => setTimeout(resolve, 1000));
        expect((await send(id, 'that too', DeliveryMode.QUEUE)).delivery).toMatchObject({ delivery: 'steered' });
        await ended(id);
        expect(log('claude').split('this in the background').length - 1).toBe(1);
        expect(log('claude').split('that too').length - 1).toBe(1);
    }, 60_000);

    it('a message for later waits behind a turn, but not forever', async () => {
        const id = await running('claude');
        await send(id, 'when you are done', DeliveryMode.QUEUE);
        const [message] = waits(id);
        expect(message.content).toBe('when you are done');
        expect(words(id).filter(([role]) => role === 'user')).toHaveLength(1);
        const long = { ...message, createdAt: new Date(Date.now() - 200_000).toISOString() };
        change(id, { __pendingMessages: [long] });
        await until(() => expect(words(id).map(([, content]) => content)).toContain('when you are done'), 40_000);
        await ended(id);
        expect(waits(id)).toEqual([]);
    }, 80_000);
});
