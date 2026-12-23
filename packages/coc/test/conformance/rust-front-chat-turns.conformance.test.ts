/**
 * Whole Copilot chats that coc-server takes from its own queue and runs
 * (`COC_TURN_OWNER_COPILOT=server` with the queue, the chat database and the
 * agents' tools its own), and the same chats with Node running the turns: the
 * Copilot CLI must be sent the same, and the chat must end up the same.
 * The CLI is coc-native's fake one, found where the real one is installed.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { ChatMode, ChatService, DeliveryMode, ProjectService } from '@plusplusoneplusplus/coc-api';
import { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { COC_ENTRY, rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const FAKE = path.resolve(__dirname, '../../../coc-native/rust/core/tests/fixtures/copilot/fake-cli.cjs');
const why = process.platform === 'win32' ? 'the fake copilot is a script, not an executable, on Windows' : rustFrontUnavailable();
const REPO = 'ws-turns';
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 20_000, interval: 50 });

/** A server whose Copilot turns are `owner`'s. */
class Host {
    dir!: string;
    front!: RustFront;

    constructor(readonly owner: 'server' | 'node') {}

    async restart(): Promise<void> {
        await this.front.kill();
        await this.serve();
    }

    async start(): Promise<void> {
        this.dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-turns-')));
        for (const folder of ['data', 'repo', 'home']) {fs.mkdirSync(path.join(this.dir, folder));}
        const platform = `${process.platform}-${process.arch}`;
        const runtime = path.join(this.dir, 'node_modules/@github', `copilot-sdk-${platform}`, 'prebuilds', platform, 'copilot-runtime');
        fs.mkdirSync(path.dirname(runtime), { recursive: true });
        fs.writeFileSync(runtime, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`, { mode: 0o755 });
        // Both servers look for the CLI from their own code up; have Node look here instead.
        const entry = path.join(this.dir, 'entry.cjs');
        fs.writeFileSync(entry, `const path = require('path');
const join = path.join;
path.join = (...parts) => parts[2] === '@github' ? join(__dirname, ...parts.slice(1)) : join(...parts);
require(${JSON.stringify(COC_ENTRY)});
`);
        fs.writeFileSync(path.join(this.dir, 'data/config.yaml'),
            'defaultProvider: copilot\ndangerousCommandGuard:\n  enabled: true\nterminal:\n  enabled: false\nskills:\n  autoUpdate: false\n  defaultSkills: []\n');
        await this.serve();
        await this.client(ProjectService).createRepo({ id: REPO, rootPath: path.join(this.dir, 'repo'), name: 'turns' });
    }

    private async serve(): Promise<void> {
        this.front = await startRustFront('127.0.0.1', {
            COC_STORE_OWNER_SQLITE: 'server',
            COC_STORE_OWNER_QUEUE: 'server',
            COC_STORE_OWNER_AGENT_TOOLS: 'server',
            COC_TURN_OWNER_COPILOT: this.owner,
            HOME: path.join(this.dir, 'home'),
            COPILOT_GITHUB_TOKEN: 'fake',
            FAKE_COPILOT_LOG: path.join(this.dir, 'cli.log'),
            FAKE_COPILOT_LAST_LINE: '1',
        }, false, path.join(this.dir, 'data'), [], path.join(this.dir, 'entry.cjs'));
    }

    async close(): Promise<void> {
        await this.front?.close();
        fs.rmSync(this.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }

    client<T extends Parameters<typeof createClient>[0]>(service: T) {
        return createClient(service, createConnectTransport({ baseUrl: `${this.front.url}/rpc`, httpVersion: '1.1' }));
    }

    query(sql: string, ...values: string[]): Record<string, unknown>[] {
        const db = new NativeDatabase(path.join(this.dir, 'data/processes.db'));
        try {
            return db.prepare(sql).all(...values) as Record<string, unknown>[];
        } finally {
            db.close();
        }
    }

    chat(id: string): Record<string, unknown> {
        return this.query('SELECT * FROM processes WHERE id = ?', id)[0];
    }

    turns(id: string): Record<string, unknown>[] {
        return this.query('SELECT * FROM conversation_turns WHERE process_id = ? ORDER BY turn_index', id);
    }

    /**
     * What the CLI has been sent, but for looks at its background tasks, which
     * depend on timing. Node may tell it twice to abort.
     */
    sent(): { method?: string; params?: Record<string, unknown> }[] {
        const log = path.join(this.dir, 'cli.log');
        if (!fs.existsSync(log)) {return [];}
        const all = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { method?: string });
        return all.filter(({ method }) => method !== 'session.tasks.list')
            .filter(({ method }, at, kept) => method !== 'session.abort' || kept[at - 1]?.method !== method);
    }

    async create(text: string, mode = ChatMode.UNSPECIFIED): Promise<string> {
        const { chat } = await this.client(ChatService).createChat({ repoId: REPO, text, mode, title: 'Turns', model: { provider: 'copilot' } });
        await until(() => expect(this.chat(chat!.id)).toBeDefined());
        return chat!.id;
    }

    async send(id: string, text: string): Promise<void> {
        await this.client(ChatService).sendMessage({ chatId: id, text, workspaceId: REPO });
    }

    /** The question the chat waits with, once it does. */
    async question(id: string) {
        return until(async () => {
            const { chat } = await this.client(ChatService).getChat({ id, workspaceId: REPO });
            expect(chat!.pendingQuestions).not.toHaveLength(0);
            return chat!.pendingQuestions[0];
        });
    }

    async settled(id: string, status: string, turns: number): Promise<void> {
        await until(() => {
            expect(this.turns(id).filter(turn => !turn.streaming)).toHaveLength(turns);
            expect(this.chat(id).status).toBe(status);
        });
    }

    /** `value` without what differs from run to run. */
    plain<T>(value: T): T {
        return JSON.parse(JSON.stringify(value)
            .replaceAll(this.dir, '<dir>')
            .replace(UUID, '<id>')
            .replace(/queue_\d+-[a-z0-9]+|\d{13}-[a-z0-9]+/g, '<task>')
            .replace(/127\.0\.0\.1:\d+/g, '<address>')
            .replace(/Bearer [^"\\]+/g, 'Bearer <token>')
            .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>')) as T;
    }
}

describe.skipIf(why !== undefined)(`Copilot chats run by coc-server${why ? ` [skipped: ${why}]` : ''}`, () => {
    const hosts = [new Host('node'), new Host('server')];

    beforeAll(async () => { await Promise.all(hosts.map(host => host.start())); }, 180_000);
    afterAll(async () => { if (process.env.DBG) {for (const h of hosts) {fs.writeFileSync('/tmp/'+h.owner+'.log', h.front.log()+JSON.stringify([h.query('select id,status,error from processes'),h.query('select * from conversation_turns')],null,1));}} await Promise.all(hosts.map(host => host.close())); });

    /** Do the same on both servers; what `play` answers and what the CLI was sent must match. */
    async function same<T>(play: (host: Host) => Promise<T>): Promise<T> {
        const [node, server] = await Promise.all(hosts.map(async host => {
            const before = host.sent().length;
            const seen = await play(host);
            return host.plain({ seen, sent: host.sent().slice(before) });
        }));
        expect(server.sent).toEqual(node.sent);
        expect(server.seen).toEqual(node.seen);
        return node.seen;
    }

    const words = (host: Host, id: string) => host.turns(id).map(turn => [turn.role, turn.content]);

    it('answers a first message and goes on with the session', async () => {
        const seen = await same(async host => {
            const id = await host.create('hello');
            await host.settled(id, 'completed', 2);
            await host.send(id, 'use a tool');
            await host.settled(id, 'completed', 4);
            return words(host, id);
        });
        expect(seen.map(([role]) => role)).toEqual(['user', 'assistant', 'user', 'assistant']);
        expect(seen[3][1]).toBe('listed: a b');
    }, 60_000);

    it('shows the error of a turn that failed', async () => {
        await same(async host => {
            const id = await host.create('please fail');
            await until(() => expect(host.chat(id).status).toBe('failed'));
            return host.chat(id).error;
        });
    }, 60_000);

    it('asks nobody before a harmless command, and stores the tool call', async () => {
        await same(async host => {
            const id = await host.create('ask permission');
            await host.settled(id, 'completed', 2);
            return [words(host, id), host.turns(id)[1].timeline];
        });
    }, 60_000);

    it('takes a message into the running turn', async () => {
        const seen = await same(async host => {
            const id = await host.create('please wait');
            await until(() => expect(host.sent().at(-1)?.method).toBe('session.send'));
            await host.client(ChatService).sendMessage({ chatId: id, text: 'hurry up', workspaceId: REPO, delivery: DeliveryMode.STEER });
            await host.settled(id, 'completed', 3);
            return [words(host, id), host.turns(id).map(turn => turn.timeline)];
        });
        expect(JSON.stringify(seen)).toContain('steered: hurry up');
    }, 60_000);

    it('posts a question, and its answer starts the next turn', async () => {
        const seen = await same(async host => {
            const id = await host.create(`call tool ask_user ${JSON.stringify({ questions: [{ question: 'Which color?', type: 'select', options: [{ value: 'red', label: 'Red' }, { value: 'blue', label: 'Blue' }] }] })}`);
            const question = await host.question(id);
            await host.settled(id, 'completed', 2);
            await host.client(ChatService).answerQuestion({ chatId: id, questionId: question.id, answer: 'Blue' });
            await host.settled(id, 'completed', 4);
            return [question, words(host, id)];
        });
        expect(JSON.stringify(seen)).toContain('Blue');
    }, 60_000);

    it.each([['Allow once', 'approve-once'], ['Deny', 'reject']])('asks before a dangerous command: %s', async (answer, told) => {
        const seen = await same(async host => {
            const id = await host.create('ask permission: rm -rf /', ChatMode.ASK);
            const question = await host.question(id);
            if (process.env.DBG) console.log(JSON.stringify(question.options.map(o=>Object.assign({},o))));
  await host.client(ChatService).answerQuestion({ chatId: id, questionId: question.id, answer });
            await host.settled(id, 'completed', 2);
            return [question, words(host, id), host.turns(id)[1].timeline];
        });
        expect(seen[1]).toContainEqual(['assistant', `permission: ${told}`]);
    }, 60_000);

    it('stops a turn', async () => {
        await same(async host => {
            const id = await host.create('please wait');
            await until(() => expect(host.sent().at(-1)?.method).toBe('session.send'));
            await host.client(ChatService).stopChat({ id });
            // Node says that it stopped before it has stored the reply.
            await host.settled(id, 'cancelled', 2);
            await host.send(id, 'after the stop');
            await host.settled(id, 'completed', 4);
            return words(host, id);
        });
    }, 60_000);

    it('goes on after a restart: a cut-off turn runs again, and a finished chat resumes its session', async () => {
        await same(async host => {
            const done = await host.create('hello');
            await host.settled(done, 'completed', 2);
            const cut = await host.create('please wait');
            await until(() => expect(host.sent().at(-1)?.method).toBe('session.send'));
            const waits = () => host.sent().filter(({ params }) => String(params?.prompt).endsWith('please wait')).length;
            const before = waits();
            await host.restart();
            await until(() => expect(waits()).toBe(before + 1));
            await host.client(ChatService).stopChat({ id: cut });
            await until(() => expect(host.chat(cut).status).toBe('cancelled'));
            await host.send(done, 'still there?');
            await host.settled(done, 'completed', 4);
            return [words(host, done), words(host, cut)];
        });
    }, 90_000);
});
