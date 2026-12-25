/**
 * Compacting and rewinding chats on a coc-server without a Node server (`COC_SERVER_WITHOUT_NODE`).
 * `rust-front-chat-turns` and `rust-front-queue-calls` compare the same calls with Node's. The CLIs
 * are the fake ones of other tests. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Code, createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { ChatMode, ChatService, ChatState, CompactState, DeliveryMode, ProjectService } from '@plusplusoneplusplus/coc-api';
import { writeFakeProgram } from '../helpers/fake-program';
import { rustFrontUnavailable, type RustFront } from './targets';
import { startWithoutNode } from './without-node';

const why = rustFrontUnavailable();
const REPO = 'ws-histories';
const CLAUDE_SESSION = '11111111-1111-4111-8111-111111111111';
const FAKE_CODEX = path.resolve(__dirname, '../../../coc-native/rust/core/tests/fixtures/codex_client/fake-app-server.mjs');
const until = <T>(check: () => T | Promise<T>, timeout = 20_000) => vi.waitFor(check, { timeout, interval: 50 });

/** The fake Codex CLI, where `@openai/codex` keeps its native one. */
function installCodex(dir: string): void {
    const cpu = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
    const system = { linux: 'unknown-linux-musl', darwin: 'apple-darwin', win32: 'pc-windows-msvc' }[process.platform as 'linux'];
    const program = path.join(dir, 'codex.mjs');
    fs.writeFileSync(program, `process.env.FAKE_CODEX_LAST_LINE = '1';\nawait import(${JSON.stringify(pathToFileURL(FAKE_CODEX).href)});\n`);
    const home = path.join(dir, 'node_modules/@openai', `codex-${process.platform}-${process.arch}`);
    writeFakeProgram(path.join(home, 'vendor', `${cpu}-${system}`, 'bin/codex'), program);
}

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
    /** A chat with a reply, whose task has left the queue. */
    async function talked(provider = 'copilot') {
        const id = await create('hello', provider);
        await until(() => expect(sql(`SELECT id FROM queue_tasks WHERE process_id = ? AND status = 'completed'`, id)).toHaveLength(1));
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
        installCodex(dir);
        front = await startWithoutNode(dir, REPO, {}, 'codex:\n  enabled: true\n');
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
        // What is sent meanwhile follows the compaction.
        await chats().sendMessage({ chatId: id, text: 'and then?', delivery: DeliveryMode.STEER });
        await until(() => expect(words(id).at(-1)).toContain('and then?'));
        await ended(id);
        expect(metadata(id).compaction).toMatchObject({ state: 'completed', taskId });
        expect(words(id).filter(text => text.startsWith('Context compacted'))).toHaveLength(1);
        expect(words(id).findIndex(text => text.startsWith('Context compacted'))).toBe(words(id).length - 3);
        expect(words(id).filter(text => text.includes('and then?'))).toHaveLength(2);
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

    it('compacts a Codex chat that got too long by itself', async () => {
        // Copilot and Claude decide that on their own.
        const id = await talked('codex');
        const session = String(sql('SELECT sdk_session_id FROM processes WHERE id = ?', id)[0].sdk_session_id);
        const sessions = path.join(dir, 'home/.codex/sessions/2026/01/01');
        fs.mkdirSync(sessions, { recursive: true });
        fs.writeFileSync(path.join(sessions, `rollout-2026-01-01T00-00-00-${session}.jsonl`),
            JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { total_tokens: 20 }, model_context_window: 1000 } } }) + '\n');
        await chats().updateChat({ chat: { id, autoCompact: { enabled: true, thresholdTokens: 5n } }, updateMask: { paths: ['auto_compact'] } });
        await chats().sendMessage({ chatId: id, text: 'hello again' });
        await until(() => expect(metadata(id).compaction).toMatchObject({ state: 'completed' }));
        const { taskId } = metadata(id).compaction;
        await until(() => expect(metadata(id).autoCompact).toMatchObject({ lastEvaluatedTurnIndex: 3, lastResult: { outcome: expect.any(String) } }));
        await until(() => expect(sql('SELECT status FROM queue_tasks WHERE id = ?', String(taskId))).toEqual([{ status: 'completed' }]));
        expect(words(id).at(-1)).toContain('Context compacted');
        expect(words(id)).toHaveLength(5);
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

    it('sends an edited message in place of the old one, once', async () => {
        const edit = (chatId: string, value: string) =>
            chats().updateMessage({ message: { id: 't0', chatId, parts: [{ kind: { case: 'text', value } }] }, updateMask: { paths: ['text'] } });
        const id = await talked();
        eventOf(id, 'gone');
        await expect(edit(id, 'hello there')).rejects.toThrow('Event not found: gone');
        expect([status(id), words(id)[0]]).toEqual(['completed', expect.stringContaining('hello')]);
        expect(words(id)).toHaveLength(2);

        eventOf(id, 'e-7');
        await edit(id, 'hello there');
        await until(() => expect(words(id)).toHaveLength(2));
        await ended(id);
        const sent = sql(`SELECT content FROM conversation_turns WHERE process_id = ? AND role = 'user'`, id);
        expect(sent).toEqual([{ content: expect.stringContaining('hello there') }]);
        expect(log().split('hello there","mode"')).toHaveLength(2);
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

        await chats().sendMessage({ chatId: id, text: 'hello again' });
        await until(() => expect(words(id)).toHaveLength(2));
        await ended(id);
        const started = fs.readFileSync(path.join(dir, 'claude.log'), 'utf8').split('\n').filter(line => line.includes(session));
        expect(started.join()).toContain('--fork-session');
        expect(started.join()).toContain(CLAUDE_SESSION);
    }, 60_000);
});
