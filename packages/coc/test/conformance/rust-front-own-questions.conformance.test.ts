/**
 * Answers to the question cards of chats on a coc-server without a Node server
 * (`COC_SERVER_WITHOUT_NODE`). `rust-front-chat-turns` compares a posted question with Node's.
 * The CLI is the fake one of other tests. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Code, createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { ChatMode, ChatService, ProjectService } from '@plusplusoneplusplus/coc-api';
import { rustFrontUnavailable, type RustFront } from './targets';
import { startWithoutNode } from './without-node';

const why = rustFrontUnavailable();
const REPO = 'ws-questions';
const until = <T>(check: () => T | Promise<T>, timeout = 20_000) => vi.waitFor(check, { timeout, interval: 50 });
const count = (text: string, part: string) => text.split(part).length - 1;

describe.skipIf(why !== undefined)(`Answers to question cards without Node${why ? ` [skipped: ${why}]` : ''}`, () => {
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
    const said = (id: string) => sql("SELECT content FROM conversation_turns WHERE process_id = ? AND role = 'user' ORDER BY turn_index", id).map(turn => String(turn.content));
    const metadata = (id: string) => JSON.parse(String(sql('SELECT metadata FROM processes WHERE id = ?', id)[0].metadata)) as Record<string, unknown>;
    /** `users` messages of the user are in the chat, and nothing of it runs or waits. */
    const idle = (id: string, users: number) => until(() => {
        expect(said(id)).toHaveLength(users);
        expect(sql('SELECT status FROM processes WHERE id = ?', id)[0].status).toBe('completed');
        expect(sql("SELECT id FROM queue_tasks WHERE status IN ('queued', 'running') AND payload LIKE '%' || ? || '%'", id)).toEqual([]);
    });
    const open = async (id: string) => (await chats().getChat({ id })).chat!.pendingQuestions;
    const log = () => fs.readFileSync(path.join(dir, 'cli.log'), 'utf8');

    /** A chat whose agent posted a card with each of `cards`, and the ids of their questions. */
    async function asked(...cards: object[]) {
        const post = (card: object) => `call tool ask_user ${JSON.stringify({ questions: [card] })}`;
        const { chat } = await chats().createChat({ repoId: REPO, text: post(cards[0]), mode: ChatMode.ASK, title: 'Mine', model: { provider: 'copilot' } });
        const id = chat!.id;
        await idle(id, 1);
        for (const [index, card] of cards.slice(1).entries()) {
            await chats().sendMessage({ chatId: id, workspaceId: REPO, text: post(card) });
            await idle(id, index + 2);
        }
        const pending = metadata(id).__pendingAskUser as { questionId: string }[];
        expect(pending).toHaveLength(cards.length);
        return [id, ...pending.map(question => question.questionId)];
    }

    const start = () => startWithoutNode(dir, REPO);

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-questions-')));
        front = await start();
        await client(ProjectService).createRepo({ id: REPO, rootPath: path.join(dir, 'repo'), name: 'questions' });
    }, 120_000);

    afterAll(async () => {
        await front?.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it('wakes the chat once with the answer', async () => {
        const [id, question] = await asked({ question: 'Which color?', type: 'select', options: [{ value: 'red', label: 'Red' }, { value: 'blue', label: 'Blue' }] });
        expect(await open(id)).toMatchObject([{ id: question }]);
        const answer = () => chats().answerQuestion({ chatId: id, questionId: question, answer: 'Blue' });
        const both = await Promise.allSettled([answer(), answer()]);
        expect(both.map(one => one.status).sort()).toEqual(['fulfilled', 'rejected']);
        await idle(id, 2);
        expect(said(id)[1]).toMatch(/Question: "Which color\?"\n {3}Answer: Blue$/);
        expect(await open(id)).toEqual([]);
        expect(metadata(id)).not.toHaveProperty('__pendingAskUserAnswer');
        expect(metadata(id).askUserAnswers).toMatchObject([{ questionId: question, answer: 'blue' }]);
        await expect(answer()).rejects.toMatchObject({ code: Code.FailedPrecondition });
        expect(said(id)).toHaveLength(2);
    }, 60_000);

    it('gives the agent a second answer that comes while it works on the first', async () => {
        const [id, first, second] = await asked({ question: 'What now?', type: 'text' }, { question: 'Which port?', type: 'text' });
        const before = count(log(), 'use the context');
        // Its last line keeps the agent busy for 3 seconds.
        await chats().answerQuestion({ chatId: id, questionId: first, answer: 'port later\nuse the context' });
        await until(() => expect(count(log(), 'use the context')).toBeGreaterThan(before));
        await chats().answerQuestion({ chatId: id, questionId: second, answer: 'use 8080' });
        expect(await open(id)).toEqual([]);
        await idle(id, 4);
        const [, , one, two] = said(id);
        expect(one).toContain('port later');
        expect(one).not.toContain('8080');
        expect(two).toContain('use 8080');
        expect(two).not.toContain('port later');
        expect(metadata(id)).not.toHaveProperty('__pendingAskUserAnswer');
    }, 60_000);

    it('closes a skipped card without a turn', async () => {
        const [id, question] = await asked({ question: 'Skip me?', type: 'text' });
        await chats().answerQuestion({ chatId: id, answers: [{ questionId: question, skipped: true }] });
        expect(await open(id)).toEqual([]);
        await idle(id, 1);
        expect(metadata(id)).not.toHaveProperty('__pendingAskUserAnswer');
    }, 60_000);

    it('hands over an answer once when the server is killed right after it', async () => {
        const [id, question] = await asked({ question: 'Still there?', type: 'text' });
        await chats().answerQuestion({ chatId: id, questionId: question, answer: 'yes indeed' });
        await front.kill();
        front = await start();
        await until(() => expect(sql("SELECT id FROM queue_tasks WHERE status IN ('queued', 'running')")).toEqual([]));
        expect(said(id).filter(text => text.includes('yes indeed'))).toHaveLength(1);
        expect(metadata(id)).not.toHaveProperty('__pendingAskUserAnswer');
        await expect(chats().answerQuestion({ chatId: id, questionId: question, answer: 'again' })).rejects.toMatchObject({ code: Code.FailedPrecondition });
    }, 90_000);

    // Last: chats of a project's repo get its context behind their message, which the fake CLI reads.
    it('adds the repo of a project card only when the user allows it', async () => {
        // It is made; only the notice to the pages still needs Node, so the call fails.
        await client(ProjectService).createProject({ name: 'Mine', repoIds: [REPO] }).catch(() => undefined);
        const [project] = sql("SELECT id FROM workspaces WHERE id LIKE 'group-%'") as { id: string }[];
        const location = path.join(dir, 'more');
        fs.mkdirSync(location);
        const members = async () => (await client(ProjectService).getProject({ id: project.id })).project!;
        const card = (location: string, item: string) => ({
            batchId: `batch-${item}`, questionId: `q-${item}`, question: 'Add it?', type: 'select', turnIndex: 1, index: 0, batchSize: 1, detached: true,
            options: [{ value: 'allow', label: 'Allow' }, { value: 'deny', label: 'Don\'t Allow' }],
            approval: { kind: 'project-access', projectId: project.id, item, name: item, location, readOnly: true },
        });
        const [id, question] = await asked({ question: 'Ready?', type: 'text' });
        await chats().answerQuestion({ chatId: id, answers: [{ questionId: question, skipped: true }] });
        const settle = async (item: string, location: string, answer: string, users: number) => {
            const pending = JSON.stringify({ ...metadata(id), __pendingAskUser: [card(location, item)] });
            sql('UPDATE processes SET metadata = ? WHERE id = ?', pending, id);
            await chats().answerQuestion({ chatId: id, questionId: `q-${item}`, answer });
            await idle(id, users);
            return said(id)[users - 1];
        };
        const before = await members();
        expect(await settle('folder', location, 'deny', 2)).toContain('the user did not allow it, so folder was not added');
        expect(await members()).toEqual(before);
        expect(await settle('folder', location, 'allow', 3)).toContain('folder is now in the project (read only)');
        expect((await members()).repos).toHaveLength(before.repos.length + 1);
        expect(await settle('repo', 'https://github.com/acme/lib', 'allow', 4)).toContain('repo is now in the project (read only)');
const { items } = await client(ProjectService).listContextItems({ projectId: project.id });
        expect(JSON.stringify(items, (_, value: unknown) => typeof value === 'bigint' ? String(value) : value)).toContain('acme/lib');
    }, 60_000);
});
