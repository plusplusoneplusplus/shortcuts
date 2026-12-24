/**
 * Changes to chats on a coc-server without a Node server (`COC_SERVER_WITHOUT_NODE`): a copy, a move,
 * settings, the pad, a note, the provider of a waiting chat, a decision card, a message taken back and
 * one sent as a turn ends.
 * `rust-front-queue-calls` compares the same calls with Node's. The CLIs are the fake ones of other
 * tests. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Code, createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { ChatMode, ChatService, ChatState, DeliveryMode, ProjectService, type UpdateChatRequest } from '@plusplusoneplusplus/coc-api';
import { rustFrontUnavailable, type RustFront } from './targets';
import { startWithoutNode } from './without-node';

const why = rustFrontUnavailable();
const REPO = 'ws-edits';
const OTHER = 'ws-other';
const until = <T>(check: () => T | Promise<T>, timeout = 20_000) => vi.waitFor(check, { timeout, interval: 50 });

describe.skipIf(why !== undefined)(`Changes to chats without Node${why ? ` [skipped: ${why}]` : ''}`, () => {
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
    const metadata = (id: string) => JSON.parse(String(sql('SELECT metadata FROM processes WHERE id = ?', id)[0].metadata)) as Record<string, unknown>;
    const change = (id: string, fields: object) => sql('UPDATE processes SET metadata = ? WHERE id = ?', JSON.stringify({ ...metadata(id), ...fields }), id);
    const ended = (id: string) => until(() => expect(sql('SELECT status FROM processes WHERE id = ?', id)[0]?.status).toBe('completed'));
    const log = () => fs.existsSync(path.join(dir, 'cli.log')) ? fs.readFileSync(path.join(dir, 'cli.log'), 'utf8') : '';
    const edit = async (id: string, fields: object, paths: string[], more: Partial<UpdateChatRequest> = {}) =>
        (await chats().updateChat({ chat: { id, ...fields }, updateMask: { paths }, ...more })).chat!;
    const create = async (text: string) => (await chats().createChat({ repoId: REPO, text, mode: ChatMode.ASK, title: 'Mine', model: { provider: 'copilot' } })).chat!.id;
    async function talked() {
        const id = await create('hello');
        await ended(id);
        return id;
    }
    async function running() {
        const before = log().length;
        const id = await create('please wait');
        await until(() => expect(log().slice(before)).toContain('please wait",'));
        return id;
    }

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-edits-')));
        front = await startWithoutNode(dir, REPO, {}, 'features:\n  chatPad: true\n');
        fs.mkdirSync(path.join(dir, 'other'));
        await client(ProjectService).createRepo({ id: REPO, rootPath: path.join(dir, 'repo'), name: 'edits' });
        await client(ProjectService).createRepo({ id: OTHER, rootPath: path.join(dir, 'other'), name: 'other' });
    }, 120_000);

    afterAll(async () => {
        await front?.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it('copies a chat, and moves one to another repo', async () => {
        const id = await talked();
        const { chat: copy } = await chats().forkChat({ chatId: id });
        expect(copy).toMatchObject({ repoId: REPO, title: 'Mine' });
        expect(words(copy!.id)).toEqual(words(id));
        expect(metadata(copy!.id).forkSourceId).toBe(id);

        const moved = await edit(id, { repoId: OTHER }, ['repo_id']);
        expect(moved).toMatchObject({ repoId: OTHER, title: 'Mine' });
        expect(words(moved.id)).toEqual(words(id));
        expect(sql('SELECT working_directory AS folder FROM processes WHERE id = ?', moved.id)[0].folder).toBe(path.join(dir, 'other'));
        expect((await chats().getChat({ id })).chat).toMatchObject({ archived: true });
        expect(metadata(id)).toMatchObject({ movedToProcessId: moved.id, movedToWorkspaceId: OTHER, workspaceId: REPO });
        await expect(edit(moved.id, { repoId: 'ws-none' }, ['repo_id'])).rejects.toMatchObject({ code: Code.NotFound, rawMessage: 'workspace ws-none not found' });

        const busy = await running();
        await expect(edit(busy, { repoId: OTHER }, ['repo_id'])).rejects.toMatchObject({ code: Code.FailedPrecondition });
        await chats().stopChat({ id: busy });
    }, 60_000);

    it('changes its metadata, auto-compact, note and pad', async () => {
        const id = await talked();
        await edit(id, { metadata: { mine: 1, gone: 'x' } }, ['metadata']);
        await edit(id, { metadata: { gone: null } }, ['metadata']);
        expect(metadata(id)).toMatchObject({ mine: 1, workspaceId: REPO });
        expect(metadata(id)).not.toHaveProperty('gone');
        await expect(edit(id, { metadata: { workspaceId: OTHER } }, ['metadata'])).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(edit(id, { metadata: { browserMode: true } }, ['metadata'])).rejects.toMatchObject({ rawMessage: 'Browser control is disabled' });

        await expect(edit(id, {}, ['auto_compact.paused'])).rejects.toMatchObject({ rawMessage: 'Auto-compact is not configured for this chat.' });
        await edit(id, { autoCompact: { enabled: true, thresholdTokens: 50_000n } }, ['auto_compact']);
        const paused = metadata(id).autoCompact as object;
        change(id, { autoCompact: { ...paused, consecutiveFailures: 2, paused: { reason: 'failures' } } });
        expect((await edit(id, {}, ['auto_compact.paused'])).autoCompact).toMatchObject({ enabled: true, thresholdTokens: 50_000n, pausedReason: '' });
        expect(metadata(id).autoCompact).toMatchObject({ consecutiveFailures: 0 });

        change(id, { notePath: 'plans/a.md', noteChatScope: 'per-section' });
        expect((await edit(id, { note: { path: 'plans/b.md' } }, ['note'])).note).toMatchObject({ path: 'plans/b.md', title: 'b' });
        await expect(edit(id, { note: { path: 'else/b.md' } }, ['note'])).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(edit(id, { note: { path: '../b.md' } }, ['note'])).rejects.toMatchObject({ code: Code.InvalidArgument });

        await edit(id, { pad: { note: 'Notes', rows: [{ key: 'Port', value: '80' }] } }, ['pad'], { padRevision: 0n });
        const { pad } = (await chats().getChat({ id })).chat!;
        expect(pad).toMatchObject({ note: 'Notes', rows: [{ key: 'Port', value: '80' }] });
        await expect(edit(id, { pad: { note: 'Old' } }, ['pad'], { padRevision: 0n })).rejects.toMatchObject({ code: Code.Aborted });
        expect((await chats().getChat({ id })).chat!.pad!.note).toBe('Notes');
    }, 60_000);

    it('takes back a message that waits', async () => {
        const id = await running();
        await chats().sendMessage({ chatId: id, workspaceId: REPO, text: 'not this', delivery: DeliveryMode.QUEUE });
        const [message] = metadata(id).__pendingMessages as { id: string }[];
        expect(await chats().deleteMessage({ chatId: id, messageId: message.id })).toMatchObject({ text: 'not this' });
        expect(metadata(id).__pendingMessages ?? []).toEqual([]);
        // Its task is gone too, so nothing starts when the turn ends.
        await chats().sendMessage({ chatId: id, workspaceId: REPO, text: 'go', delivery: DeliveryMode.STEER });
        await ended(id);
        expect((await chats().getChat({ id })).chat!.state).toBe(ChatState.IDLE);
        expect(log()).not.toContain('not this');
    }, 60_000);

    it('answers a message that is sent just as the turn before it ends', async () => {
        await Promise.all(Array.from({ length: 3 }, async () => {
            for (let n = 0; n < 12; n++) {
                const id = await create('hello');
                await vi.waitFor(() => expect(sql('SELECT status FROM processes WHERE id = ?', id)[0]?.status).toBe('completed'), { timeout: 20_000, interval: 2 });
                await chats().sendMessage({ chatId: id, workspaceId: REPO, text: `late ${n}` });
                await until(() => expect(words(id).slice(2)).toEqual([`late ${n}`, `echo: late ${n}`]));
            }
        }));
    }, 90_000);

    it('tells the running chat which option of its card was picked', async () => {
        const id = await running();
        const option = (label: string) => ({ label, consequence: 'It is.' });
        change(id, { __decisions: [{ id: 'dec_1', question: 'Which?', options: [option('Red'), option('Blue')], recommended: 0, state: 'open', createdAt: new Date().toISOString() }] });
        await expect(chats().answerQuestion({ chatId: id, questionId: 'dec_1', answer: 'Green' })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await chats().answerQuestion({ chatId: id, questionId: 'dec_1', answer: 'Blue' });
        await ended(id);
        expect(words(id)).toContain('Decision: Which? → Blue');
        expect(metadata(id).__decisions).toMatchObject([{ state: 'answered', chosen: 1 }]);
        await expect(chats().answerQuestion({ chatId: id, questionId: 'dec_1', answer: 'Red' })).rejects.toMatchObject({ code: Code.FailedPrecondition });
        expect(words(id).filter(text => text.startsWith('Decision:'))).toHaveLength(1);
    }, 60_000);

    it('gives a waiting chat another provider', async () => {
        const pause = (paused: boolean) => chats().updateQueue({ repoId: REPO, controls: { paused }, updateMask: { paths: ['paused'] } });
        await pause(true);
        const id = await create('who are you');
        const to = (provider: string) => edit(id, { queue: { provider } }, ['queue.provider']);
        await expect(to('gemini')).rejects.toMatchObject({ code: Code.InvalidArgument, rawMessage: 'Invalid provider' });
        await expect(to('codex')).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(to('auto')).rejects.toMatchObject({ code: Code.InvalidArgument, rawMessage: 'Auto provider routing is disabled' });
        await to('claude');
        expect(metadata(id).provider).toBe('claude');
        await pause(false);
        await ended(id);
        expect(fs.readFileSync(path.join(dir, 'claude.log'), 'utf8')).toContain('who are you');
        expect(log()).not.toContain('who are you');
        await expect(to('copilot')).rejects.toMatchObject({ code: Code.FailedPrecondition });
    }, 60_000);
});
