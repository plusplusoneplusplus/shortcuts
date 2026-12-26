/**
 * Whole Copilot, Claude and Codex chats that coc-server takes from its own queue and runs
 * (`COC_TURN_OWNER_<PROVIDER>=server` with the queue, the chat database and the
 * agents' tools its own), and the same chats with Node running the turns: the
 * CLI must be sent the same, and the chat must end up the same.
 * The CLIs are the fake ones of other tests, found where the real ones are installed.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { fromJson, toJson, type JsonObject } from '@bufbuild/protobuf';
import { timestampNow } from '@bufbuild/protobuf/wkt';
import { createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { AutomationService, AutomationState, ChatMode, ChatService, CommentService, decodeCommentId, CompactChatResponseSchema, DeliveryMode, EventService, ProjectService, ServerService, WatchRequestSchema, WatchResponseSchema } from '@plusplusoneplusplus/coc-api';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { DocumentCollection, NativeCronStore, NativeDatabase, NativeWakeupStore, PullRequestChatBindingStore } from '@plusplusoneplusplus/coc-native';
import type { CronEntry } from '../../src/server/cron/cron-types';
import type { WakeupEntry } from '../../src/server/cron/wakeup-types';
import { bareTaskIdForProcess } from '../../src/server/processes/record-pull-request-binding';
import { TriggerStore } from '../../src/server/triggers/trigger-store';
import type { Trigger } from '../../src/server/triggers/trigger-types';
import { resolveCanonicalOriginId } from '@plusplusoneplusplus/coc-shared';
import { GITHUB_TOKEN, startFakeGitHub, type FakeGitHub } from '../helpers/fake-github';
import { writeFakeProgram } from '../helpers/fake-program';
import { everythingInRust } from '../helpers/rust-switches';
import { COC_ENTRY, rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const FAKE = path.resolve(__dirname, '../../../coc-native/rust/core/tests/fixtures/copilot/fake-cli.cjs');
const FAKE_CLAUDE = path.resolve(__dirname, '../fixtures/claude-remote/fake-claude.cjs');
const FAKE_CODEX = path.resolve(__dirname, '../../../coc-native/rust/core/tests/fixtures/codex_client/fake-app-server.mjs');
/** Where `@openai/codex` keeps its native binary, per platform. */
const CODEX_TARGETS: Record<string, [string, string]> = {
    'linux-x64': ['codex-linux-x64', 'x86_64-unknown-linux-musl'],
    'linux-arm64': ['codex-linux-arm64', 'aarch64-unknown-linux-musl'],
    'darwin-x64': ['codex-darwin-x64', 'x86_64-apple-darwin'],
    'darwin-arm64': ['codex-darwin-arm64', 'aarch64-apple-darwin'],
    'win32-x64': ['codex-win32-x64', 'x86_64-pc-windows-msvc'],
    'win32-arm64': ['codex-win32-arm64', 'aarch64-pc-windows-msvc'],
};
const why = rustFrontUnavailable();
const REPO = 'ws-turns';
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

/** How the question starts whether a goal is met. */
const GOAL_CHECK = 'You check whether an AI coding agent has met a goal.';

const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 20_000, interval: 50 });

type Sent = { pid?: number; method?: string; params?: Record<string, unknown> | unknown[] };

/** A server whose chat turns are `owner`'s. */
class Host {
    dir!: string;
    front!: RustFront;

    /** `extra` is added to the environment, and `config` to the settings. */
    constructor(readonly owner: 'server' | 'node', private readonly extra: Record<string, string> = {}, private readonly config = '') {}

    async restart(down = () => {}): Promise<void> {
        await this.front.kill();
        down();
        await this.serve();
    }

    async start(): Promise<void> {
        this.dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-turns-')));
        for (const folder of ['data', 'repo', 'home', 'codex']) {fs.mkdirSync(path.join(this.dir, folder));}
        const platform = `${process.platform}-${process.arch}`;
        writeFakeProgram(path.join(this.dir, 'node_modules/@github', `copilot-sdk-${platform}`, 'prebuilds', platform, 'copilot-runtime'), FAKE);
        const claude = writeFakeProgram(path.join(this.dir, 'claude'), FAKE_CLAUDE);
        // The native binary of `@openai/codex`: coc-server finds it from the entry up, Node by resolving the package.
        const [codexPackage, triple] = CODEX_TARGETS[platform];
        const codexHome = path.join(this.dir, 'node_modules/@openai', codexPackage);
        // The fake is an app-server only: `codex debug models` lists one model.
        const models = { models: [{ slug: 'gpt-5', display_name: 'GPT 5', visibility: 'list', default_reasoning_level: 'medium', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }] }] };
        const codex = path.join(this.dir, 'codex.mjs');
        fs.writeFileSync(codex, `if (process.argv[2] === 'debug') {
    process.stdout.write(${JSON.stringify(JSON.stringify(models))});
} else {
    // A log per process, named in the order they start.
    process.env.FAKE_CODEX_LOG = ${JSON.stringify(path.join(this.dir, 'codex') + path.sep)} + Math.round(performance.timeOrigin * 1000) + '-' + process.pid + '.log';
    await import(${JSON.stringify(pathToFileURL(FAKE_CODEX).href)});
}
`);
        writeFakeProgram(path.join(codexHome, 'vendor', triple, 'bin', 'codex'), codex);
        fs.writeFileSync(path.join(codexHome, 'package.json'), JSON.stringify({ name: `@openai/${codexPackage}` }));
        // Both servers look for the CLI from their own code up; have Node look here instead.
        const entry = path.join(this.dir, 'entry.cjs');
        fs.writeFileSync(entry, `const path = require('path');
const join = path.join;
path.join = (...parts) => parts[2] === '@github' ? join(__dirname, ...parts.slice(1)) : join(...parts);
const Module = require('module');
const resolve = Module._resolveFilename;
Module._resolveFilename = (request, ...rest) => request.startsWith('@anthropic-ai/claude') ? ${JSON.stringify(claude)}
    : request === ${JSON.stringify(`@openai/${codexPackage}/package.json`)} ? ${JSON.stringify(path.join(codexHome, 'package.json'))}
    : resolve(request, ...rest);
require(${JSON.stringify(COC_ENTRY)});
`);
        // Without Node, coc-server also finds Claude Code, and what CoC ships, beside the entry.
        writeFakeProgram(path.join(this.dir, 'node_modules/@anthropic-ai', `claude-agent-sdk-${platform}`, 'claude'), FAKE_CLAUDE);
        const ours = path.join(this.dir, 'node_modules/@plusplusoneplusplus');
        fs.mkdirSync(ours);
        for (const name of ['coc', 'forge']) {fs.symlinkSync(path.resolve(__dirname, '../../..', name), path.join(ours, name), 'junction');}
        fs.writeFileSync(path.join(this.dir, 'data/config.yaml'), 'ralph:\n  enabled: true\n' +
            'defaultProvider: copilot\nclaude:\n  enabled: true\ncodex:\n  enabled: true\ndangerousCommandGuard:\n  enabled: true\nterminal:\n  enabled: false\nskills:\n  autoUpdate: false\n  defaultSkills: []\ncron:\n  enabled: true\n' + this.config);
        await this.serve();
        await this.client(ProjectService).createRepo({ id: REPO, rootPath: path.join(this.dir, 'repo'), name: 'turns' });
        // A start asks CLIs of its own for the models; the last may still be shutting down, which no chat is to count.
        const told = (method: string) => this.sent().filter(line => line.method === method).length;
        await until(() => expect(told('runtime.shutdown')).toBe(told('connect')));
    }

    /** Start the servers, once they are not running. */
    async serve(): Promise<void> {
        this.front = await startRustFront('127.0.0.1', {
            COC_STORE_OWNER_SQLITE: 'server',
            COC_STORE_OWNER_QUEUE: 'server',
            COC_STORE_OWNER_AGENT_TOOLS: 'server',
            COC_STORE_OWNER_SCHEDULES: 'server',
            COC_SERVICE_OWNER_AUTOMATION_SERVICE: 'server',
            COC_TURN_OWNER_COPILOT: this.owner,
            COC_TURN_OWNER_CLAUDE: this.owner,
            COC_TURN_OWNER_CODEX: this.owner,
            HOME: path.join(this.dir, 'home'),
            USERPROFILE: path.join(this.dir, 'home'),
            COPILOT_GITHUB_TOKEN: 'fake',
            FAKE_COPILOT_LOG: path.join(this.dir, 'cli.log'),
            FAKE_COPILOT_LOG_CLI: '1',
            FAKE_COPILOT_LAST_LINE: '1',
            ANTHROPIC_API_KEY: 'fake',
            FAKE_CLAUDE_LOG: path.join(this.dir, 'claude.log'),
            FAKE_CLAUDE_LAST_LINE: '1',
            FAKE_LOG_PARAMS: '1',
            FAKE_CODEX_LAST_LINE: '1',
            ...this.extra,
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

    /** As if the server had stopped before the provider's session was stored. */
    forgetSession(id: string): void {
        this.query('UPDATE processes SET sdk_session_id = NULL, active_provider_session = NULL WHERE id = ? RETURNING id', id);
    }

    turns(id: string): Record<string, unknown>[] {
        return this.query('SELECT * FROM conversation_turns WHERE process_id = ? ORDER BY turn_index', id);
    }

    /** What the CLI of `provider` was told from now on, as text. */
    listen(provider: string): () => string {
        const all = { claude: () => this.claude(), codex: () => [...this.codex().values()].flat() }[provider] ?? (() => this.sent());
        const before = all().length;
        return () => JSON.stringify(all().slice(before));
    }

    chats(): string[] {
        return this.query('SELECT id FROM processes ORDER BY rowid').map(({ id }) => String(id));
    }

    /** All that the database has of a chat, with its JSON read. */
    stored(id: string, racy = false): unknown {
        // A title comes later, on its own; how often a live reply was stored decides the turns' ids.
        const chat = { ...this.chat(id), title: undefined };
        if (racy) {
            // A first turn's style record and a write of the chat's title at
            // about the same time can lose it, whichever server ran the turn.
            const metadata = JSON.parse(String(chat.metadata)) as Record<string, unknown>;
            delete metadata.chatStyleContext;
            chat.metadata = JSON.stringify(metadata);
        }
        const rows = [chat, ...this.turns(id).map(turn => ({
            // coc-server's own delivery names a person's message, Node only one that waited.
            ...turn, id: undefined, relay_request_id: String(turn.relay_request_id).startsWith('pending:') ? null : turn.relay_request_id,
        })), ...this.performance(id)];
        return rows.map(row => Object.fromEntries(Object.entries(row).map(([key, value]) =>
            [key, typeof value === 'string' && /^[[{]/.test(value) ? JSON.parse(value) as unknown : value])));
    }

    /** The chat's turn timings; a server that ran no chat's turn yet has no table for them. */
    performance(id: string): Record<string, unknown>[] {
        const made = this.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'turn_performance'").length > 0;
        return made ? this.query('SELECT * FROM turn_performance WHERE process_id = ? ORDER BY turn_index', id) : [];
    }

    /**
     * What the Copilot CLI has been sent, but for looks at its background tasks, which
     * depend on timing. Node may tell it twice to abort a turn (its run's own abort and
     * `abortTurn`'s), the second one at any time before the next prompt: only the first
     * of a session's aborts since its last prompt is kept.
     */
    sent(): Sent[] {
        return this.sentTo().map(({ cli: _cli, ...line }) => line);
    }

    /**
     * {@link sent} after its first `count` lines, but for what still ends chats of
     * before: the end of a session that was open then, and of a CLI told nothing else.
     * What CLIs without a chat are told comes last, and of those the looks at the plan's
     * usage, which run beside the chat's turns, at any moment of them.
     */
    sentSince(count: number): Sent[] {
        const all = this.sentTo();
        const session = ({ params }: Sent) => (params as { sessionId?: unknown } | undefined)?.sessionId;
        const earlier = new Set(all.slice(0, count).map(session).filter(Boolean));
        const lines = all.slice(count).filter(line => !earlier.has(session(line)));
        const told = new Set(lines.filter(({ method }) => method !== 'runtime.shutdown').map(({ cli }) => cli));
        const chats = new Set(lines.filter(session).map(({ cli }) => cli));
        const usage = new Set(lines.filter(({ method }) => method === 'account.getQuota').map(({ cli }) => cli));
        const kind = (cli: string | undefined) => (chats.has(cli) ? 0 : usage.has(cli) ? 2 : 1);
        const order = [0, 1, 2].flatMap(rank => lines.filter(({ cli }) => told.has(cli) && kind(cli) === rank));
        return order.map(({ cli: _cli, ...line }) => line);
    }

    /** {@link sent}, with the process that was told. */
    private sentTo(): (Sent & { cli?: string })[] {
        const aborted = new Set<unknown>();
        return this.log('cli.log').filter(({ method }) => method !== 'session.tasks.list')
            .filter(({ method, params }) => {
                const session = (params as { sessionId?: unknown } | undefined)?.sessionId;
                if (method === 'session.send') {aborted.delete(session);}
                if (method !== 'session.abort') {return true;}
                if (aborted.has(session)) {return false;}
                aborted.add(session);
                return true;
            });
    }

    /**
     * How the Claude CLI was started for turns and to compact, and what it was
     * sent in them, checks of a goal too: the ones for titles and models have no MCP servers and no hook.
     */
    claude(): Sent[] {
        // By process, in the order they started: Windows soon gives the id of one that ended to another.
        const runs = new Map<unknown, number>();
        const all = this.log('claude.log').map((line, index) => {
            if (line.method === 'start') {runs.set(line.pid, index);}
            return { ...line, pid: runs.get(line.pid) };
        });
        const turns = new Set(all.filter(({ method, params }) => (method === 'start' && Object.values(params!).includes('--mcp-config'))
            || (method === 'user' && JSON.stringify(params).includes(GOAL_CHECK))
            || (method === 'initialize' && JSON.stringify(params).includes('PostCompact'))).map(({ pid }) => pid));
        return all.filter(({ pid }) => turns.has(pid)).map(({ method, params }) => ({
            method,
            params: method === 'start' ? Object.values(params!).map(text => String(text).startsWith('{') ? JSON.parse(String(text)) as unknown : text) : params,
        }));
    }

    claudeTurnPids(): number[] {
        return this.log('claude.log')
            .filter(({ method, params }) => method === 'start' && Object.values(params ?? {}).includes('--mcp-config'))
            .map(({ pid }) => pid!);
    }

    /**
     * What each `codex app-server` that ran chat turns was sent, by process: one
     * line per request, its method and params. The ones for titles have no CoC
     * tools; neither have the ones that check a goal, which count.
     */
    codex(): Map<string, Sent[]> {
        const dir = path.join(this.dir, 'codex');
        const logs = fs.readdirSync(dir).sort().map(name => [name, this.log(path.join('codex', name), line => {
            // `<method>[ config][ <params>]`, or `answer <decision>` and `spawn`.
            const [, method, rest] = /^(\S+)(?: config)?(?: (.*))?$/.exec(line)!;
            return rest === undefined ? { method } : { method, params: rest.startsWith('{') ? JSON.parse(rest) as Record<string, unknown> : [rest] };
        })] as const);
        const tools = ({ method, params }: Sent) => {
            const servers = (params as { config?: { mcp_servers?: object } } | undefined)?.config?.mcp_servers;
            return /^thread\/(start|resume)$/.test(method ?? '') && servers !== undefined && 'coc_llm_tools' in servers;
        };
        return new Map(logs.filter(([, sent]) => sent.some(tools) || JSON.stringify(sent).includes(GOAL_CHECK)));
    }

    /** What the processes of `provider` that were asked for a chat's title were sent. */
    titleRequests(provider: string): unknown[] {
        const asks = (line: unknown) => JSON.stringify(line).includes('as a short title');
        const params = (sent: Sent[]) => sent.map(({ method, params }) => ({ method, params }));
        if (provider === 'codex') {
            const dir = path.join(this.dir, 'codex');
            return fs.readdirSync(dir).sort().map(name => fs.readFileSync(path.join(dir, name), 'utf8').trim().split('\n')).filter(asks);
        }
        const lines = this.log('claude.log');
        const pids = new Set(lines.filter(asks).map(({ pid }) => pid));
        return [...pids].map(pid => params(lines.filter(line => line.pid === pid)));
    }

    private log(name: string, read = (line: string) => JSON.parse(line) as Sent): Sent[] {
        const log = path.join(this.dir, name);
        return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(read) : [];
    }

    async create(text: string, mode = ChatMode.UNSPECIFIED, provider = 'copilot'): Promise<string> {
        const { chat } = await this.client(ChatService).createChat({ repoId: REPO, text, mode, title: 'Turns', model: { provider } });
        await until(() => expect(this.chat(chat!.id)).toBeDefined());
        return chat!.id;
    }

    /** A chat of a kind that CoC starts from somewhere else than the message box. */
    async open(prompt: string, payload: JsonObject, provider = 'copilot'): Promise<string> {
        const { chat } = await this.client(ChatService).createChat({ task: {
            type: 'chat', repoId: REPO, displayName: 'Turns',
            payload: { kind: 'chat', mode: 'ask', prompt, workspaceId: REPO, workingDirectory: path.join(this.dir, 'repo'), provider, ...payload },
        } });
        return chat!.id;
    }

    /** `script` for the shell that CoC runs scripts in: on Windows that is cmd.exe, which has Git's `sh` run it. */
    private shell(script: string): string {
        if (process.platform !== 'win32') {return script;}
        const file = path.join(this.dir, `${createHash('sha256').update(script).digest('hex').slice(0, 12)}.sh`);
        fs.writeFileSync(file, script);
        return `sh "${file}"`;
    }

    /** A task that runs a script, and no agent. */
    async script(script: string, config: JsonObject = {}): Promise<string> {
        const { chat } = await this.client(ChatService).createChat({ task: {
            type: 'run-script', repoId: REPO, displayName: 'Script', config,
            payload: { kind: 'run-script', script: this.shell(script), workingDirectory: path.join(this.dir, 'repo') },
        } });
        return chat!.id;
    }

    /**
     * A chat with scripts around it, all of whose steps are heard: its first
     * script runs, and waits until `watch` listens.
     */
    async scripted(prompt: string, payload: { beforeScript?: string; afterScript?: string; postActions?: JsonObject[] }): Promise<string> {
        const wait = 'touch begun; while [ ! -e go ]; do sleep 0.05; done';
        const id = await this.open(prompt, {
            beforeScript: this.shell(payload.beforeScript ? `${wait}; ${payload.beforeScript}` : wait),
            ...(payload.afterScript ? { afterScript: this.shell(payload.afterScript) } : {}),
            ...(payload.postActions ? { postActions: payload.postActions.map(action => action.type === 'script' ? { ...action, script: this.shell(String(action.script)) } : action) } : {}),
        });
        // One that is stopped before it runs says nothing.
        const begun = path.join(this.dir, 'repo/begun');
        await until(() => expect(fs.existsSync(begun)).toBe(true));
        fs.rmSync(begun);
        return id;
    }

    /** What is told of the scripts around the chat, `count` times; `begun` is called once they are heard. */
    async steps(chatId: string, count: number, begun: () => Promise<unknown> = async () => {}): Promise<JsonObject[]> {
        const go = path.join(this.dir, 'repo/go');
        const steps: JsonObject[] = [];
        const closed = new AbortController();
        const request = fromJson(WatchRequestSchema, { subscriptions: [{ id: 'c', chat: { activity: true, chatId } }] });
        const watching = (async () => {
            for await (const message of this.client(EventService).watch(request, { signal: closed.signal })) {
                const { activity } = toJson(WatchResponseSchema, message) as { activity?: { kind: string; data: { hookStep: JsonObject } } };
                if (activity?.kind === 'heartbeat' && !fs.existsSync(go)) {
                    fs.writeFileSync(go, '');
                    await begun();
                }
                // The first one was told before anybody listened.
                if (activity?.kind === 'hook-step' && !(activity.data.hookStep.step === 'before' && activity.data.hookStep.status === 'running')) {
                    steps.push({ ...activity.data.hookStep, ...('durationMs' in activity.data.hookStep ? { durationMs: 0 } : {}) });
                }
            }
        })().catch((error: unknown) => { if (!closed.signal.aborted) {throw error;} });
        try {
            await Promise.race([until(() => expect(steps).toHaveLength(count)), watching]);
        } finally {
            closed.abort();
            await watching;
            fs.rmSync(go, { force: true });
        }
        return steps;
    }

    read(file: string): string {
        return fs.readFileSync(path.join(this.dir, 'repo', file), 'utf8');
    }

    async send(id: string, text: string, model?: { model?: string; effort?: string }): Promise<void> {
        await this.client(ChatService).sendMessage({ chatId: id, text, workspaceId: REPO, model });
    }

    /** The question the chat waits with, once it does. */
    async question(id: string) {
        return until(async () => {
            const { chat } = await this.client(ChatService).getChat({ id, workspaceId: REPO });
            expect(chat!.pendingQuestions).not.toHaveLength(0);
            return chat!.pendingQuestions[0];
        });
    }

    /** The chat's turn is over, and so is the task it was: what Node does after it is done too. */
    async settled(id: string, status: string, turns: number): Promise<void> {
        await this.reaches(id, () => {
            expect(this.turns(id).filter(turn => !turn.streaming)).toHaveLength(turns);
            expect(this.chat(id).status).toBe(status);
            // Last: before the turn is over, its task may not have started yet.
            expect(this.query("SELECT id FROM queue_tasks WHERE status = 'running'")).toEqual([]);
        });
    }

    /** Wait until `check` holds of the chat; if it never does, the error says what the chat, its tasks and the agents did. */
    async reaches(id: string, check: () => void): Promise<void> {
        try {
            await until(check);
        } catch (error) {
            const found = JSON.stringify({
                owner: this.owner, chat: this.chat(id), turns: this.turns(id),
                tasks: this.query("SELECT * FROM queue_tasks WHERE process_id = ? OR status IN ('running', 'queued')", id),
                agents: this.agentLogs(),
            }, null, 1);
            // A turn that never ends would hold up the chats of every later test.
            await this.client(ChatService).stopChat({ id }).catch(() => undefined);
            throw new Error(`${(error as Error).message}\nThe chat did not get there: ${found}\nIts server: ${this.front.log().slice(-4000)}`, { cause: error });
        }
    }

    /** The end of what the agents' processes were sent, also the ones that {@link claude} and {@link codex} leave out. */
    private agentLogs(): Record<string, string[]> {
        const codex = fs.readdirSync(path.join(this.dir, 'codex')).sort().slice(-4).map(name => path.join('codex', name));
        return Object.fromEntries(['cli.log', 'claude.log', ...codex].filter(name => fs.existsSync(path.join(this.dir, name))).map(name =>
            [name, fs.readFileSync(path.join(this.dir, name), 'utf8').trim().split('\n').slice(-10).map(line => line.length > 600 ? `${line.slice(0, 300)} ... ${line.slice(-300)}` : line)]));
    }

    /** `value` without what differs from run to run. */
    plain<T>(value: T): T {
        // On Windows the folder has backslashes, escaped once more in each JSON text inside another.
        const escaped = [this.dir];
        while (escaped.length < 4) {escaped.unshift(JSON.stringify(escaped[0]).slice(1, -1));}
        const forward = this.dir.replaceAll('\\', '/');
        // Git's shell has `/c/` for `C:/`.
        const folders = [...new Set([...escaped, forward, forward.replace(/^([A-Z]):/, (_, drive: string) => `/${drive.toLowerCase()}`)])];
        return JSON.parse(folders.reduce((text, folder) => text.replaceAll(folder, '<dir>'), JSON.stringify(value))
            .replace(UUID, '<id>')
            // Its name is made of the folder's too, and can end in the digits of a task's id.
            .replace(/(skills-effective[\\/]+)[0-9a-f]+/g, '$1<hash>')
            .replace(/queue_\d+-[a-z0-9]+|\d{13}-[a-z0-9]+/g, '<task>')
            .replace(/coc-attach-\w+/g, 'coc-attach-<x>')
            // Each server has its parser's words.
            .replace(/Malformed JSON: (?:expected \w+ at line \d+ column \d+|Unexpected token .*? is not valid JSON)/g, 'Malformed JSON: <why>')
            .replace(/127\.0\.0\.1:\d+/g, '<address>')
            .replace(/(\*\*Duration:\*\*) \d+ms/g, '$1 0ms')
            .replace(/restart-resume_[0-9a-f]+/g, '<wakeup>')
            // The live reply may be stored by then or not.
            .replace(/"throughTurnIndex":\d+/g, '"throughTurnIndex":0')
            .replace(/seg-[a-z0-9]+-[a-z0-9]+/g, '<segment>')
            .replace(/"((?:generation|queue_wait|wall|ttft)_ms|tps_\w+)":[\d.]+/g, '"$1":0')
            .replace(/Bearer [^"\\]+/g, 'Bearer <token>')
            // A long prompt may be cut in the middle of one.
            .replace(/\d{4}-\d\d-\d\dT[\d:.]+(?:Z|(?=\\+n\[truncated\]))/g, '<time>')) as T;
    }
}

describe.skipIf(why !== undefined).each([
    ['in node', 'node', {}],
    ['in server', 'server', {}],
    ['without a Node server', 'server', { ...everythingInRust(true), COC_SERVER_WITHOUT_NODE: '1' }],
] as const)(`warm project chats with turns %s`, (_, owner, env) => {
    const host = new Host(owner, { COC_SERVICE_OWNER_CHAT_SERVICE: 'server', ...env });
    beforeAll(() => host.start(), 180_000);
    afterAll(() => host.close());

    async function projectWithWarmChat() {
        const projects = host.client(ProjectService);
        const chats = host.client(ChatService);
        const { project } = await projects.createProject({ name: 'Warm', repoIds: [REPO] });
        // Windows soon gives the id of a process that ended to another.
        const before = host.claudeTurnPids().length;
        const { chat } = await chats.createChat({ projectId: project!.id, text: 'hello', mode: ChatMode.ASK, model: { provider: 'claude' } });
        await host.settled(chat!.id, 'completed', 2);
        const pid = await until(() => {
            const found = host.claudeTurnPids()[before];
            expect(found).toBeDefined();
            return found;
        });
        expect(() => process.kill(pid, 0)).not.toThrow();
        return { project: project!.id, chat: chat!.id, pid };
    }

    async function closed(pid: number) {
        await until(() => expect(() => process.kill(pid, 0)).toThrow());
    }

    function addIdleChats(workspace: string) {
        const db = new NativeDatabase(path.join(host.dir, 'data/processes.db'));
        try {
            const insert = db.prepare('INSERT INTO processes (id, workspace_id, type, status, start_time) VALUES (?, ?, ?, ?, ?)');
            for (let i = 0; i < 49; i++) insert.run(`${workspace}-idle-${i}`, workspace, 'chat', 'completed', new Date().toISOString());
        } finally {
            db.close();
        }
    }

    it('closes the warm process when coc-server deletes a chat', async () => {
        const { chat, pid } = await projectWithWarmChat();
        await host.client(ChatService).deleteChat({ id: chat });
        await closed(pid);
    }, 60_000);

    it('closes warm processes when a project is removed, retaining its chats', async () => {
        const { project, chat, pid } = await projectWithWarmChat();
        addIdleChats(project);
        await host.client(ProjectService).deleteProject({ id: project });
        await closed(pid);
        expect(host.chat(chat)).toBeDefined();
    }, 60_000);

    it('closes warm processes when coc-server clears history', async () => {
        const { project, chat, pid } = await projectWithWarmChat();
        addIdleChats(project);
        await host.client(ChatService).updateQueue({ repoId: project, clearHistory: true });
        await closed(pid);
        expect(host.chat(chat)).toBeUndefined();
    }, 60_000);

    it('closes the warm process when coc-server pauses a project', async () => {
        const { project, pid } = await projectWithWarmChat();
        await host.client(ProjectService).updateProject({
            project: { id: project, pausedAt: timestampNow() },
            updateMask: { paths: ['paused_at'] },
        });
        await closed(pid);
    }, 60_000);

    it('deletes a chat that never had a warm process', async () => {
        const id = `never-warm-${owner}`;
        const db = new NativeDatabase(path.join(host.dir, 'data/processes.db'));
        try {
            db.prepare('INSERT INTO processes (id, workspace_id, type, status, start_time) VALUES (?, ?, ?, ?, ?)')
                .run(id, REPO, 'chat', 'completed', new Date().toISOString());
        } finally {
            db.close();
        }
        await host.client(ChatService).deleteChat({ id });
        expect(host.chat(id)).toBeUndefined();
    });
});

describe.skipIf(why !== undefined)(`Copilot chats run by coc-server${why ? ` [skipped: ${why}]` : ''}`, () => {
    const hosts = [new Host('node'), new Host('server')];

    beforeAll(async () => { await Promise.all(hosts.map(host => host.start())); }, 180_000);
    afterAll(async () => { await Promise.all(hosts.map(host => host.close())); });

    /**
     * Do the same on both servers; what `play` answers, what is stored of
     * the chats it made and what the CLI was sent (of the methods in `about`)
     * must match.
     */
    async function same<T>(play: (host: Host) => Promise<T>, about = /./, racy = false): Promise<T> {
        const [node, server] = await Promise.all(hosts.map(async host => {
            const [copilot, claude, codex] = [host.sent().length, host.claude().length, host.codex()];
            const known = new Set(host.chats());
            const seen = await play(host);
            const stored = host.chats().filter(id => !known.has(id)).map(id => host.stored(id, racy));
            const sent = () => host.plain([...host.sentSince(copilot), ...host.claude().slice(claude), ...[...host.codex()].flatMap(([name, lines]) => lines.slice(codex.get(name)?.length ?? 0))]
                .filter(({ method }) => about.test(method ?? '')));
            return { ...host.plain({ seen, stored }), sent };
        }));
        // A look at the plan's usage may still be on its way after the turn.
        await vi.waitFor(() => expect(server.sent()).toEqual(node.sent()), { timeout: 5_000, interval: 100 });
        // Tasks are compared in the order of their times, which a clock that is set back would change.
        const times = () => JSON.stringify(hosts.map(host => host.query('SELECT id, created_at, started_at, completed_at FROM queue_tasks ORDER BY rowid DESC LIMIT 6')));
        expect(server.seen, `the last tasks of both: ${times()}`).toEqual(node.seen);
        expect(server.stored).toEqual(node.stored);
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

    it.each([['copilot', 'fake-large', 'fake-small'], ['claude', 'sonnet', 'haiku'], ['codex', 'gpt-5', 'gpt-5-mini']])('keeps the effort chosen for a %s chat', async (provider, model, other) => {
        const seen = await same(async host => {
            const efforts: unknown[] = [];
            const effort = async (id: string, turns: number) => {
                await host.settled(id, 'completed', turns);
                efforts.push((JSON.parse(String(host.chat(id).metadata)) as { reasoningEffort?: string }).reasoningEffort ?? null);
            };
            const { chat } = await host.client(ChatService).createChat({ repoId: REPO, text: 'hello', title: 'Turns', model: { provider, model, effort: 'low' } });
            const id = chat!.id;
            await until(() => expect(host.chat(id)).toBeDefined());
            await effort(id, 2);
            await host.send(id, 'again');
            await effort(id, 4);
            await host.send(id, 'harder', { effort: 'high' });
            await effort(id, 6);
            await host.send(id, 'and again');
            await effort(id, 8);
            await host.send(id, 'another model', { model: other });
            await effort(id, 10);
            return efforts;
        });
        expect(seen).toEqual(['low', 'low', 'high', 'high', null]);
    }, 60_000);

    it.each([['copilot', undefined], ['copilot', 'auto'], ['codex', undefined]])('runs a %s chat on model %s that has an effort', async (provider, model) => {
        await same(async host => {
            const { chat } = await host.client(ChatService).createChat({ repoId: REPO, text: 'hello', title: 'Turns', model: { provider, model, effort: 'low' } });
            const id = chat!.id;
            await until(() => expect(host.chat(id)).toBeDefined());
            await host.settled(id, 'completed', 2);
            await host.send(id, 'again');
            await host.settled(id, 'completed', 4);
            await host.send(id, 'harder', { effort: 'high' });
            await host.settled(id, 'completed', 6);
            return words(host, id);
        });
    }, 60_000);

    it('shows the error of a turn that failed', async () => {
        await same(async host => {
            const id = await host.create('please fail');
            await until(() => expect(host.chat(id).status).toBe('failed'));
            return host.chat(id).error;
        });
    }, 60_000);

    describe.each(['copilot', 'claude', 'codex'])('a %s chat goes on after a later message', provider => {
        /** The chat's error, and whether it was marked as one that can't go on. */
        async function fails(host: Host, text: string) {
            const id = await host.create('hello', ChatMode.UNSPECIFIED, provider);
            await host.settled(id, 'completed', 2);
            await host.send(id, text);
            await host.settled(id, 'failed', 4);
            const { error, metadata } = host.chat(id);
            expect(JSON.parse(String(metadata))).not.toHaveProperty('stoppedChatResume');
            await host.send(id, 'hello');
            await host.settled(id, 'completed', 6);
            return [String(error), words(host, id)] as const;
        }

        it.each([['failed', 'please fail', /./], ['hit a usage limit', 'hit the limit', /usage limit/]])('%s', async (_name, text, why) => {
            const [error] = await same(host => fails(host, text));
            expect(error).toMatch(why);
        }, 60_000);

        // Node words the error of a program that died in its own way.
        it('ended with its program dying', async () => {
            const [, said] = await fails(hosts[1], 'crash now');
            expect(said.at(-1)).toEqual(['assistant', 'echo: hello']);
        }, 60_000);
    });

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
            await host.reaches(id, () => expect(host.sent().at(-1)?.method).toBe('session.send'));
            await host.client(ChatService).sendMessage({ chatId: id, text: 'hurry up', workspaceId: REPO, delivery: DeliveryMode.STEER });
            await host.settled(id, 'completed', 3);
            return [words(host, id), host.turns(id).map(turn => turn.timeline)];
        });
        expect(JSON.stringify(seen)).toContain('steered: hurry up');
    }, 60_000);

    it.each(['copilot', 'claude', 'codex'])('takes a message sent while the agent of a %s chat starts', async provider => {
        // What is stored depends on whether the agent was ready first.
        const said = await Promise.all(hosts.map(async host => {
            const id = await host.create('please wait', ChatMode.UNSPECIFIED, provider);
            await until(() => expect(host.chat(id).status).toBe('running'));
            // Its session is not known yet.
            await host.client(ChatService).sendMessage({ chatId: id, text: 'hurry up', workspaceId: REPO, delivery: DeliveryMode.STEER });
            await host.settled(id, 'completed', 3);
            return words(host, id);
        }));
        expect(said[1]).toEqual(said[0]);
        expect(JSON.stringify(said)).toContain('steered: hurry up');
    }, 60_000);

    it('fails when a message gets no answer', async () => {
        const seen = await same(async host => {
            const id = await host.create('say nothing');
            await host.settled(id, 'failed', 1);
            return [words(host, id), host.chat(id).error];
        });
        expect(seen[1]).toContain('No response was returned');
    }, 60_000);

    it('fails when a message into the running turn gets no answer', async () => {
        const seen = await same(async host => {
            const id = await host.create('please wait');
            await host.reaches(id, () => expect(host.sent().at(-1)?.method).toBe('session.send'));
            await host.client(ChatService).sendMessage({ chatId: id, text: 'say nothing', workspaceId: REPO, delivery: DeliveryMode.STEER });
            await until(() => expect(host.chat(id).status).toBe('failed'));
            await until(() => expect(host.query("SELECT id FROM queue_tasks WHERE status = 'running'")).toEqual([]));
            return [words(host, id), host.chat(id).error];
        });
        expect(seen[1]).toContain('No response was returned');
        expect(JSON.stringify(seen[0])).toContain('say nothing');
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

    it.each([['approve-once', 'approve-once'], ['deny', 'reject']])('asks before a dangerous command: %s', async (answer, told) => {
        const seen = await same(async host => {
            const id = await host.create('ask permission: rm -rf /', ChatMode.ASK);
            const question = await host.question(id);
            await host.client(ChatService).answerQuestion({ chatId: id, questionId: question.id, answer });
            await host.settled(id, 'completed', 2);
            return [question, words(host, id), host.turns(id)[1].timeline];
        });
        expect(seen[1]).toContainEqual(['assistant', `permission: ${told}`]);
    }, 60_000);

    it('stops a turn', async () => {
        await same(async host => {
            const id = await host.create('please wait');
            await host.reaches(id, () => expect(host.sent().at(-1)?.method).toBe('session.send'));
            await host.client(ChatService).stopChat({ id });
            // Node says that it stopped before it has stored the reply.
            await host.settled(id, 'cancelled', 2);
            await host.send(id, 'after the stop');
            await host.settled(id, 'completed', 4);
            return words(host, id);
        });
    }, 60_000);

    it.each(['copilot', 'claude'])('force-fails a first turn and a follow-up of %s: they stop, and the chat stays failed', async provider => {
        const seen = await same(async host => {
            const waits = async (start: () => Promise<string>) => {
                const before = [host.sent().length, host.claude().length];
                const id = await start();
                await until(() => {
                    if (provider === 'claude') {
                        expect(host.claude().slice(before[1]).map(({ method }) => method)).toContain('user');
                        // The CLI names its session right after it gets the message; a stop
                        // before the server stored it leaves no session to resume, and the
                        // follow-up starts a new one with the transcript instead.
                        expect(host.chat(id).active_provider_session).toBeTruthy();
                    } else {expect(host.sent().slice(before[0]).at(-1)?.method).toBe('session.send');}
                });
                return id;
            };
            const forceFail = async (id: string, turns: number) => {
                await host.client(ChatService).stopChat({ id, forceFail: true, reason: 'Lost' });
                expect(host.chat(id)).toMatchObject({ status: 'failed', error: 'Lost' });
                // The next chat of the repository starts once the turn has ended.
                const next = await host.create('hello', ChatMode.AUTOPILOT);
                await until(() => expect(host.chat(next)?.status).toBe('completed'));
                await host.settled(id, 'failed', turns);
                return host.chat(id).error;
            };
            const id = await waits(() => host.create('please wait', ChatMode.AUTOPILOT, provider));
            const first = await forceFail(id, 2);
            await waits(async () => { await host.send(id, 'please wait'); return id; });
            const second = await forceFail(id, 4);
            return [first, second, words(host, id)];
        }, /^$/);
        expect(seen.slice(0, 2)).toEqual(['Lost', 'Lost']);
    }, 60_000);

    it.each(['copilot', 'claude', 'codex'])('keeps a message sent right after Stop behind the stopped reply of %s', async provider => {
        // Node stores it late when the CLI takes long to end.
        const host = hosts[1];
        const heard = host.listen(provider);
        const id = await host.create('please wait', ChatMode.UNSPECIFIED, provider);
        await until(() => expect(heard()).toContain('please wait'));
        for (const turns of [4, 6]) {
            await host.client(ChatService).stopChat({ id });
            await host.send(id, turns === 4 ? 'please wait' : 'hello');
            await until(() => expect(host.turns(id)).toHaveLength(turns - 1));
            if (turns === 4) {await until(() => expect(heard().split('please wait').length).toBeGreaterThan(2));}
        }
        await host.settled(id, 'completed', 6);
        expect(host.turns(id).map(({ role }) => role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user', 'assistant']);
    }, 60_000);

    it('goes on after a restart: a cut-off chat is told to continue, and a finished one resumes its session', async () => {
        const seen = await same(async host => {
            const done = await host.create('hello');
            await host.settled(done, 'completed', 2);
            const cut = await host.create('please wait');
            await host.reaches(cut, () => expect(host.sent().at(-1)?.method).toBe('session.send'));
            await host.restart();
            await host.settled(cut, 'completed', 3);
            await host.send(done, 'still there?');
            await host.settled(done, 'completed', 4);
            return [words(host, done), words(host, cut)];
            // Two CLIs are asked for their models when the server starts.
        }, /^session\./);
        expect(seen[1][2][1]).toMatch(/^echo: Continue where you left off/);
    }, 90_000);

    it.each(['copilot', 'claude', 'codex'])('a %s chat that was cut off before its session was stored goes on with the next message', async provider => {
        const host = hosts[1];
        const id = await host.create('please wait', ChatMode.UNSPECIFIED, provider);
        await host.reaches(id, () => expect(host.chat(id).sdk_session_id).toBeTruthy());
        await host.restart(() => host.forgetSession(id));
        await host.reaches(id, () => expect(host.chat(id).status).toBe('failed'));
        const heard = host.listen(provider);
        await host.send(id, 'still there?');
        await host.reaches(id, () => expect(host.chat(id).status).toBe('completed'));
        // The new session is told what was said before.
        expect(heard()).toMatch(/please wait.*still there\?/);
        expect(words(host, id).at(-1)).toEqual(['assistant', 'echo: still there?']);
        expect(host.chat(id).sdk_session_id).toBeTruthy();
    }, 90_000);

    describe.each(['copilot', 'claude', 'codex'])('/goal in a %s chat', provider => {
        // Which CLI Node starts for a check depends on what other chats left running.
        const about = provider === 'copilot' ? /^session\./ : /./;
        const timeline = (host: Host, id: string) => host.turns(id).map(turn => turn.timeline);

        it('goes on until the check says that it is met, in a first message and in a later one', async () => {
            const seen = await same(async host => {
                const id = await host.create('/goal use a tool', ChatMode.UNSPECIFIED, provider);
                await host.settled(id, 'completed', 2);
                await host.send(id, '/goal say it twice');
                await host.settled(id, 'completed', 4);
                await host.send(id, 'and then?');
                await host.settled(id, 'completed', 6);
                return [words(host, id), timeline(host, id)];
            }, about);
            expect(JSON.stringify(seen)).toMatch(/Show more\..*That is so\./);
        }, 60_000);

        it.each([['impossible', 'have what never is'], ['without a verdict', 'mumble'], ['failing', 'break it']])('ends or goes on with a check that is %s', async (_name, goal) => {
            await same(async host => {
                const id = await host.create(`/goal ${goal}`, ChatMode.UNSPECIFIED, provider);
                await host.settled(id, 'completed', 2);
                return [words(host, id), timeline(host, id)];
            }, about);
        }, 60_000);

        it('stops while it is checked', async () => {
            const seen = await same(async host => {
                const told = host.listen(provider);
                const id = await host.create('/goal be slow', ChatMode.UNSPECIFIED, provider);
                await until(() => expect(told()).toContain(GOAL_CHECK));
                await host.client(ChatService).stopChat({ id });
                await host.settled(id, 'cancelled', 2);
                // The stop frees the queue first; the chat's output is saved a little later.
                await until(() => expect(host.chat(id).raw_stdout_file_path).toBeTruthy());
                return [words(host, id), timeline(host, id)];
                // Node lets the check go on.
            }, /^session\.(create|send)$|^user$|^thread\/|^turn\/start$/);
            expect(JSON.stringify(seen)).toContain('goal-1');
        }, 60_000);
    });

    describe('Ralph runs', () => {
        describe.each(['copilot', 'claude', 'codex'])('in %s chats', provider => {
            const about = provider === 'copilot' ? /^session\./ : /./;
            const start = async (host: Host, goalSpec: string) => {
                const { ralph } = await host.client(AutomationService).createAutomation({
                    ralph: { kind: { case: 'launch', value: { goalSpec, repoId: REPO, ai: { provider } } } },
                });
                return ralph!.sessionId;
            };
            /** The run with its journal, once it is in `phase` and nothing runs any more. */
            const run = (host: Host, session: string, phase: string) => until(async () => {
                expect(host.query("SELECT id FROM queue_tasks WHERE status IN ('queued', 'running')")).toEqual([]);
                expect(host.query('SELECT process_id FROM conversation_turns WHERE streaming = 1')).toEqual([]);
                const { automations } = await host.client(AutomationService).listAutomations({ repoId: REPO, ralph: true });
                const { id } = automations.find(({ ralph }) => ralph?.id === session)!;
                const { automation } = await host.client(AutomationService).getAutomation({ id });
                expect(automation!.ralph!.phase).toBe(phase);
                return { id, record: automation!.ralph!.record, sections: automation!.ralph!.sections.map(({ iteration, signal }) => [iteration, signal]) };
            });
            /** As {@link same}, with the tasks that were queued and how the chat list groups the chats. */
            const sameRun = <T>(play: (host: Host) => Promise<T>, sent: RegExp) => same(async host => {
                const tasks = () => host.query('SELECT id, type, status, payload, config, error FROM queue_tasks ORDER BY created_at, id');
                const groups = () => host.query('SELECT group_id, type, title, status, hidden, extra, completed_at IS NOT NULL AS ended FROM task_groups ORDER BY rowid');
                const known = new Set([...tasks(), ...groups()].map(({ id, group_id }) => id ?? group_id));
                const seen = await play(host);
                return {
                    seen,
                    tasks: tasks().filter(({ id }) => !known.has(id)),
                    groups: groups().filter(({ group_id }) => !known.has(group_id)).map(group => ({
                        group, members: host.query(`SELECT role, task_id, process_id, item_key, member_index FROM task_group_members WHERE group_id = '${String(group.group_id)}' ORDER BY id`),
                    })),
                };
            }, sent);
            const shown = ({ record, sections }: Awaited<ReturnType<typeof run>>) => ({ record, sections });

            it.each([
                ['to its end', 'Say hello', 3],
                ['with a second loop for a gap', 'Say hello without a gap', 5],
                ['with a final check that has to say it again', 'Say hello, garbled', 3],
                ['with a final check whose result is no JSON at first', 'Say hello, mangled', 3],
            ])('goes %s', async (_name, goal, chats) => {
                await sameRun(async host => {
                    const before = host.chats().length;
                    const session = await start(host, goal);
                    const ended = await run(host, session, 'complete');
                    expect(host.chats()).toHaveLength(before + chats);
                    return shown(ended);
                }, about);
            }, 90_000);

            it('waits for an answer, goes on with it and opens the pull request', async () => {
                await sameRun(async host => {
                    const session = await start(host, 'Paint it, unclear');
                    const asked = await run(host, session, 'awaiting-input');
                    await host.client(AutomationService).runAutomation({
                        id: asked.id, ralphAction: { case: 'ralphInput', value: { answers: [{ values: ['Red, please'] }] } },
                    });
                    const ended = await run(host, session, 'complete');
                    await host.client(AutomationService).runAutomation({ id: asked.id, ralphAction: { case: 'ralphSubmitPr', value: {} } });
                    const submitted = await run(host, session, 'complete');
                    expect(JSON.stringify(submitted.record)).toContain('https://github.com/a/b/pull/1');
                    return [asked, ended, submitted].map(shown);
                }, about);
            }, 90_000);

            it('says why it broke', async () => {
                await sameRun(async host => shown(await run(host, await start(host, 'Be broken'), 'executing')), about);
            }, 90_000);

            it.each([
                ['an iteration', 'Be endless', 1, '<coc-ralph-instructions>', 'executing'],
                ['the final check', 'Be patient', 3, '`final-check` section', 'complete'],
            ])('ends when the user stops %s', async (_name, goal, chats, prompt, phase) => {
                await sameRun(async host => {
                    const before = host.chats().length;
                    const told = host.listen(provider);
                    const session = await start(host, goal);
                    // It has its prompt, so the stop meets a turn that runs.
                    const id = await until(() => {
                        const made = host.chats().slice(before);
                        expect(made).toHaveLength(chats);
                        expect(told()).toContain(prompt);
                        // Until Claude Code speaks, its session has an id that the server made up.
                        if (provider === 'claude') {expect(host.chat(made.at(-1)!).sdk_session_id).toBe('sess-fake-1');}
                        return made.at(-1)!;
                    });
                    await host.client(ChatService).stopChat({ id });
                    const ended = await until(async () => {
                        const seen = await run(host, session, phase);
                        expect(seen.record!.completion).toMatchObject({ reason: 'user-stopped' });
                        expect(JSON.stringify(seen.record!.finalChecks ?? [])).not.toMatch(/"status":"(queued|running)"/);
                        return seen;
                    });
                    return shown(ended);
                }, /^session\.(create|send)$|^user$|^thread\/|^turn\/start$/);
            }, 90_000);

            it('grows out of a chat', async () => {
                await sameRun(async host => {
                    const id = await host.open('hello', {}, provider);
                    await host.settled(id, 'completed', 2);
                    await host.client(AutomationService).createAutomation({
                        ralph: { kind: { case: 'promote', value: { chatId: id, repoId: REPO, extraGuidance: 'Be short.' } } },
                    });
                    await host.settled(id, 'completed', 4);
                    return words(host, id);
                }, about);
            }, 60_000);

            it('starts with a talk about its goal', async () => {
                await sameRun(async host => {
                    const id = await host.open('hello', { context: { ralph: { phase: 'grilling', originalGoal: 'hello' } } }, provider);
                    await host.settled(id, 'completed', 2);
                    await host.send(id, 'and then?');
                    await host.settled(id, 'completed', 4);
                    return words(host, id);
                }, about);
            }, 60_000);

            it('keeps the goal that an interview wrote, until the talk goes on', async () => {
                await sameRun(async host => {
                    const { ralph } = await host.client(AutomationService).createAutomation({
                        ralph: { kind: { case: 'launch', value: { goalSpec: 'hello', repoId: REPO, entryPoint: 'grill', ai: { provider } } } },
                    });
                    const id = ralph!.chatId;
                    const goal = async (turns: number) => {
                        await host.settled(id, 'completed', turns);
                        const { ralphGoal: kept, goalFilePath: file } = JSON.parse(String(host.chat(id).metadata));
                        return { kept, text: file && fs.readFileSync(file, 'utf8') };
                    };
                    const asked = await goal(2);
                    await host.send(id, 'write the goal');
                    const written = await goal(4);
                    expect(written).toMatchObject({ kept: { turnIndex: 3 }, text: expect.stringContaining('Say hello') });
                    await host.send(id, 'and then?');
                    return [asked, written, await goal(6), words(host, id)];
                }, about);
            }, 60_000);
        });
    });

    const NOTE = { context: { noteChat: { notePath: 'Plans/a.md', noteTitle: 'A' } } };

    it.each<[string, JsonObject]>([
        ['a commit', { context: { commitChat: { commitHash: 'abc123', commitMessage: 'Fix it' } } }],
        ['a note', NOTE],
        ['a note, in autopilot', { ...NOTE, mode: 'autopilot' }],
        ['comments on a diff', { context: { resolveDiffCommentsMulti: { files: [{ storageKey: 'k', commentIds: ['c1'], filePath: 'a.ts' }], wsId: REPO, oldRef: 'a', newRef: 'b' } } }],
        ['a new task file', { context: { taskGeneration: { targetFolder: 'parser', name: 'Split it' } } }],
    ])('runs the first message of a chat about %s', async (_name, payload) => {
        for (const provider of ['copilot', 'claude']) {
            const seen = await same(async host => {
                const id = await host.open('hello', payload, provider);
                await host.settled(id, 'completed', 2);
                await host.send(id, 'and then?');
                await host.settled(id, 'completed', 4);
                return words(host, id);
            });
            expect(seen[1][1]).not.toBe('');
        }
    }, 120_000);

    it.each([['copilot', 'ask permission: rm -rf /', 'reject'], ['claude', 'ask danger', 'deny']])('refuses a dangerous command in a note chat: %s', async (provider, prompt, told) => {
        const seen = await same(async host => {
            const id = await host.open(prompt, NOTE, provider);
            await host.settled(id, 'completed', 2);
            return words(host, id);
        });
        expect(seen[1][1]).toContain(told);
    }, 60_000);

    describe('with scripts around the first message', () => {
        const skill = (name: string, prompt?: string) => ({ type: 'skill', skillName: name, ...(prompt ? { prompt } : {}) });
        const script = (text: string) => ({ type: 'script', script: text });

        it('runs them in order, and an agent for a skill', async () => {
            const [seen] = await same(async host => {
                const folder = path.join(host.dir, 'repo/.github/skills/tidy');
                fs.mkdirSync(folder, { recursive: true });
                fs.writeFileSync(path.join(folder, 'SKILL.md'), '---\nname: tidy\n---\nTidy <up>.\n');
                const id = await host.scripted('say <a> & b', {
                    beforeScript: 'echo before >> order',
                    afterScript: 'echo after >> order; echo out; echo err >&2',
                    postActions: [script('echo action >> order; exit 3'), skill('tidy', 'please use a tool'), skill('missing'), script('cat order')],
                });
                const steps = await host.steps(id, 11);
                await host.settled(id, 'completed', 2);
                // The next message has none.
                await host.send(id, 'and then?');
                await host.settled(id, 'completed', 4);
                return [steps, words(host, id), host.read('order')] as const;
            });
            const ended = seen.filter(({ status }) => status !== 'running');
            expect(ended.map(({ step, status, output }) => [step, status, output])).toEqual([
                ['before', 'done', undefined],
                ['after', 'done', 'out\nerr'],
                ['post-action-0', 'failed', ''],
                ['post-action-1', 'done', expect.any(String)],
                ['post-action-2', 'failed', 'Skill "missing" not found'],
                ['post-action-3', 'done', 'before\nafter\naction'],
            ]);
        }, 60_000);

        it('runs the others too when the turn failed', async () => {
            const [, error] = await same(async host => {
                const id = await host.scripted('please fail', { afterScript: 'echo after', postActions: [script('echo action')] });
                const steps = await host.steps(id, 5);
                await until(() => expect(host.chat(id).status).toBe('failed'));
                return [steps, host.chat(id).error] as const;
            });
            expect(error).not.toContain('script');
        }, 60_000);

        it('asks no agent when the script before failed', async () => {
            const [steps, error] = await same(async host => {
                const id = await host.scripted('hello', { beforeScript: 'echo no >&2; exit 1', afterScript: 'echo after', postActions: [script('echo action')] });
                const told = await host.steps(id, 3);
                await until(() => expect(host.chat(id).status).toBe('failed'));
                return [told, host.chat(id).error] as const;
            });
            expect(error).toBe('Before-script failed: no');
            expect(steps.map(({ step, status }) => [step, status])).toEqual([['before', 'failed'], ['after', 'running'], ['after', 'done']]);
        }, 60_000);

        it('ends the script that runs when the chat is stopped', async () => {
            const host = hosts[1];
            const before = host.sent().length;
            const id = await host.scripted('hello', { beforeScript: 'sleep 600', afterScript: 'echo after' });
            const steps = await host.steps(id, 3, () => host.client(ChatService).stopChat({ id }));
            expect(steps.map(({ step, status }) => [step, status])).toEqual([['before', 'failed'], ['after', 'running'], ['after', 'done']]);
            await until(() => expect(host.chat(id).status).toBe('cancelled'));
            expect(host.sent().slice(before).filter(({ method }) => method === 'session.create')).toEqual([]);
        }, 60_000);
    });

    describe('a task that runs a script', () => {
        it.each<[string, string, JsonObject, string, string?]>([
            ['answers what it said', 'pwd; echo err >&2', {}, 'completed'],
            ['says how it failed', 'echo half; exit 4', {}, 'failed', 'Exit code 4'],
            ['ends at its time limit', 'exec sleep 600', { timeoutMs: 300 }, 'failed', 'Timed out after 0.3 s'],
        ])('%s', async (_name, script, config, status, error) => {
            const seen = await same(async host => {
                const id = await host.script(script, config);
                await host.settled(id, status, 2);
                return { words: words(host, id), error: host.chat(id).error };
            });
            expect(seen.words[1][1]).toContain('**Script:**');
            if (error) {expect(seen.error).toBe(error);}
        }, 60_000);

        it('ends with what it started when it is stopped', async () => {
            await same(async host => {
                // One program that goes on. A shell stopped while it starts another, as in
                // a loop with `sleep`, says so on Windows, and then only one server's chat has that.
                fs.writeFileSync(path.join(host.dir, 'repo/beat.cjs'), "let beat = 0; setInterval(() => require('fs').writeFileSync('beat', String(++beat)), 50);");
                const id = await host.script(`"${process.execPath.replaceAll('\\', '/')}" beat.cjs & wait`);
                await until(() => expect(host.read('beat')).not.toBe(''));
                await host.client(ChatService).stopChat({ id });
                await host.settled(id, 'cancelled', 2);
                const last = host.read('beat');
                await new Promise(resolve => setTimeout(resolve, 300));
                expect(host.read('beat')).toBe(last);
            });
        }, 60_000);

        it('gives a script the same environment', async () => {
            await same(async host => {
                const id = await host.script("env | sed 's/=.*//' | sort");
                await host.settled(id, 'completed', 2);
                return words(host, id);
            });
        }, 60_000);
    });

    it('resolves the comments that the AI says it addressed', async () => {
        const target = { repoId: REPO, kind: 'file', key: 'plan.md' };
        const seen = await same(async host => {
            const comments = host.client(CommentService);
            const ids: string[] = [];
            for (const comment of ['first', 'second']) {
                const made = await comments.createComment({ target, data: {
                    filePath: 'plan.md', comment, status: 'open', selectedText: 'a', selection: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 2 },
                } });
                // The id over the API holds the target too; the AI is given the last part.
                ids.push(JSON.parse(Buffer.from(made.comment!.id, 'base64url').toString()).at(-1));
            }
            const id = await host.open(`call tool resolve_comment ${JSON.stringify({ commentId: ids[0], summary: 'Done' })}`, {
                context: { resolveComments: { documentUri: 'plan.md', documentContent: 'a', filePath: 'plan.md', wsId: REPO, commentIds: ids } },
            });
            await host.settled(id, 'completed', 2);
            const { comments: after } = await comments.listComments({ target });
            return after.map(({ data }) => [data!.comment, data!.status]);
        });
        expect(seen).toEqual([['first', 'resolved'], ['second', 'open']]);
    }, 60_000);

    it('resolves every comment on a diff when the AI names none', async () => {
        const target = { repoId: REPO, kind: 'diff', key: '' };
        const seen = await same(async host => {
            const comments = host.client(CommentService);
            const { comment } = await comments.createComment({ target, data: {
                filePath: 'a.ts', comment: 'why?', status: 'open', selectedText: 'a',
                selection: { diffLineStart: 1, diffLineEnd: 1, side: 'added', startColumn: 1, endColumn: 2 },
                context: { filePath: 'a.ts', oldRef: 'a', newRef: 'b', repositoryId: REPO },
            } });
            const { key: storageKey, commentId } = decodeCommentId(comment!.id)!;
            const id = await host.open('hello', {
                context: { resolveDiffCommentsMulti: { files: [{ storageKey, commentIds: [commentId], filePath: 'a.ts' }], wsId: REPO, oldRef: 'a', newRef: 'b' } },
            });
            await host.settled(id, 'completed', 2);
            const { comments: after } = await comments.listComments({ target: { ...target, key: storageKey } });
            return after.map(({ data }) => [data!.comment, data!.status]);
        });
        expect(seen).toEqual([['why?', 'resolved']]);
    }, 60_000);

    describe.each(['copilot', 'claude'])('compacts a %s chat', provider => {
        // Which CLI Node compacts on depends on what other chats left running.
        const about = provider === 'copilot' ? /^session\./ : /./;
        const compact = (host: Host, chatId: string, instructions = '') =>
            host.client(ChatService).compactChat({ chatId, instructions });

        it('that is idle, and goes on with it', async () => {
            const seen = await same(async host => {
                const id = await host.create('hello', ChatMode.UNSPECIFIED, provider);
                await host.settled(id, 'completed', 2);
                const { chat: _, ...answer } = toJson(CompactChatResponseSchema, await compact(host, id, 'keep the names'));
                await host.settled(id, 'completed', 3);
                await host.send(id, 'still there?');
                await host.settled(id, 'completed', 5);
                return [answer, words(host, id)];
            }, about);
            expect(JSON.stringify(seen)).toContain('Context compacted — removed ');
            expect(JSON.stringify(seen)).toContain('echo: still there?');
        }, 60_000);

        it('once its running turn is over', async () => {
            const seen = await same(async host => {
                const id = await host.create(provider === 'claude' ? 'ask danger' : 'ask permission: rm -rf /', ChatMode.ASK, provider);
                const question = await host.question(id);
                await compact(host, id);
                await host.client(ChatService).answerQuestion({ chatId: id, questionId: question.id, answer: 'deny' });
                await host.settled(id, 'completed', 3);
                return words(host, id);
            }, about);
            expect(seen[2][1]).toContain('Context compacted');
        }, 60_000);

        it('and says why it could not', async () => {
            const seen = await same(async host => {
                const id = await host.create('hello', ChatMode.UNSPECIFIED, provider);
                await host.settled(id, 'completed', 2);
                const error = await compact(host, id, 'fail').then(() => 'none', (reason: Error) => reason.message);
                await host.settled(id, 'completed', 2);
                return error;
            }, about);
            expect(seen).toContain('Failed to compact SDK session: ');
        }, 60_000);
    });

    it('compacts a Codex chat immediately after its reply', async () => {
        const seen = await same(async host => {
            const before = host.codex();
            const id = await host.create('hello', ChatMode.UNSPECIFIED, 'codex');
            await host.settled(id, 'completed', 2);
            const entry = [...host.codex()].find(([name, lines]) =>
                lines.slice(before.get(name)?.length ?? 0).some(({ method }) => method === 'turn/start'));
            expect(entry).toBeDefined();
            const pid = Number(/-(\d+)\.log$/.exec(entry![0])?.[1]);
            expect(pid).toBeGreaterThan(0);
            expect(() => process.kill(pid, 0)).not.toThrow();
            await host.client(ChatService).compactChat({ chatId: id });
            await host.settled(id, 'completed', 3);
            await until(() => expect(() => process.kill(pid, 0)).toThrow());
            return words(host, id);
        }, /^$/);
        expect(seen[2][1]).toContain('Context compacted');
    }, 60_000);

    it('says when Claude had nothing to compact', async () => {
        await same(async host => {
            const id = await host.create('stream', ChatMode.UNSPECIFIED, 'claude');
            await host.settled(id, 'completed', 2);
            await host.client(ChatService).compactChat({ chatId: id, instructions: 'nothing' });
            await host.settled(id, 'completed', 3);
        });
    }, 60_000);

    describe('Claude', () => {
        /** A chat whose turn waits, its message with the CLI, which may be asked for its context usage since. Its session has the CLI's own id by then:
         *  a chat stopped before that could not go on with the made-up one. */
        const waiting = async (host: Host) => {
            const before = host.claude().length;
            const id = await host.create('please wait', ChatMode.UNSPECIFIED, 'claude');
            await host.reaches(id, () => {
                expect(host.claude().slice(before).map(({ method }) => method)).toContain('user');
                expect(host.chat(id).sdk_session_id).toBe('sess-fake-1');
            });
            return id;
        };

        it('answers a first message and goes on with the session', async () => {
            const seen = await same(async host => {
                const id = await host.create('stream', ChatMode.UNSPECIFIED, 'claude');
                await host.settled(id, 'completed', 2);
                await host.send(id, 'use a tool');
                await host.settled(id, 'completed', 4);
                return [words(host, id), host.turns(id).map(turn => turn.timeline)];
            });
            expect((seen[0] as unknown[][]).map(turn => turn[1])).toEqual(['stream', 'Hello there', 'use a tool', 'listed']);
        }, 60_000);

        it('shows the error of a turn that failed', async () => {
            const seen = await same(async host => {
                const id = await host.create('please fail', ChatMode.UNSPECIFIED, 'claude');
                await until(() => expect(host.chat(id).status).toBe('failed'));
                return host.chat(id).error;
            });
            expect(seen).toContain('error_during_execution');
        }, 60_000);

        it('takes a message into the running turn', async () => {
            const seen = await same(async host => {
                const id = await waiting(host);
                await host.client(ChatService).sendMessage({ chatId: id, text: 'hurry up', workspaceId: REPO, delivery: DeliveryMode.STEER });
                await host.settled(id, 'completed', 3);
                return words(host, id);
            });
            expect(JSON.stringify(seen)).toContain('steered: hurry up');
        }, 60_000);

        it('asks before a dangerous command', async () => {
            const seen = await same(async host => {
                const id = await host.create('ask danger', ChatMode.ASK, 'claude');
                const question = await host.question(id);
                await host.client(ChatService).answerQuestion({ chatId: id, questionId: question.id, answer: 'approve-once' });
                await host.settled(id, 'completed', 2);
                return [question, words(host, id)];
            });
            expect(JSON.stringify(seen[1])).toContain('allow');
        }, 60_000);

        it('stops a turn', async () => {
            await same(async host => {
                const id = await waiting(host);
                await host.client(ChatService).stopChat({ id });
                await host.settled(id, 'cancelled', 2);
                await host.send(id, 'after the stop');
                await host.settled(id, 'completed', 4);
                return words(host, id);
            });
        }, 60_000);
    });

    describe('Codex', () => {
        /** How many turns the app-servers were asked to start. */
        const starts = (host: Host) => [...host.codex().values()].flat().filter(({ method }) => method === 'turn/start').length;
        /** A chat whose turn waits, started on the app-server. Node steers into a session it knows. */
        const waiting = async (host: Host) => {
            const before = starts(host);
            const id = await host.create('please wait', ChatMode.UNSPECIFIED, 'codex');
            await host.reaches(id, () => {
                expect(starts(host)).toBe(before + 1);
                expect(host.chat(id).sdk_session_id).toBeTruthy();
            });
            return id;
        };

        it('answers a first message and goes on with the thread', async () => {
            const seen = await same(async host => {
                const id = await host.create('stream', ChatMode.UNSPECIFIED, 'codex');
                await host.settled(id, 'completed', 2);
                await host.send(id, 'and more');
                await host.settled(id, 'completed', 4);
                return [words(host, id), host.turns(id).map(turn => turn.timeline)];
            });
            expect((seen[0] as unknown[][])[1][1]).toContain('done');
        }, 60_000);

        it('stores the calls of a turn that changes files', async () => {
            await same(async host => {
                const id = await host.create('write files', ChatMode.UNSPECIFIED, 'codex');
                await host.settled(id, 'completed', 2);
                return [words(host, id), host.turns(id).map(turn => turn.timeline)];
            }, /./, true);
        }, 60_000);

        it('shows the error of a turn that failed', async () => {
            const seen = await same(async host => {
                const id = await host.create('please fail', ChatMode.UNSPECIFIED, 'codex');
                await until(() => expect(host.chat(id).status).toBe('failed'));
                return host.chat(id).error;
            });
            expect(seen).toContain('model refused');
        }, 60_000);

        it('takes a message into the running turn', async () => {
            const seen = await same(async host => {
                const id = await waiting(host);
                await host.client(ChatService).sendMessage({ chatId: id, text: 'hurry up', workspaceId: REPO, delivery: DeliveryMode.STEER });
                await host.settled(id, 'completed', 3);
                return words(host, id);
            }, /./, true);
            expect(JSON.stringify(seen)).toContain('steered: hurry up');
        }, 60_000);

        it.each([['approve-once', 'accept'], ['deny', 'decline']])('asks before a dangerous command: %s', async (answer, told) => {
            const seen = await same(async host => {
                const id = await host.create('approve this', ChatMode.ASK, 'codex');
                const question = await host.question(id);
                await host.client(ChatService).answerQuestion({ chatId: id, questionId: question.id, answer });
                await host.settled(id, 'completed', 2);
                return [question, words(host, id)];
            }, /./, true);
            expect(seen[1]).toContainEqual(['assistant', `decision:${told}`]);
        }, 60_000);

        it('stops a turn', async () => {
            await same(async host => {
                const id = await waiting(host);
                await host.client(ChatService).stopChat({ id });
                await host.settled(id, 'cancelled', 2);
                await host.send(id, 'after the stop');
                await host.settled(id, 'completed', 4);
                return words(host, id);
            });
        }, 60_000);
    });
});

describe.skipIf(why).each([
    ['a Node server behind it', {}],
    ['no Node server', { ...everythingInRust(true), COC_SERVER_WITHOUT_NODE: '1' }],
] as [string, Record<string, string>][])(`coc-server with %s, ended during replies${why ? ` [skipped: ${why}]` : ''}`, (_, env) => {
    const host = new Host('server', env);
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    beforeAll(() => host.start(), 60_000);
    afterAll(() => host.close());

    /**
     * A Copilot, a Claude and a Codex chat in the middle of a reply, what the first two
     * started for it, and a command that an earlier reply of the first left running.
     */
    async function busy() {
        const shells = () => (host.sent() as { shell?: { pid: number } }[]).flatMap(({ shell }) => shell?.pid ?? []);
        const server = await host.create('leave a real server running', ChatMode.ASK, 'copilot');
        await host.settled(server, 'completed', 2);
        const { backgroundCommands: [left] } = (await host.client(ChatService).getChat({ id: server })).chat!;
        const children = () => (host.log('claude.log') as { child?: number }[]).flatMap(({ child }) => child ?? []);
        const before = [shells().length, children().length];
        const heard = host.listen('codex');
        await host.send(server, 'start a shell');
        const chats = [
            server,
            await host.create('start a child', ChatMode.ASK, 'claude'),
            await host.create('please wait', ChatMode.ASK, 'codex'),
        ];
        const pids = await until(() => {
            expect([shells().length, children().length]).toEqual(before.map(count => count + 1));
            expect(heard()).toContain('please wait');
            // A chat goes on after a restart in its agent's session, which is stored while the turn runs.
            expect(chats.map(id => Boolean(host.chat(id).sdk_session_id))).toEqual([true, true, true]);
            return [shells().at(-1)!, children().at(-1)!, host.claudeTurnPids().at(-1)!];
        });
        expect(pids.map(alive)).toEqual([true, true, true]);
        return { chats, pids, left: left.pid };
    }

    it.each(['stopped', 'restarted', 'killed'])('ends its agents and what they started when it is %s, and the chats go on later', async how => {
        const { chats, pids, left } = await busy();
        // The stand-ins exit as soon as the server is gone: let the watcher have seen their commands.
        if (how === 'killed') {await new Promise(resolve => setTimeout(resolve, 3_000));}
        const stop = async () => {
            // Windows can only kill.
            if (how === 'stopped') {process.kill(host.front.pid, 'SIGTERM');} else {await host.client(ServerService).restartServer({});}
        };
        await (how === 'killed' ? host.front.kill() : host.front.endedBy(stop));
        if (how === 'restarted' || (how === 'stopped' && process.platform !== 'win32')) {expect(pids.map(alive)).toEqual([false, false, false]);}
        await until(() => expect(pids.map(alive)).toEqual([false, false, false]));
        expect(alive(left)).toBe(true);
        process.kill(left, 'SIGKILL');
        expect(chats.map(id => host.chat(id).status)).toEqual(['running', 'running', 'running']);
        await host.serve();
        for (const id of chats) {
            // What the agent had said stays before the restart's own message.
            await until(() => {
                expect(host.chat(id)).toMatchObject({ status: 'completed' });
                expect(host.turns(id).at(-2)?.content).toContain('Continue where you left off');
            });
        }
    }, 90_000);
});

describe.skipIf(why !== undefined).each([
    ['Node', 'node'],
    ['coc-server', 'server'],
] as const)(`work nobody waits for after a turn of %s${why ? ` [skipped: ${why}]` : ''}`, (_, owner) => {
    const host = new Host(owner);
    beforeAll(() => host.start(), 60_000);
    afterAll(() => host.close());

    const line = (id: string) => (JSON.parse(String(host.chat(id).metadata)) as { liveStatus?: { text: string } }).liveStatus?.text;
    const commands = async (id: string) => (await host.client(ChatService).getChat({ id })).chat!.backgroundCommands;
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

    it('shows a command that a chat left running until it exits or is stopped', async () => {
        const leave = async () => {
            const id = await host.create('leave a real server running');
            await host.settled(id, 'completed', 2);
            await until(() => expect(line(id)).toMatch(/^Reply finished · still running: /));
            const [command] = await commands(id);
            expect(alive(command.pid)).toBe(true);
            return { id, pid: command.pid };
        };
        const [exits, stopped] = [await leave(), await leave()];
        process.kill(exits.pid, 'SIGKILL');
        await until(() => expect(line(exits.id)).toBeUndefined());
        expect(await commands(exits.id)).toEqual([]);

        expect(line(stopped.id)).toBeDefined();
        await host.client(ChatService).stopChat({ id: stopped.id });
        expect(alive(stopped.pid)).toBe(false);
        expect(await commands(stopped.id)).toEqual([]);
        await until(() => expect(line(stopped.id)).toBeUndefined());
        expect(host.chat(stopped.id).status).toBe('completed');
    }, 60_000);

    it('stops the work of a task that is marked failed', async () => {
        const id = await host.create('please wait', ChatMode.AUTOPILOT);
        await host.reaches(id, () => expect(host.sent().at(-1)?.method).toBe('session.send'));
        await host.client(ChatService).stopChat({ id, forceFail: true, reason: 'Lost' });
        expect(host.chat(id)).toMatchObject({ status: 'failed', error: 'Lost' });
        const next = await host.create('hello', ChatMode.AUTOPILOT);
        await until(() => expect(host.chat(next)?.status).toBe('completed'));
        await host.settled(id, 'failed', 2);
        expect(host.turns(id)[1].streaming).toBeFalsy();
    }, 60_000);
});

describe.skipIf(why !== undefined).each(['node', 'server'] as const)(`messages coc-server sends itself, turns by %s${why ? ` [skipped: ${why}]` : ''}`, owner => {
    const host = new Host(owner);

    beforeAll(() => host.start(), 180_000);
    afterAll(() => host.close());

    /** Rows for the server to find at its next start. */
    function timers(add: (crons: NativeCronStore<CronEntry>, wakeups: NativeWakeupStore<WakeupEntry>) => void): void {
        const db = new NativeDatabase(path.join(host.dir, 'data/processes.db'));
        try {
            add(new NativeCronStore<CronEntry>(db), new NativeWakeupStore<WakeupEntry>(db));
        } finally {
            db.close();
        }
    }
    const wakeup = (id: string, processId: string, due: number): WakeupEntry => ({
        id, processId, prompt: `wake ${id}`, model: null, status: 'pending', createdAt: new Date().toISOString(),
        firesAt: new Date(Date.now() + due).toISOString(), firedAt: null, failureReason: null, workspaceId: REPO,
    });
    const said = (id: string) => host.turns(id).filter(({ role }) => role === 'user').map(({ content }) => String(content));

    it('runs a cron and a wake-up as turns of their chat', async () => {
        const id = await host.create('hello');
        await host.settled(id, 'completed', 2);
        await host.front.kill();
        timers((crons, wakeups) => {
            crons.insert({
                id: 'look', processId: id, description: 'Look', intervalMs: 3_600_000, status: 'active', createdAt: new Date().toISOString(), lastTickAt: null,
                nextTickAt: new Date(Date.now() - 1000).toISOString(), tickCount: 0, consecutiveFailures: 0, expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
                pausedReason: null, prompt: 'cron says', model: null, workspaceId: REPO,
            });
            // Due after a slow start too: what is overdue at the start has no order.
            wakeups.insert(wakeup('soon', id, 10_000));
        });
        await host.serve();
        await host.settled(id, 'completed', 6);
        // Both are due when the server took more than two seconds to start, and then either may come first.
        const turns = host.turns(id).filter(({ role }) => role === 'user').map(turn => [String(turn.content), JSON.parse(String(turn.turn_source ?? 'null')) as unknown]);
        expect(turns.sort(([a], [b]) => String(a).localeCompare(String(b))))
            .toEqual([['cron says', { source: 'cron', cronId: 'look' }], ['hello', null], ['wake soon', { source: 'wakeup', wakeupId: 'soon' }]]);
        await until(() => {
            expect(host.query('SELECT tick_count, consecutive_failures FROM crons')).toEqual([{ tick_count: 1, consecutive_failures: 0 }]);
            expect(host.query('SELECT status FROM wakeups')).toEqual([{ status: 'fired' }]);
        });
        expect(host.query("SELECT display_name FROM queue_tasks WHERE display_name LIKE '[Cron]%'")).toEqual([{ display_name: '[Cron] Look' }]);
    }, 60_000);

    it('delivers each message once however often the servers are killed', async () => {
        const chats: string[] = [];
        for (let n = 0; n < 3; n++) {
            const id = await host.create(`chat ${n}`);
            await host.settled(id, 'completed', 2);
            chats.push(id);
        }
        await host.front.kill();
        const names = chats.map((_, n) => [`first${n}`, `second${n}`]);
        timers((_, wakeups) => chats.forEach((id, n) => names[n].forEach(name => wakeups.insert(wakeup(name, id, 0)))));
        // Longer and longer, so that each kill finds the messages further on their way.
        const steps = new Set<string>();
        for (const ms of [0, 20, 40, 80, 120, 200, 400, 800]) {
            await host.serve();
            await new Promise(resolve => setTimeout(resolve, ms));
            await host.front.kill();
            const [{ n }] = host.query("SELECT COUNT(*) AS n FROM queue_tasks WHERE id LIKE 'pending-%'");
            steps.add(`${String(n)} tasks, ${chats.flatMap(said).length - chats.length} turns`);
        }
        await host.serve();
        await until(() => expect(host.query("SELECT id FROM wakeups WHERE status = 'pending'")).toEqual([]));
        await until(() => expect(host.query("SELECT id FROM queue_tasks WHERE status IN ('queued', 'running')")).toEqual([]));
        for (const [n, id] of chats.entries()) {
            // A turn that was cut off goes on with a message of its own.
            const messages = said(id).slice(1).filter(text => !text.startsWith('Continue where you left off'));
            expect(messages.sort(), [...steps].join('; ')).toEqual(names[n].map(name => `wake ${name}`));
            expect(JSON.parse(String(host.chat(id).metadata)).__pendingMessages ?? []).toEqual([]);
        }
        expect(steps.size).toBeGreaterThan(1);
    }, 180_000);
});

describe.skipIf(why !== undefined).each(['node', 'server'] as const)(`messages a person sends, turns by %s${why ? ` [skipped: ${why}]` : ''}`, owner => {
    const server = new Host(owner, { COC_SERVICE_OWNER_CHAT_SERVICE: 'server' });

    beforeAll(() => server.start(), 180_000);
    afterAll(() => server.close());

    it('start the next turn', async () => {
        const id = await server.create('hello');
        await server.settled(id, 'completed', 2);
        const chats = server.client(ChatService);
        const text = { name: 'notes.txt', mimeType: 'text/plain', data: new TextEncoder().encode('what the file says') };
        const { message, delivery } = await chats.sendMessage({
            chatId: id, workspaceId: REPO, text: 'and now?', mode: ChatMode.ASK, attachments: [text], options: { chatStyle: 'terse' },
        });
        await server.settled(id, 'completed', 4);
        await expect(chats.sendMessage({ chatId: id, workspaceId: REPO, text: 'x', mode: ChatMode.AUTOPILOT, options: { modeBoundary: 'yes', chatStyle: 'odd' } }))
            .rejects.toThrow('chatStyle');
        const told = server.sent().filter(({ method }) => method === 'session.send');
        expect(delivery).toMatchObject({ processId: id, turnIndex: 2, delivery: 'queued' });
        expect(message!.attachments).toMatchObject([{ name: 'notes.txt', mimeType: 'text/plain', sizeBytes: 18n }]);
        expect(server.turns(id).map(({ role, mode }) => [role, mode])).toEqual([['user', 'autopilot'], ['assistant', null], ['user', 'ask'], ['assistant', null]]);
        expect(JSON.parse(String(server.chat(id).metadata))).toMatchObject({ mode: 'ask', previousMode: 'autopilot', chatStyle: 'terse' });
        expect(told).toHaveLength(2);
        expect(JSON.stringify(told[1])).toContain('Selected style: Terse.');
        expect(message!.id).toBe('t2');
        expect(JSON.stringify(told.at(-1))).toContain('what the file says');
    }, 60_000);

    it('get their turns in the order they were sent', async () => {
        const id = await server.create('hello');
        for (const text of ['one', 'two', 'three']) {await server.send(id, text);}
        await until(() => expect(server.query("SELECT id FROM queue_tasks WHERE status IN ('queued', 'running')")).toEqual([]));
        await server.settled(id, 'completed', 8);
        expect(server.turns(id).filter(({ role }) => role === 'user').map(({ content }) => content)).toEqual(['hello', 'one', 'two', 'three']);
    }, 60_000);

    it('come once however often the servers are killed and the client sends them again', async () => {
        const id = await server.create('hello');
        await server.settled(id, 'completed', 2);
        const texts: string[] = [];
        const steps = new Set<string>();
        for (const ms of [0, 5, 10, 20, 40, 80, 160, 400]) {
            const text = `message after ${ms}`;
            texts.push(text);
            const send = () => server.client(ChatService).sendMessage({ chatId: id, workspaceId: REPO, text, idempotencyKey: text });
            const first = send().then(() => 'answered', () => 'cut off');
            await new Promise(resolve => setTimeout(resolve, ms));
            await server.front.kill();
            steps.add(`${await first}, ${server.turns(id).some(({ content }) => String(content).endsWith(text)) ? 'a turn' : 'no turn'}`);
            await server.serve();
            await send();
            await until(() => {
                expect(server.query("SELECT id FROM queue_tasks WHERE status IN ('queued', 'running')")).toEqual([]);
                expect(server.chat(id).status).toMatch(/completed|failed/);
            });
        }
        const said = server.turns(id).filter(({ role }) => role === 'user').map(({ content }) => String(content));
        // A turn that was cut off goes on with a message of its own.
        expect(said.filter(text => !text.startsWith('Continue where you left off')), [...steps].join('; ')).toEqual(['hello', ...texts]);
        expect(steps.size).toBeGreaterThan(1);
    }, 240_000);
});

/** Without Node, coc-server gives the agents what Node had in its own environment. */
describe.skipIf(why !== undefined)(`the Git of agents without a Node server${why ? ` [skipped: ${why}]` : ''}`, () => {
    it.each(['copilot', 'claude', 'codex'])('uses the connected GitHub account in a %s chat', async provider => {
        const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-agents-git-')), 'git.log');
        const host = new Host('server', { ...everythingInRust(true), COC_SERVER_WITHOUT_NODE: '1', FAKE_GIT_LOG: log });
        try {
            await host.start();
            fs.writeFileSync(path.join(host.dir, 'data/accounts.json'), JSON.stringify({ version: 1, accounts: [{ id: 'github:github.com/me', provider: 'github', host: 'github.com', login: 'me', source: 'pat', addedAt: '2026-01-01T00:00:00.000Z' }] }));
            fs.rmSync(log, { force: true });
            const id = await host.create('hello', ChatMode.UNSPECIFIED, provider);
            await host.settled(id, 'completed', 2);
            // A CLI that only names the chat runs no Git.
            const settings = fs.readFileSync(log, 'utf8').trim().split('\n').flatMap(line => JSON.parse(line) as [string, string][]);
            expect(settings).toContainEqual(['credential.https://github.com.helper', expect.stringContaining('git-credential --data-dir')]);
        } finally {
            await host.close();
            fs.rmSync(path.dirname(log), { recursive: true, force: true });
        }
    }, 180_000);
});

describe.skipIf(why !== undefined).each([
    ['a Node server', {}],
    ['no Node server', { ...everythingInRust(true), COC_SERVER_WITHOUT_NODE: '1' }],
])(`pull request fixes with %s${why ? ` [skipped: ${why}]` : ''}`, (_, env) => {
    /**
     * A chat whose pull request fails, watched by coc-server.
     * `kills`: after how many ms each run is cut off, or by which query once it finds a row.
     */
    async function fixed(kills: readonly (number | string)[]) {
        const github = await startFakeGitHub([{ number: 4, title: 'Change', head: '4'.repeat(40), base: 'f'.repeat(40), diff: '', createdAt: '2026-03-01T00:00:00Z', ci: 'broken' }]);
        const host = new Host('server', { COC_STORE_OWNER_PR_WATCHES: 'server', COC_TEST_GITHUB_API: github.url, ...env });
        try {
            await host.start();
            const id = await host.create('hello');
            await host.settled(id, 'completed', 2);
            await host.front.kill();
            const remoteUrl = 'https://github.com/acme/app.git';
            const cwd = path.join(host.dir, 'repo');
            execFileSync('git', ['init', '-q'], { cwd });
            execFileSync('git', ['remote', 'add', 'origin', remoteUrl], { cwd });
            fs.writeFileSync(path.join(host.dir, 'data/providers.json'), JSON.stringify({ providers: { github: { token: GITHUB_TOKEN } } }));
            const originId = resolveCanonicalOriginId({ remoteUrl, workspaceId: REPO });
            const at = (ms: number) => new Date(Date.now() + ms).toISOString();
            const db = new NativeDatabase(path.join(host.dir, 'data/processes.db'));
            try {
                new PullRequestChatBindingStore(db).bind(originId, '4', bareTaskIdForProcess(id));
                new TriggerStore(db).insert({
                    id: 'watch', workspaceId: REPO, processId: id, status: 'active', inFlight: false, createdAt: at(0), expiresAt: at(86_400_000), lastTickAt: null, nextTickAt: at(-1000), revision: 1,
                    event: { type: 'condition-monitor', monitor: 'ci-failure', originId, prId: '4', pollIntervalMs: 3_600_000, lastSeenChecks: {} },
                    action: { type: 'send-message', processId: id, prompt: 'Fix it', mode: 'autopilot' },
                } as Trigger);
            } finally {
                db.close();
            }
            for (const when of kills) {
                await host.serve();
                if (typeof when === 'number') {await new Promise(resolve => setTimeout(resolve, when));}
                else {await vi.waitFor(() => expect(host.query(when)).not.toEqual([]), { timeout: 60_000, interval: 1 });}
                await host.front.kill();
            }
            await host.serve();
            const watch = () => host.query('SELECT in_flight, event FROM triggers')[0];
            await until(() => {
                // One whose turn was cut off counts as failed.
                expect(String(watch().event)).toMatch(/Repair (completed|failed)/);
                expect(host.query("SELECT id FROM queue_tasks WHERE status IN ('queued', 'running')")).toEqual([]);
            });
            const names = (value: unknown) => JSON.parse(JSON.stringify(value).replaceAll(id, 'CHAT').replace(UUID, 'UUID').replace(/20\d\d-\d\d-\d\dT[\d:.]+Z/g, 'TIME')) as Record<string, unknown>;
            const event = names(JSON.parse(String(watch().event)));
            return {
                inFlight: watch().in_flight,
                event,
                said: host.turns(id).filter(({ role }) => role === 'user').map(({ content, turn_source: source, relay_request_id: receipt }) =>
                    names({ content, source: JSON.parse(String(source ?? 'null')) as unknown, receipt })),
                tasks: host.query("SELECT priority, status FROM queue_tasks WHERE json_extract(payload, '$.context.triggerId') = 'watch'"),
            };
        } finally {
            await host.close();
            await github.close();
        }
    }

    it('come once, ahead of other work, and are followed to their end', async () => {
        const server = await fixed([]);
        expect(server.inFlight).toBe(0);
        expect(server.event).toMatchObject({ repairStatus: expect.stringContaining('Repair completed') });
        expect(server.said).toHaveLength(2);
        expect(server.said[1]).toMatchObject({ content: expect.stringContaining('CI for PR #4 is failing'), source: { source: 'trigger', triggerId: 'watch' } });
        expect(server.tasks).toEqual([{ priority: 'high', status: 'completed' }]);
    }, 120_000);

    it.each([
        { cutOff: 'however often the servers are killed', kills: [50, 200, 400, 600, 900] },
        // The watch looks again only in an hour.
        { cutOff: 'when the servers are killed before the chat has it', kills: [`SELECT 1 FROM triggers WHERE event LIKE '%"state":"pending"%'`] },
    ])('come once $cutOff', async ({ kills }) => {
        const { said } = await fixed(kills);
        expect(said.filter(({ source }) => source !== null)).toHaveLength(1);
    }, 180_000);
});

describe.skipIf(why !== undefined)(`what follows a turn${why ? ` [skipped: ${why}]` : ''}`, () => {
    const ORIGIN = 'https://github.com/acme/app.git';
    let github: FakeGitHub;
    let hosts: Host[];

    beforeAll(async () => {
        const pull = { title: 'Change', base: 'f'.repeat(40), diff: '', createdAt: '2026-03-01T00:00:00Z', ci: 'broken' as const };
        github = await startFakeGitHub([4, 5].map(number => ({ ...pull, number, head: String(number).repeat(40) })));
        hosts = ['node', 'server'].map(owner => new Host('server', {
            COC_STORE_OWNER_TURN_AFTER: owner,
            COC_SERVICE_OWNER_CHAT_SERVICE: 'server',
            COC_STORE_OWNER_PR_WATCHES: 'server',
            COC_TEST_GITHUB_API: github.url,
        }));
        await Promise.all(hosts.map(async host => {
            await host.start();
            const cwd = path.join(host.dir, 'repo');
            execFileSync('git', ['init', '-q'], { cwd });
            execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd });
            fs.writeFileSync(path.join(host.dir, 'data/providers.json'), JSON.stringify({ providers: { github: { token: GITHUB_TOKEN } } }));
        }));
    }, 180_000);
    afterAll(async () => {
        await Promise.all((hosts ?? []).map(host => host.close()));
        await github?.close();
    });

    const metadata = (host: Host, id: string) => JSON.parse(String(host.chat(id).metadata)) as Record<string, JsonObject | undefined>;
    const said = (host: Host, id: string) => host.turns(id).map(({ content }) => String(content).split('\n').at(-1));
    /** What `play` answers, which has to be the same whoever does what follows. */
    async function same<T>(play: (host: Host) => Promise<T>): Promise<T> {
        const [node, server] = await Promise.all(hosts.map(async host => host.plain(await play(host))));
        expect(server).toEqual(node);
        return server;
    }

    it('keeps the plan file that the first turn of an Ask chat wrote', async () => {
        const seen = await same(async host => {
            const asked = await host.create('write a plan', ChatMode.ASK);
            const worked = await host.create('write a plan', ChatMode.AUTOPILOT);
            const later = await host.create('hello', ChatMode.ASK);
            await host.settled(later, 'completed', 2);
            await host.send(later, 'write a plan');
            await host.settled(later, 'completed', 4);
            for (const id of [asked, worked]) {await host.settled(id, 'completed', 2);}
            return [asked, worked, later].map(id => metadata(host, id).planFilePath ?? null);
        });
        expect(seen).toEqual(['/notes/fix.plan.md', null, null]);
    }, 60_000);

    it.each(['claude', 'codex'])('asks %s for a title as text only', async provider => {
        const seen = await same(async host => {
            const before = host.titleRequests(provider).length;
            await host.settled(await host.create('hello', ChatMode.UNSPECIFIED, provider), 'completed', 2);
            await until(() => expect(host.titleRequests(provider).length).toBeGreaterThan(before));
            return host.titleRequests(provider).slice(before);
        });
        expect(JSON.stringify(seen)).toContain(provider === 'claude' ? '"--tools",""' : String.raw`\"sandbox\":\"read-only\"`);
    }, 60_000);

    it.each(['first', 'later'])('compacts a full chat after its %s turn, before the message that waits', async turn => {
        const seen = await same(async host => {
            const waits = async () => [...host.codex().values()].flat().filter(({ method, params }) => method === 'turn/start' && JSON.stringify(params).includes('please wait')).length;
            const before = await waits();
            const id = await host.create(turn === 'first' ? 'please wait' : 'hello', ChatMode.UNSPECIFIED, 'codex');
            if (turn === 'later') {
                await host.settled(id, 'completed', 2);
                await host.send(id, 'please wait');
            }
            await until(async () => expect(await waits()).toBe(before + 1));
            const session = await until(() => {
                const { sdk_session_id: session } = host.chat(id);
                expect(session).toBeTruthy();
                return String(session);
            });
            const sessions = path.join(host.dir, 'home/.codex/sessions/2026/01/01');
            fs.mkdirSync(sessions, { recursive: true });
            fs.writeFileSync(path.join(sessions, `rollout-2026-01-01T00-00-00-${session}.jsonl`),
                JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { total_tokens: 20 }, model_context_window: 1000 } } }) + '\n');
            const chats = host.client(ChatService);
            await chats.updateChat({ chat: { id, autoCompact: { enabled: true, thresholdTokens: 5n } }, updateMask: { paths: ['auto_compact'] } });
            await chats.sendMessage({ chatId: id, text: 'and then?', workspaceId: REPO, delivery: DeliveryMode.QUEUE });
            await chats.sendMessage({ chatId: id, text: 'hurry up', workspaceId: REPO, delivery: DeliveryMode.STEER });
            // The chat is still full after the second message.
            await host.settled(id, 'completed', turn === 'first' ? 7 : 9);
            const { compaction, autoCompact } = metadata(host, id);
            return { said: said(host, id), compaction: compaction?.state, autoCompact: { ...autoCompact, taskId: undefined }, tasks: host.query('SELECT status FROM queue_tasks WHERE process_id = ?', id) };
        });
        expect(seen.compaction).toBe('completed');
        const compacted = expect.stringContaining('Context compacted');
        expect(seen.said.slice(-4)).toEqual([compacted, 'and then?', 'echo: and then?', compacted]);
    }, 90_000);

    it.each([['4', 'its watch was deleted'], ['5', 'its pull request has a new commit']])('drops a waiting fix of pull request %s when %s', async prId => {
        const pull = github.pulls.find(({ number }) => String(number) === prId)!;
        const originId = resolveCanonicalOriginId({ remoteUrl: ORIGIN, workspaceId: REPO });
        const automations = (host: Host) => host.client(AutomationService);
        const watch = (host: Host, id: string) => JSON.parse(String(host.query('SELECT event FROM triggers WHERE process_id = ?', id)[0].event)) as JsonObject;
        // Busy until its card is answered.
        const chats = await Promise.all(hosts.map(async host => {
            const id = await host.create('ask permission: rm -rf /', ChatMode.ASK);
            const { id: question } = await host.question(id);
            const db = new NativeDatabase(path.join(host.dir, 'data/processes.db'));
            try {
                new PullRequestChatBindingStore(db).bind(originId, prId, bareTaskIdForProcess(id));
            } finally {
                db.close();
            }
            const { automation } = await automations(host).createAutomation({
                repoId: REPO, chatId: id, automation: { triggers: [{ kind: { case: 'pullRequest', value: { originId, prId } } }] },
            });
            const set = (state: AutomationState) => automations(host).updateAutomation({ automation: { id: automation!.id, state }, updateMask: { paths: ['state'] } });
            const every = (ms: number) => host.query(`UPDATE triggers SET event = json_set(event, '$.pollIntervalMs', ${ms}) WHERE process_id = ?`, id);
            // A new watch looks in a minute, and one that goes on after its interval: once now, then in an hour.
            await set(AutomationState.PAUSED);
            every(1000);
            await set(AutomationState.ACTIVE);
            every(3_600_000);
            await until(() => expect(JSON.stringify(metadata(host, id).__pendingMessages ?? [])).toContain('is failing'));
            if (prId === '4') {await automations(host).deleteAutomation({ id: automation!.id });}
            return { id, question };
        }));
        if (prId === '5') {pull.head = '6'.repeat(40);}
        const seen = await same(async host => {
            const { id, question } = chats[hosts.indexOf(host)];
            await host.client(ChatService).answerQuestion({ chatId: id, questionId: question, answer: 'deny' });
            await host.settled(id, 'completed', 2);
            await until(() => expect(String(watch(host, id).repairStatus)).toContain('Skipped an outdated fix request'));
            return { said: said(host, id), waiting: metadata(host, id).__pendingMessages ?? [], status: watch(host, id).repairStatus };
        });
        expect(seen.said).toHaveLength(2);
    }, 90_000);
});

describe.skipIf(why !== undefined)(`results of project threads${why ? ` [skipped: ${why}]` : ''}`, () => {
    const FAR = '22222222-2222-4222-8222-222222222222';

    /** Two chats whose threads ended while nothing ran. */
    async function told(kills: readonly number[] = []) {
        const host = new Host('server');
        try {
            await host.start();
            const chats = [await host.create('first'), await host.create('second')];
            for (const id of chats) {await host.settled(id, 'completed', 2);}
            await host.front.kill();
            const names = (text: unknown) => String(text).replaceAll(chats[0], 'FIRST').replaceAll(chats[1], 'SECOND')
                .replace(/thread-report-[0-9a-f]{64}/g, 'RECEIPT');
            const runs: [string, string, string][] = [
                // One that failed is not held back, and takes the other along.
                ['fine', chats[0], 'completed'], ['broken', chats[0], 'failed'], ['stopped', chats[1], 'cancelled'],
            ];
            const db = new NativeDatabase(path.join(host.dir, 'data/processes.db'));
            try {
                const links = new DocumentCollection<Record<string, unknown>>(db, 'remote-project-chats');
                for (const [id, parentProcessId, outcome] of runs) {
                    const link = {
                        id, projectId: REPO, serverId: 'far', serverLabel: 'Far', sandboxId: id, workspaceId: `sandbox-${id}`, title: id, state: 'started',
                        processId: `queue_${id}`, parentProcessId, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', report: { state: 'stopped' },
                    };
                    const report = { projectId: REPO, parentProcessId, key: `run:${outcome}:2026-01-01T00:00:00.000Z`, outcome, summary: `${id} says`, serverIdentity: FAR, link };
                    links.put(REPO, id, { ...link, reportPendingRuns: [{ report, attempts: 0 }] });
                }
            } finally {
                db.close();
            }
            const left = () => host.query("SELECT json FROM documents WHERE collection = 'remote-project-chats'")
                .map(({ json }) => (JSON.parse(String(json)) as { reportPendingRuns?: unknown[] }).reportPendingRuns?.length ?? 0);
            const progress = () => JSON.stringify([left(), host.query("SELECT id FROM documents WHERE collection = 'chat-message-receipts'"),
                host.query('SELECT status FROM queue_tasks'), host.query('SELECT COUNT(*) FROM conversation_turns')]);
            for (const ms of kills) {
                const before = progress();
                await host.serve();
                // Results are looked at every ten seconds.
                await vi.waitFor(() => expect(progress()).not.toBe(before), { timeout: 15_000, interval: 5 });
                await new Promise(resolve => setTimeout(resolve, ms));
                await host.front.kill();
            }
            await host.serve();
            await vi.waitFor(() => {
                expect(left()).toEqual([0, 0, 0]);
                expect(host.query("SELECT id FROM queue_tasks WHERE status IN ('queued', 'running')")).toEqual([]);
            }, { timeout: 60_000, interval: 100 });
            return chats.map(id => host.turns(id).slice(2).filter(turn => turn.role === 'user' || turn.display_only)
                .map(turn => ({ role: turn.role, receipt: names(turn.relay_request_id), content: names(turn.content) }))
                // A turn that was cut off goes on with a message of its own.
                .filter(({ content }) => !content.startsWith('Continue where you left off')));
        } finally {
            await host.close();
        }
    }

    it('come as one message, or as a notice when a run was stopped', async () => {
        const [first, second] = await told();
        expect(first).toHaveLength(1);
        expect(first[0].content).toMatch(/broken says[^]*fine says/);
        expect(second).toEqual([{ role: 'assistant', receipt: 'RECEIPT-notice', content: expect.stringContaining('stopped') }]);
    }, 180_000);

    it('come once however often the servers are killed', async () => {
        const [first, second] = await told([0, 0, 30, 100]);
        expect(first.map(({ content }) => ['fine says', 'broken says'].filter(text => content.includes(text)))).toEqual([['fine says', 'broken says']]);
        expect(second).toHaveLength(1);
    }, 240_000);
});

describe.skipIf(why !== undefined)(`messages agents send${why ? ` [skipped: ${why}]` : ''}`, () => {
    /** A host whose turns, and the tools of their agents, are `sender`'s. */
    const hostOf = (sender: 'node' | 'server') => new Host(sender, { COC_STORE_OWNER_AGENT_TOOLS: sender });
    /** The messages in a chat that it got from others, with who sent them. */
    const got = (host: Host, id: string) => host.turns(id).filter(turn => turn.role === 'user' && turn.turn_index !== 0)
        .map(turn => ({ content: String(turn.content), from: JSON.parse(String(turn.turn_source ?? 'null')) as unknown }))
        .filter(({ content }) => !content.startsWith('Continue where you left off'));

    it('arrive the same from turns in coc-server and in Node', async () => {
        const play = async (sender: 'node' | 'server') => {
            const host = hostOf(sender);
            try {
                await host.start();
                // Ones that only read can run at the same time.
                const lead = await host.create('hello', ChatMode.ASK);
                await host.settled(lead, 'completed', 2);
                const other = await host.create('idle', ChatMode.ASK);
                await host.settled(other, 'completed', 2);
                let turns = 2;
                const call = async (tool: string, args: object, busy = false) => {
                    await host.send(lead, `call tool ${tool} ${JSON.stringify(args)}`);
                    turns += 2;
                    await until(() => {
                        const done = host.turns(lead).filter(turn => !turn.streaming);
                        expect(done).toHaveLength(turns);
                        if (!busy) {expect(host.query("SELECT id FROM queue_tasks WHERE status IN ('queued', 'running')")).toEqual([]);}
                    });
                    return JSON.parse(String(host.turns(lead)[turns - 1].content).replace('tool said: ', '')) as Record<string, unknown>;
                };
                const answers = [await call('send_message', { thread: other, content: 'one' })];
                await host.settled(other, 'completed', 4);
                answers.push(
                    await call('send_message', { thread: other, content: 'two', mode: 'autopilot', effort: 'high' }),
                    await call('send_message', { thread: 'queue_none', content: 'lost' }),
                    await call('send_message', { thread: other, content: ' ' }),
                    await call('send_message', { content: 'Look at it', title: 'Look', model: 'fake-large' }),
                );
                const started = String(answers[4].thread);
                await until(() => expect(host.chat(started)?.status, String(host.chat(started)?.error)).toBe('completed'));

                const busy = await host.create('please wait', ChatMode.ASK);
                await until(() => expect(host.sent().at(-1)).toMatchObject({ method: 'session.send', params: { prompt: expect.stringMatching(/please wait$/) } }));
                answers.push(await call('send_message', { thread: busy, content: 'hurry up' }, true));
                await until(() => expect(host.chat(busy).status).toBe('completed'));

                const stopped = await host.create('please wait', ChatMode.ASK);
                await until(() => expect(host.sent().at(-1)).toMatchObject({ method: 'session.send', params: { prompt: expect.stringMatching(/please wait$/) } }));
                answers.push(await call('cancel_thread', { thread: stopped }, true));
                await until(() => expect(host.chat(stopped).status).toBe('cancelled'));

                const names = [[lead, 'LEAD'], [other, 'OTHER'], [started, 'NEW'], [busy, 'BUSY'], [stopped, 'STOPPED']]
                    .flatMap(([id, name]) => [[id, name], [bareTaskIdForProcess(id), name]]);
                const chats = [other, started, busy, stopped].map(id => ({ said: got(host, id), first: host.turns(id)[0].content, mode: (JSON.parse(String(host.chat(id).metadata)) as { mode: unknown }).mode }));
                // Rust knows the turn of a queued message only once it starts.
                return host.plain(JSON.parse(names.reduce((text, [id, name]) => text.replaceAll(id, name), JSON.stringify({ answers, chats }))
                    .replace(/"turnIndex":-?\d+/g, '"turnIndex":0'))) as { answers: Record<string, unknown>[]; chats: { said: { content: string }[] }[] };
            } finally {
                await host.close();
            }
        };
        const [node, server] = await Promise.all([play('node'), play('server')]);
        expect(server).toEqual(node);
        expect(server.answers.map(answer => answer.delivery)).toEqual(['queued', 'queued', undefined, undefined, undefined, 'steered', undefined]);
        expect(server.chats.map(({ said }) => said.map(({ content }) => content))).toEqual([['one', 'two'], [], ['hurry up'], []]);
    }, 180_000);

    it('come once however often the servers are killed', async () => {
        const host = hostOf('server');
        try {
            await host.start();
            const lead = await host.create('hello', ChatMode.ASK);
            await host.settled(lead, 'completed', 2);
            const other = await host.create('idle', ChatMode.ASK);
            await host.settled(other, 'completed', 2);
            // Not those of what the lead itself is sent.
            const receipts = () => host.query("SELECT id FROM documents WHERE collection = 'chat-message-receipts' AND json_extract(json, '$.chatId') = ?", other).length;
            const kills = [0, 0, 20, 50, 100, 200, 400];
            const steps = new Set<string>();
            for (const [n, ms] of kills.entries()) {
                const before = receipts();
                await host.send(lead, `call tool send_message ${JSON.stringify({ thread: other, content: `message ${n}` })}`);
                // One that joins the turn the other chat went on with is in the chat at once, without a receipt.
                const arrived = () => receipts() > before || got(host, other).some(({ content }) => content === `message ${n}`);
                await vi.waitFor(() => expect(arrived(), JSON.stringify(host.turns(lead).slice(-2))).toBe(true), { timeout: 20_000, interval: 2 });
                await new Promise(resolve => setTimeout(resolve, ms));
                await host.front.kill();
                const [{ tasks }] = host.query("SELECT COUNT(*) AS tasks FROM queue_tasks WHERE id LIKE 'pending-%'");
                steps.add(`${String(tasks)} tasks, ${got(host, other).length} turns after ${n + 1}`);
                await host.serve();
            }
            await vi.waitFor(() => {
                expect(host.query("SELECT id FROM queue_tasks WHERE status IN ('queued', 'running')")).toEqual([]);
                expect(JSON.parse(String(host.chat(other).metadata)).__pendingMessages ?? []).toEqual([]);
                expect(got(host, other).length).toBeGreaterThanOrEqual(kills.length);
            }, { timeout: 60_000, interval: 100 });
            expect(got(host, other).map(({ content }) => content).sort(), [...steps].join('; ')).toEqual(kills.map((_, n) => `message ${n}`));
        } finally {
            await host.close();
        }
    }, 240_000);
});

describe.skipIf(why !== undefined)(`dreams${why ? ` [skipped: ${why}]` : ''}`, () => {
    /** What both steps get as their answer: the analyzer reads the candidates, the critic the decisions. */
    const FOUND = JSON.stringify({
        candidates: [{
            category: 'skill-or-prompt-improvement',
            sourceRanges: [{ processId: 'queue_talk', startTurnIndex: 0, endTurnIndex: 1 }],
            observedPattern: 'The user repeatedly restates code review constraints before asking for reviews.',
            whyItMatters: 'Repeated setup increases review friction and makes automated review behavior less consistent.',
            recommendation: 'Harden the code-review skill to include the recurring review constraints by default.',
            expectedImpact: 'Review requests become shorter while preserving high-signal review behavior.',
            confidence: 0.94,
            notAlreadyCoveredRationale: 'Existing review guidance does not encode this recurring setup pattern.',
        }],
        decisions: [{ candidateIndex: 0, verdict: 'accept', rationale: 'Repeated, source-linked and actionable.' }],
    });
    // Never idle long enough at first: a loaded server looks for an idle repo late, when a test's own dream is due.
    const settings = `dreams:\n  enabled: true\n  minIdleMs: ${Number.MAX_SAFE_INTEGER}\n`;
    const hosts = [
        new Host('server', { FAKE_COPILOT_SAYS: FOUND }, settings),
        // No Node server: coc-server says when a dream is due, queues it and runs it.
        new Host('server', { ...everythingInRust(true), COC_SERVER_WITHOUT_NODE: '1', FAKE_COPILOT_SAYS: FOUND }, settings),
    ];

    beforeAll(async () => {
        await Promise.all(hosts.map(async host => {
            await host.start();
            const data = path.join(host.dir, 'data');
            fs.cpSync(path.resolve(__dirname, '../../../forge/resources/bundled-skills/dream'), path.join(data, 'skills/dream'), { recursive: true });
            fs.mkdirSync(path.join(data, 'repos', REPO), { recursive: true });
            fs.writeFileSync(path.join(data, 'repos', REPO, 'preferences.json'), JSON.stringify({ dreams: { enabled: true } }));
        }));
    }, 180_000);
    afterAll(async () => { await Promise.all(hosts.map(host => host.close())); });

    /** A finished chat to dream about. */
    async function talk(host: Host, id: string, answer = 'I will focus only on material defects.', on = '2026-06-10'): Promise<void> {
        const store = new SqliteProcessStore({ dbPath: path.join(host.dir, 'data/processes.db') });
        const at = new Date(`${on}T00:00:00.000Z`);
        try {
            await store.addProcess({
                id, type: 'chat', promptPreview: 'Review it', fullPrompt: 'Review it', status: 'completed', startTime: at, endTime: at,
                metadata: { type: 'chat', workspaceId: REPO },
                conversationTurns: [
                    { role: 'user', content: 'Review this with the strict no-style-comments policy again.', timestamp: at, turnIndex: 0, timeline: [] },
                    { role: 'assistant', content: answer, timestamp: at, turnIndex: 1, timeline: [] },
                ],
            });
        } finally {
            store.close();
        }
    }

    const plain = <T>(host: Host, value: T): T => host.plain(JSON.parse(JSON.stringify(value)
        .replace(/dream-(run|card)-\d+-[a-z0-9]+(-[0-9a-f]{8})?/g, '<$1>')) as T);

    /** Wait for the dream that `start` starts on both hosts, and compare all it left. */
    async function dreams(start: (host: Host) => Promise<unknown>, status: string): Promise<{ chats: Record<string, unknown>[][]; documents: string[] }> {
        const [first, other] = await Promise.all(hosts.map(async host => {
            const known = new Set(host.chats());
            const asked = host.sent().length;
            await start(host);
            const made = () => host.chats().filter(id => !known.has(id));
            await until(() => {
                expect(made().map(id => host.chat(id)).filter(({ type }) => type === 'dream-run').map(chat => [chat.status, status === 'completed' ? chat.error : null])).toEqual([[status, null]]);
                expect(host.query("SELECT id FROM queue_tasks WHERE status = 'running'")).toEqual([]);
                // Node ends the chat of a stopped step after the dream's own.
                expect(made().map(id => host.chat(id)?.status)).not.toContain('running');
            });
            return plain(host, {
                chats: made().map(id => host.stored(id) as Record<string, unknown>[]),
                documents: host.query("SELECT json FROM documents WHERE collection = 'dreams' ORDER BY id").map(({ json }) => String(json)),
                // Each run's hidden group, with its analyzer and critic.
                groups: host.query("SELECT group_id, title, status, hidden, extra FROM task_groups WHERE type = 'dream' ORDER BY created_at"),
                members: host.query('SELECT group_id, role, process_id, member_index FROM task_group_members ORDER BY id'),
                sent: host.sent().slice(asked).filter(({ method }) => /^session\.(create|send)$/.test(method ?? '')),
            });
        }));
        expect(other.chats).toEqual(first.chats);
        expect(other.documents).toEqual(first.documents);
        expect(other.groups).toEqual(first.groups);
        expect(other.members).toEqual(first.members);
        expect(other.sent).toEqual(first.sent);
        return first;
    }

    const run = (provider: string) => (host: Host) => host.client(ChatService).createChat({ task: {
        type: 'dream-run', repoId: REPO, payload: { kind: 'dream-run', workspaceId: REPO, trigger: 'manual', provider, reasoningEffort: 'high' }, config: { reasoningEffort: 'high' },
    } });

    it('fail when the model gives no answer that can be read', async () => {
        for (const provider of ['claude', 'codex']) {
            await Promise.all(hosts.map(host => talk(host, `queue_${provider}`)));
            const { chats } = await dreams(run(provider), 'failed');
            expect(chats.map(([chat]) => [chat.type, chat.status])).toEqual([['dream-run', 'failed'], ['dream-analyzer', 'completed']]);
        }
    }, 90_000);

    it('ask an analyzer and a critic, and leave a card', async () => {
        await Promise.all(hosts.map(host => talk(host, 'queue_talk')));
        const { chats, documents } = await dreams(run('copilot'), 'completed');
        expect(chats.map(([chat]) => chat.type)).toEqual(['dream-run', 'dream-analyzer', 'dream-critic']);
        expect(documents.join()).toContain('visible');
    }, 60_000);

    it('start by themselves in a repo that is idle', async () => {
        const { chats } = await dreams(host => host.restart(() => {
            const file = path.join(host.dir, 'data/config.yaml');
            fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/minIdleMs: \d+/, 'minIdleMs: 1'));
        }), 'completed');
        expect(JSON.stringify(chats)).toContain('"trigger":"idle"');
    }, 90_000);

    it('stop', async () => {
        // The oldest chat ends the analyzer's prompt, whose last line has the fake CLI wait.
        await Promise.all(hosts.map(host => talk(host, 'queue_wait', 'Sure.\nplease wait', '2026-01-01')));
        const { chats } = await dreams(async host => {
            const asked = host.sent().length;
            const { chat } = await run('copilot')(host);
            await until(() => expect(host.sent().slice(asked).at(-1)?.method).toBe('session.send'));
            await host.client(ChatService).stopChat({ id: chat!.id });
        }, 'cancelled');
        expect(chats.map(([chat]) => [chat.type, chat.status])).toEqual([['dream-run', 'cancelled'], ['dream-analyzer', 'cancelled']]);
    }, 60_000);
});

describe.skipIf(why !== undefined)(`later messages of a chat without a Node server${why ? ` [skipped: ${why}]` : ''}`, () => {
    const all = everythingInRust(true);
    const hosts = [new Host('server', all), new Host('server', { ...all, COC_SERVER_WITHOUT_NODE: '1' })];
    beforeAll(async () => { await Promise.all(hosts.map(host => host.start())); }, 180_000);
    afterAll(async () => { await Promise.all(hosts.map(host => host.close())); });

    it.each([['copilot', 'fake-large'], ['claude', 'sonnet'], ['codex', 'gpt-5']])('are stored the same: %s', async (provider, model) => {
        const [withNode, without] = await Promise.all(hosts.map(async host => {
            const id = await host.create('hello', ChatMode.UNSPECIFIED, provider);
            await host.settled(id, 'completed', 2);
            const send = async (prompt: string, status: string, turns: number, more: JsonObject) => {
                const payload = { kind: 'chat', processId: id, workspaceId: REPO, prompt, mode: 'autopilot', ...more };
                await host.client(ChatService).createChat({ task: { type: 'chat', repoId: REPO, displayName: 'Later', payload } });
                await host.settled(id, status, turns);
            };
            await send('use a tool', 'completed', 4, { relayRequestId: 'r1' });
            await send('hello again', 'completed', 6, { mode: 'ask', context: { source: 'cron', cronId: 'c1' } });
            await send('hello more', 'completed', 8, { relayRequestId: 'r2', reasoningEffort: 'high', model });
            await send('please fail', 'failed', 10, { relayRequestId: 'r3' });
            // The file with the first reply is written by what follows a turn, which only Node does yet.
            const [chat, ...turns] = host.stored(id) as JsonObject[];
            return host.plain([{ ...chat, raw_stdout_file_path: null }, ...turns]);
        }));
        expect(without).toEqual(withNode);
        const metadata = withNode[0].metadata as JsonObject;
        expect(metadata).toMatchObject({ mode: 'autopilot', previousMode: 'ask', model, reasoningEffort: 'high' });
        expect(metadata.stoppedChatResume).toBeUndefined();
        expect(withNode[5]).toMatchObject({ role: 'user', turn_source: { source: 'cron', cronId: 'c1' } });
    }, 90_000);
});
