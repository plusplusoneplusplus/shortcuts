/**
 * What the user has to allow in a chat of coc-server without a Node server
 * (`COC_SERVER_WITHOUT_NODE`), from the first message to the stored reply: a
 * dangerous command of the agent and a CoC tool that the repo's settings make
 * wait for a yes. Nothing runs before it, nor after a no, nor when the agent
 * dies or the chat is stopped while the card is open. Also how a turn that
 * runs is stopped or marked failed there. The Copilot CLI is the fake one of other
 * tests. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { ChatMode, ChatService, ProjectService } from '@plusplusoneplusplus/coc-api';
import { writeFakeProgram } from '../helpers/fake-program';
import { everythingInRust } from '../helpers/rust-switches';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();
const FAKE = path.resolve(__dirname, '../../../coc-native/rust/core/tests/fixtures/copilot/fake-cli.cjs');
const REPO = 'ws-cards';
const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 20_000, interval: 50 });

describe.skipIf(why !== undefined)(`Approval cards without Node${why ? ` [skipped: ${why}]` : ''}`, () => {
    let dir: string;
    let front: RustFront;

    const client = <T extends Parameters<typeof createClient>[0]>(service: T) =>
        createClient(service, createConnectTransport({ baseUrl: `${front.url}/rpc`, httpVersion: '1.1' }));
    const query = (sql: string, id: string) => {
        const database = new NativeDatabase(path.join(dir, 'data/processes.db'));
        try {
            return database.prepare(sql).all(id) as Record<string, unknown>[];
        } finally {
            database.close();
        }
    };
    const reply = (id: string) => query("SELECT content FROM conversation_turns WHERE process_id = ? AND role = 'assistant'", id).map(turn => turn.content).join();
    const pending = async (id: string) => (await client(ChatService).getChat({ id, workspaceId: REPO })).chat!.pendingQuestions;
    const log = () => fs.existsSync(path.join(dir, 'cli.log')) ? fs.readFileSync(path.join(dir, 'cli.log'), 'utf8') : '';
    /** What the CLI was answered when it asked whether it may run a command. */
    const allowed = () => log().split('\n')
        .filter(line => line.includes('handlePendingPermissionRequest'));
    const ended = (id: string, status: string) => until(() => expect(query('SELECT status FROM processes WHERE id = ?', id)[0]?.status).toBe(status));

    /** Once no task waits or runs. */
    const idle = () => until(() => expect(query("SELECT id FROM queue_tasks WHERE status IN ('queued', 'running') AND id != ?", '')).toEqual([]));

    async function agentDies(id: string) {
        process.kill(Number(fs.readFileSync(path.join(dir, 'cli.pid'), 'utf8')), 'SIGKILL');
        await ended(id, 'failed');
    }

    /** A chat that waits with a card, and the card. */
    async function waiting(text: string, mode = ChatMode.ASK) {
        const { chat } = await client(ChatService).createChat({ repoId: REPO, text, mode, title: 'Cards', model: { provider: 'copilot' } });
        const id = chat!.id;
        const card = await until(async () => {
            const cards = await pending(id);
            expect(cards, String(query('SELECT error FROM processes WHERE id = ?', id)[0]?.error)).toHaveLength(1);
            return cards[0];
        });
        return { id, answer: (answer: string) => client(ChatService).answerQuestion({ chatId: id, questionId: card.id, answer }) };
    }

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-cards-')));
        for (const folder of [`data/repos/${REPO}`, 'repo', 'home', 'node_modules/@plusplusoneplusplus/forge/resources']) {fs.mkdirSync(path.join(dir, folder), { recursive: true });}
        const program = path.join(dir, 'copilot.cjs');
        fs.writeFileSync(program, `require('fs').writeFileSync(${JSON.stringify(path.join(dir, 'cli.pid'))}, String(process.pid));\nrequire(${JSON.stringify(FAKE)});\n`);
        const platform = `${process.platform}-${process.arch}`;
        writeFakeProgram(path.join(dir, 'node_modules/@github', `copilot-sdk-${platform}`, 'prebuilds', platform, 'copilot-runtime'), program);
        const entry = path.join(dir, 'entry.cjs');
        fs.writeFileSync(entry, 'throw new Error("this test runs without Node");\n');
        fs.writeFileSync(path.join(dir, 'data/config.yaml'), 'defaultProvider: copilot\ndangerousCommandGuard:\n  enabled: true\nterminal:\n  enabled: false\nskills:\n  autoUpdate: false\n  defaultSkills: []\n');
        fs.writeFileSync(path.join(dir, `data/repos/${REPO}/preferences.json`), JSON.stringify({ approvalRequiredLlmTools: ['write_artifact'] }));
        front = await startRustFront('127.0.0.1', {
            ...everythingInRust(),
            COC_SERVER_WITHOUT_NODE: '1',
            HOME: path.join(dir, 'home'),
            USERPROFILE: path.join(dir, 'home'),
            COPILOT_GITHUB_TOKEN: 'fake',
            FAKE_COPILOT_LOG: path.join(dir, 'cli.log'),
            FAKE_COPILOT_LAST_LINE: '1',
        }, false, path.join(dir, 'data'), [], entry);
        await client(ProjectService).createRepo({ id: REPO, rootPath: path.join(dir, 'repo'), name: 'cards' });
    }, 120_000);

    afterAll(async () => {
        await front?.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it.each([['approve-once', 'approve-once'], ['deny', 'reject']])('a dangerous command: %s', async (answer, told) => {
        const before = allowed().length;
        const chat = await waiting('ask permission: rm -rf /');
        // Nobody answered yet.
        await new Promise(resolve => setTimeout(resolve, 1000));
        expect(allowed()).toHaveLength(before);
        await chat.answer(answer);
        await ended(chat.id, 'completed');
        expect(reply(chat.id)).toBe(`permission: ${told}`);
        expect(await pending(chat.id)).toEqual([]);
    }, 60_000);

    it('a dangerous command of an agent that dies meanwhile', async () => {
        const before = allowed().length;
        const chat = await waiting('ask permission: rm -rf /');
        await agentDies(chat.id);
        expect(await pending(chat.id)).toEqual([]);
        await expect(chat.answer('approve-once')).rejects.toThrow();
        expect(allowed().slice(before).join()).not.toContain('approve');
    }, 60_000);

    it('a dangerous command of a chat that is stopped meanwhile', async () => {
        const before = allowed().length;
        const chat = await waiting('ask permission: rm -rf /');
        const { chat: stopped, restoredMessages } = await client(ChatService).stopChat({ id: chat.id });
        expect(stopped!.pendingQuestions).toEqual([]);
        expect(restoredMessages).toEqual([]);
        expect(query('SELECT status FROM processes WHERE id = ?', chat.id)[0].status).toBe('cancelled');
        await expect(chat.answer('approve-once')).rejects.toThrow();
        await idle();
        expect(await pending(chat.id)).toEqual([]);
        expect(allowed().slice(before).join()).not.toContain('approve');
    }, 60_000);

    it.each([[false, 'cancelled'], [true, 'failed']])('a turn that is ended while it runs (as failed: %s)', async (forceFail, status) => {
        const { chat } = await client(ChatService).createChat({ repoId: REPO, text: 'please wait', mode: ChatMode.ASK, title: 'Waits', model: { provider: 'copilot' } });
        const id = chat!.id;
        await until(() => expect(log()).toMatch(/session\.send.*please wait/));
        await client(ChatService).stopChat({ id, forceFail, reason: forceFail ? 'It hangs' : '' });
        const [stored] = query('SELECT status, error FROM processes WHERE id = ?', id);
        expect(stored).toEqual({ status, error: forceFail ? 'It hangs' : null });
        await idle();
        expect(query('SELECT status FROM queue_tasks WHERE id = ?', id.replace('queue_', ''))).toEqual([{ status }]);
        // The end of its turn changes nothing any more, and the queue goes on.
        const next = await client(ChatService).createChat({ repoId: REPO, text: 'hello', mode: ChatMode.AUTOPILOT, title: 'Next', model: { provider: 'copilot' } });
        await ended(next.chat!.id, 'completed');
        expect(query('SELECT status, error FROM processes WHERE id = ?', id)).toEqual([stored]);
        if (!forceFail) {await expect(client(ChatService).stopChat({ id })).resolves.toMatchObject({ restoredMessages: [] });}
    }, 60_000);

    it.each(['approve-once', 'deny', undefined])('a tool that needs a yes: %s', async answer => {
        const title = `Made after ${answer}`;
        const made = () => fs.readdirSync(path.join(dir, 'data/repos', REPO), { recursive: true, encoding: 'utf8' })
            .map(name => path.join(dir, 'data/repos', REPO, name))
            .some(file => fs.statSync(file).isFile() && fs.readFileSync(file, 'utf8').includes(title));
        const chat = await waiting(`call tool write_artifact ${JSON.stringify({ title, content: title })}`, ChatMode.AUTOPILOT);
        await new Promise(resolve => setTimeout(resolve, 1000));
        expect(made()).toBe(false);
        if (answer === undefined) {
            await agentDies(chat.id);
            await expect(chat.answer('approve-once')).rejects.toThrow();
        } else {
            await chat.answer(answer);
            await ended(chat.id, 'completed');
        }
        expect(await pending(chat.id)).toEqual([]);
        expect(made()).toBe(answer === 'approve-once');
    }, 60_000);
});
