/**
 * Compacting and rewinding chats on a coc-server without a Node server (`COC_SERVER_WITHOUT_NODE`).
 * `rust-front-chat-turns` and `rust-front-queue-calls` compare the same calls with Node's. The CLIs
 * are the fake ones of other tests. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Code, createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { ChatMode, ChatService, ChatState, CompactState, DeliveryMode, ProjectService } from '@plusplusoneplusplus/coc-api';
import { rustFrontUnavailable, type RustFront } from './targets';
import { startWithoutNode } from './without-node';

const why = rustFrontUnavailable();
const REPO = 'ws-histories';
const CLAUDE_SESSION = '11111111-1111-4111-8111-111111111111';
const until = <T>(check: () => T | Promise<T>, timeout = 20_000) => vi.waitFor(check, { timeout, interval: 50 });

describe.skipIf(why !== undefined)(`Shorter chats without Node${why ? ` [skipped: ${why}]` : ''}`, () => {
    let dir: string;
    let front: RustFront;

    const client = <T extends Parameters<typeof createClient>[0]>(service: T) =>
        createClient(service, createConnectTransport({ baseUrl: `${front.url}/rpc`, httpVersion: '1.1' }));
    const chats = () => client(ChatService);
    const sql = (text: string, ...values: string[]) => {
        const database = new NativeDatabase(path.join(dir, 'data/processes.db'));
        try {
            return database.prepare(text).all(...values) as Record<string, unknown>[];
        } finally {
            database.close();
        }
    };
    const words = (id: string) => sql('SELECT content FROM conversation_turns WHERE process_id = ? ORDER BY turn_index', id).map(turn => String(turn.content));
    const metadata = (id: string) => JSON.parse(String(sql('SELECT metadata FROM processes WHERE id = ?', id)[0].metadata)) as Record<string, Record<string, unknown>>;
    const status = (id: string) => sql('SELECT status FROM processes WHERE id = ?', id)[0]?.status;
    const ended = (id: string) => until(() => expect(status(id)).toBe('completed'));
    const log = () => fs.existsSync(path.join(dir, 'cli.log')) ? fs.readFileSync(path.join(dir, 'cli.log'), 'utf8') : '';
    const create = async (text: string, provider = 'copilot') => (await chats().createChat({ repoId: REPO, text, mode: ChatMode.ASK, title: 'Mine', model: { provider } })).chat!.id;
    async function talked(provider = 'copilot') {
        const id = await create('hello', provider);
        await ended(id);
        return id;
    }
    async function running() {
        const before = log().length;
        const id = await create('please wait');
        await until(() => expect(log().slice(before)).toContain('please wait",'));
        return id;
    }
    const goOn = (chatId: string) => chats().sendMessage({ chatId, text: 'go on', delivery: DeliveryMode.STEER });
    /** A chat whose turn takes a few seconds. */
    async function works() {
        const id = await create('use the context');
        await until(() => expect(status(id)).toBe('running'));
        return id;
    }
    const eventOf = (id: string, event: string) => sql('UPDATE conversation_turns SET sdk_event_id = ? WHERE process_id = ? AND turn_index = 0', event, id);

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-histories-')));
        front = await startWithoutNode(dir, REPO);
        await client(ProjectService).createRepo({ id: REPO, rootPath: path.join(dir, 'repo'), name: 'histories' });
    }, 120_000);

    afterAll(async () => {
        await front?.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it.each(['copilot', 'claude'])('compacts an idle %s chat at once', async provider => {
        const id = await talked(provider);
        const done = await chats().compactChat({ chatId: id, instructions: 'keep the names' });
        expect(done.state).toBe(CompactState.COMPLETED);
        expect(done.tokensRemoved).toBeGreaterThan(0n);
        expect(words(id).at(-1)).toContain('Context compacted — removed ');
        expect(metadata(id).compaction).toMatchObject({ state: 'completed', customInstructions: 'keep the names', summary: 'They said hello.' });
        expect(done.chat?.state).not.toBe(ChatState.WORKING);

        await expect(chats().compactChat({ chatId: id, instructions: 'fail' })).rejects.toThrow('Failed to compact SDK session: ');
        expect([status(id), metadata(id).compaction.state, words(id).length]).toEqual(['completed', 'failed', 3]);
    }, 60_000);

    it('compacts a busy chat after its turn, once', async () => {
        const id = await works();
        expect((await chats().compactChat({ chatId: id })).state).toBe(CompactState.QUEUED);
        const { taskId } = metadata(id).compaction;
        expect((await chats().compactChat({ chatId: id })).state).toBe(CompactState.QUEUED);
        expect(metadata(id).compaction).toMatchObject({ state: 'queued', taskId });
        await until(() => expect(metadata(id).compaction).toMatchObject({ state: 'completed', taskId }));
        await ended(id);
        expect(words(id).filter(text => text.startsWith('Context compacted'))).toHaveLength(1);
        expect(words(id).at(-1)).toContain('Context compacted');
    }, 60_000);

    it('takes a queued compaction back, by itself or with its chat', async () => {
        const id = await running();
        await chats().compactChat({ chatId: id });
        expect((await chats().compactChat({ chatId: id, cancel: true })).state).toBe(CompactState.CANCELLED);
        expect(metadata(id).compaction).toMatchObject({ state: 'cancelled', completedAt: expect.any(String) });
        await expect(chats().compactChat({ chatId: id, cancel: true })).rejects.toMatchObject({ rawMessage: 'Compaction is no longer queued.' });

        await chats().compactChat({ chatId: id });
        await chats().stopChat({ id });
        await until(() => expect(metadata(id).compaction.state).toBe('cancelled'));
        expect(status(id)).toBe('cancelled');
        expect(words(id).join()).not.toContain('Context compacted');
        await expect(chats().compactChat({ chatId: 'unknown' })).rejects.toMatchObject({ code: Code.NotFound });
    }, 60_000);

    it('compacts a chat that got too long by itself', async () => {
        const id = await works();
        await chats().updateChat({ chat: { id, autoCompact: { enabled: true, thresholdTokens: 5n } }, updateMask: { paths: ['auto_compact'] } });
        await until(() => expect(metadata(id)).toMatchObject({ compaction: { state: 'completed' } }));
        const { taskId } = metadata(id).compaction;
        await until(() => expect(metadata(id).autoCompact).toMatchObject({ taskId, lastOutcome: expect.anything() }));
        expect(words(id).at(-1)).toContain('Context compacted');
    }, 60_000);

    it('goes back to a message of a Copilot chat', async () => {
        const id = await talked();
        eventOf(id, 'gone');
        await expect(chats().deleteMessage({ chatId: id, messageId: 't0' })).rejects.toThrow('Failed to rewind SDK session: Event not found: gone');
        expect([status(id), words(id).length, metadata(id).rewind]).toEqual(['completed', 2, undefined]);
        await expect(chats().deleteMessage({ chatId: id, messageId: 't1' })).rejects.toThrow('Only user turns can be rewound to.');

        eventOf(id, 'e-7');
        const back = await chats().deleteMessage({ chatId: id, messageId: 't0' });
        expect(back).toMatchObject({ text: 'hello', messagesRemoved: 2 });
        expect(log()).toContain('"eventId":"e-7"');
        expect([status(id), words(id), metadata(id).rewind]).toEqual(['completed', [], undefined]);

        const busy = await running();
        await expect(chats().deleteMessage({ chatId: busy, messageId: 't0' })).rejects.toThrow('Conversation must be idle');
        await chats().stopChat({ id: busy });
    }, 60_000);

    it('goes back to a message of a Claude chat, in a session of its own', async () => {
        const id = await talked('claude');
        const sessions = path.join(dir, 'home/.claude/projects/repo');
        fs.mkdirSync(sessions, { recursive: true });
        fs.writeFileSync(path.join(sessions, `${CLAUDE_SESSION}.jsonl`), [
            { type: 'user', uuid: 'u1', parentUuid: null, message: { content: 'first' } }, { type: 'assistant', uuid: 'a1', parentUuid: 'u1' },
            { type: 'user', uuid: 'u2', parentUuid: 'a1', message: { content: 'second' } }, { type: 'assistant', uuid: 'a2', parentUuid: 'u2' },
        ].map(entry => `${JSON.stringify(entry)}\n`).join(''));
        sql(`UPDATE processes SET sdk_session_id = ?1, active_provider_session = CASE WHEN active_provider_session IS NULL THEN NULL
            ELSE json_set(active_provider_session, '$.sessionId', ?1) END WHERE id = ?2`, CLAUDE_SESSION, id);
        eventOf(id, 'u2');
        expect(await chats().deleteMessage({ chatId: id, messageId: 't0' })).toMatchObject({ text: 'hello', messagesRemoved: 2 });
        const session = String(sql('SELECT sdk_session_id AS id FROM processes WHERE id = ?', id)[0].id);
        expect(session).not.toBe(CLAUDE_SESSION);
        expect((metadata(id).rewindHistory as unknown as object[])).toMatchObject([{ previousSessionId: CLAUDE_SESSION, newSessionId: session, turnIndex: 0 }]);
        expect([status(id), words(id)]).toEqual(['completed', []]);
    }, 60_000);
});
