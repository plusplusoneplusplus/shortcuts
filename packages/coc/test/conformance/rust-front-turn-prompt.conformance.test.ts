/**
 * coc-server must tell a chat's model what Node tells it, word for word: the
 * prompt, the system message, the skills, the tools that are off, and the
 * blocks noted on the chat. Each case runs a real turn of Node's executors with
 * a stand-in for the provider, puts the chat back as it was, and has coc-server
 * (`rust/server/src/turn_prompt.rs`) prepare the same turn. The CoC tools and
 * their guidance are taken from Node's turn. This test process stands in for
 * the Node server and answers coc-server's queries with the real code.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
    DocumentCollection, SystemMessageBuilder, configureInternalChannel, internalChannel, type TurnContextTextInput,
} from '@plusplusoneplusplus/coc-native';
import { SqliteProcessStore, toQueueProcessId, type AIProcess, type ConversationTurn, type QueuedTask } from '@plusplusoneplusplus/forge';
import type { ResolvedCLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import { FrontRuntimeConfigService } from '../../src/config/front-runtime-config';
import { RuntimeConfigService } from '../../src/config/runtime-config-service';
import { setChatStylePromptOverridesProvider } from '../../src/server/executors/chat-style-prompt';
import { buildAskUserResumeMessage } from '../../src/server/llm-tools/ask-user-resume';
import { setFrontSecret } from '../../src/server/front';
import { createFrontEventHandler } from '../../src/server/front-events';
import { BrowserToolStateStore } from '../../src/server/llm-tools/browser-tools';
import { repoPreferencesFrontRegistration, type SettingsFrontDeps } from '../../src/server/preferences/front-registration';
import { CLITaskExecutor } from '../../src/server/queue/queue-executor-bridge';
import { createFixedQueueRuntimeConfig } from '../../src/server/queue/queue-runtime-config';
import type { WorkspaceDirectory } from '../../src/server/servers/workspace-directory';
import { skillsFrontRegistration } from '../../src/server/skills/front-registration';
import { projectClonesFrontRegistration } from '../../src/server/workspaces/front-registration';
import { createRepoGroup } from '../../src/server/workspaces/repo-group-workspace';
import { createMockSDKService } from '../helpers/mock-sdk-service';
import { defaultsInNode } from '../helpers/rust-switches';
import { builtCocServer, rustFrontUnavailable } from './targets';

const texts = vi.hoisted(() => ({ turn: undefined as unknown }));
vi.mock('@plusplusoneplusplus/coc-native', async importOriginal => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>();
    return {
        ...actual,
        buildTurnContextText: (input: TurnContextTextInput) => {
            texts.turn = input;
            return actual.buildTurnContextText(input);
        },
    };
});

const why = rustFrontUnavailable();
const CHILD = path.resolve(__dirname, '../fixtures/codex-remote/front-child.cjs');
const PROVIDERS = ['copilot', 'claude', 'codex'] as const;
type Provider = typeof PROVIDERS[number];
const MODELS: Record<Provider, string> = { copilot: 'gpt-5.5', claude: 'claude-opus-4-8', codex: 'gpt-5.5' };
const IMAGE = 'data:image/png;base64,iVBORw0KGgo=';
const BROWSER = 'The panel shows the test browser.';

/** What a chat keeps of the style its model was last told. */
interface StyleContext { style: string; block?: string }

/** What the model was told and what was noted on the chat. */
interface Told {
    prompt: string;
    system: string;
    skills: string[];
    off: string[];
    excluded: string[];
    folders: string[][];
    mode?: string;
    project?: string;
    browserMode?: boolean;
    /** What a new chat shows as the user's message. */
    shown?: (string | undefined)[];
}

describe.skipIf(why !== undefined)(`Rust front turn prompt${why ? ` [skipped: ${why}]` : ''}`, () => {
    let dir: string;
    let dataDir: string;
    let store: SqliteProcessStore;
    let server: http.Server;
    let front: ChildProcess | undefined;
    let settings: RuntimeConfigService;
    let project: { id: string; rootPath: string };
    let browser = false;
    let next = 0;
    const sdk = createMockSDKService();
    const home = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    const at = (...parts: string[]) => path.join(dir, ...parts);
    const write = (file: string, text: string) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
    };

    function executor(provider: Provider): CLITaskExecutor {
        return new CLITaskExecutor(store, {
            dataDir, aiService: sdk.service, provider,
            queueConfig: createFixedQueueRuntimeConfig({ config: settings.config as never, askUser: { enabled: true } }),
            runtime: {
                resolveAiServiceForProvider: () => sdk.service,
                getGlobalSystemPrompt: () => settings.config.chat?.globalSystemPrompt,
                getDefaultChatStyle: () => settings.config.features.defaultChatStyle,
                getEnqueueChat: () => async () => 'thread',
                getSendToConversationRuntime: () => ({ workspaceDirectory: directory }),
                getBrowserToolState: () => new BrowserToolStateStore(dataDir),
                getBrowserControlRuntime: () => ({ getEnabled: () => browser, getGuidance: () => BROWSER, execute: async () => ({}) }),
            } as never,
        });
    }

    const directory: Pick<WorkspaceDirectory, 'list'> = {
        list: async () => ({ entries: [
            { id: 'repo', name: 'repo', type: 'repo', server: 'here', serverKind: 'local', online: true },
            { id: 'far-repo', name: 'far', type: 'repo', server: 'box', serverKind: 'remote', online: true },
        ] }) as never,
    };

    /** Runs a turn of Node's executors; what it sent to the provider. */
    async function nodeTurn(run: () => Promise<unknown>, ralph = false) {
        texts.turn = undefined;
        sdk.mockListModels.mockResolvedValue(Object.values(MODELS).map(id => ({ id, name: id, capabilities: { supports: { vision: true } } })));
        sdk.mockSendMessage.mockReset().mockImplementation(async () => ({ success: true, response: 'Done.', sessionId: 'session-new' }));
        const guidance = vi.spyOn(SystemMessageBuilder.prototype, 'appendToolGuidance');
        await run();
        // Ralph's executor passes on the finished text, not the tools' own part of it.
        const own = ralph ? undefined : guidance.mock.calls.at(-1)?.[0];
        guidance.mockRestore();
        expect(sdk.mockSendMessage).toHaveBeenCalled();
        const sent = sdk.mockSendMessage.mock.calls[0][0] as Record<string, any>;
        const turn = texts.turn as TurnContextTextInput | undefined;
        const names = (sent.tools ?? []).map((tool: { name: string }) => tool.name);
        const tools = {
            names, guidance: own ?? turn?.baseGuidance ?? '',
            canvasExtensions: turn?.canvasExtensions ?? null, browserGuidance: BROWSER, threadsDigest: turn?.projectThreadsDigest ?? '',
        };
        return { sent, tools };
    }

    async function noted(chat: string): Promise<Pick<Told, 'mode' | 'project' | 'browserMode' | 'shown'> & { style?: StyleContext }> {
        const stored = (await store.getProcess(chat))!;
        const turn = stored.conversationTurns!.filter(turn => turn.role === 'user').at(-1) as ConversationTurn & { chatModeContext?: string; repoGroupContext?: string };
        return {
            mode: turn.chatModeContext, project: turn.repoGroupContext, browserMode: stored.metadata?.browserMode as boolean | undefined,
            shown: turn.turnIndex === 0 ? [stored.fullPrompt, stored.promptPreview, turn.content] : undefined,
            style: stored.metadata?.chatStyleContext as StyleContext | undefined,
        };
    }

    /** Large messages are saved under a new name each time. */
    const plain = (text: string) => text.replace(/(paste[^\s`"')]*?)[0-9a-f-]{8,}[^\s`"')]*/g, '$1');

    async function compare(name: string, before: AIProcess, node: Awaited<ReturnType<typeof nodeTurn>>, task: { type: string; provider: Provider; payload: Record<string, unknown>; mode: string; model?: string }) {
        const { sent, tools } = node;
        const { style: nodeStyle, ...nodeNotes } = await noted(before.id);
        await store.removeProcess(before.id);
        await store.addProcess(before);
        const repo = before.metadata?.workspaceId as string | undefined;
        const answer = await internalChannel().call<Record<string, any>>('turn_prompt', 'prompt', {
            turn: [before.id, task.type, JSON.stringify(task.payload)],
            provider: task.provider,
            chatMode: task.mode, model: task.model, sessionId: sent.sessionId, folder: sent.workingDirectory ?? '', repo, tools,
        }, 60_000);
        const { style: _, ...rustNotes } = await noted(before.id);
        const list = (value: unknown) => (value as string[] | undefined) ?? [];
        // No folders of a kind can be an empty list or nothing.
        const folders = (writable: unknown, readOnly: unknown) => [list(writable), list(readOnly)];
        const ours: Told = {
            prompt: plain(sent.prompt), system: sent.systemMessage?.content ?? '', skills: list(sent.skillDirectories), off: list(sent.disabledSkills),
            excluded: list(sent.excludedTools),
            folders: folders(sent.additionalDirectories, sent.readOnlyDirectories),
            ...nodeNotes,
        };
        const theirs: Told = {
            prompt: plain(answer.prompt), system: answer.systemMessage?.content ?? '', skills: list(answer.skillDirectories), off: list(answer.disabledSkills),
            excluded: list(answer.excludedTools), folders: folders(answer.folders?.[0], answer.folders?.[1]), ...rustNotes,
        };
        expect(theirs, name).toEqual(ours);
        if (answer.pasteFile) {expect(fs.existsSync(answer.pasteFile)).toBe(true);}
        // Node records the style once the model has answered; coc-server says what to record.
        const style = answer.style as [string, string | null] | null;
        const recorded = before.metadata!.chatStyleContext as StyleContext | undefined;
        expect(style ? [style[0], style[1] ?? undefined] : [recorded?.style, recorded?.block], name).toEqual([nodeStyle?.style, nodeStyle?.block]);
        return { ...ours, style: nodeStyle };
    }

    /** A first message; `payload` on top of a plain Ask chat in the repo. */
    async function first(name: string, provider: Provider, payload: Record<string, unknown> = {}, type = 'chat') {
        const id = `t${next++}`;
        const full = { kind: 'chat', mode: 'ask', prompt: 'Look at the parser', workspaceId: 'repo', workingDirectory: at('repo'), provider, ...payload };
        const task = { id, type, priority: 'normal', status: 'running', createdAt: Date.now(), payload: structuredClone(full), config: payload.images ? { model: MODELS[provider] } : {}, displayName: 'A chat' } as unknown as QueuedTask;
        const node = await nodeTurn(async () => {
            const result = await executor(provider).execute(task);
            if (!result.success) {throw result.error;}
        }, full.mode === 'ralph');
        const stored = (await store.getProcess(toQueueProcessId(id)))!;
        const [{ chatModeContext: _m, repoGroupContext: _p, ...turn }] = stored.conversationTurns as (ConversationTurn & Record<string, unknown>)[];
        const { browserMode: _b, chatStyleContext: _s, ...metadata } = stored.metadata!;
        const before = {
            ...stored, status: 'running', endTime: undefined, result: undefined, sdkSessionId: undefined, activeProviderSession: undefined,
            conversationTurns: [turn], metadata,
            // A chat that writes a task file shows the text it was given, from the start of its turn on.
            ...((full as { context?: { taskGeneration?: unknown } }).context?.taskGeneration ? {
                fullPrompt: full.prompt, promptPreview: full.prompt, conversationTurns: [{ ...turn, content: full.prompt }],
            } : {}),
        } as unknown as AIProcess;
        return compare(`${name}, first message, ${provider}`, before, node, { type, provider, payload: full, mode: String(full.mode) });
    }

    interface Later {
        payload?: Record<string, unknown>;
        metadata?: Record<string, unknown>;
        /** Fields of the user messages before this one. */
        noted?: Record<string, unknown>;
        chat?: Partial<AIProcess>;
        folder?: string;
        /** The message is the stored answers to the agent's questions. */
        answers?: boolean;
        mode?: string;
        /** The provider the chat was on, when it changes now. */
        from?: Provider;
    }

    /** A message to a chat that has had one answer. */
    async function later(name: string, provider: Provider, { payload = {}, metadata = {}, noted: marks = {}, chat = {}, folder = at('repo'), from = provider, answers = false, mode = 'ask' }: Later = {}) {
        const id = `later-${next++}`;
        const full = { kind: 'chat', mode, prompt: 'And the lexer?', processId: id, provider, historyCutoffTurnIndex: 2, ...payload };
        const turn = (turnIndex: number, role: 'user' | 'assistant', content: string, more = {}) => ({ role, content, turnIndex, timeline: [], timestamp: new Date(1_790_000_000_000 + turnIndex * 60_000), ...more });
        const before = {
            id, type: 'clarification', promptPreview: 'A chat', fullPrompt: 'Look at the parser', status: 'running', startTime: new Date(1_790_000_000_000),
            workingDirectory: folder, sdkSessionId: 'session-1',
            activeProviderSession: { provider: from, sessionId: 'session-1', segmentId: 'segment-1', firstTurnIndex: 0 },
            conversationTurns: [turn(0, 'user', 'Look at the parser', marks), turn(1, 'assistant', 'It reads tokens.'), turn(2, 'user', full.prompt)],
            ...chat, metadata: { type: 'chat', provider: from, workspaceId: 'repo', mode: 'ask', ...metadata },
        } as unknown as AIProcess;
        await store.addProcess(structuredClone(before));
        const context = full as { context?: { skills?: string[]; browserDemo?: unknown }; images?: string[]; chatStyle?: string; model?: string };
        const node = await nodeTurn(() => executor(provider).executeFollowUp(
            id, full.prompt, undefined, full.mode as never, undefined, context.images, context.context?.skills, context.model, undefined, undefined, undefined,
            {
                userTurnPersisted: true, requestedProvider: provider, historyCutoffTurnIndex: full.historyCutoffTurnIndex,
                ...(context.chatStyle ? { chatStyle: context.chatStyle } : {}), ...(context.context?.browserDemo ? { browserDemo: { inputAllowed: false } } : {}),
            } as never,
        ));
        // What is queued for answers: a made-up message.
        const queued = answers ? { kind: 'chat', processId: id, prompt: 'Answers', context: { askUserResume: true } } : full;
        return compare(`${name}, follow-up, ${provider}`, before, node, { type: 'chat', provider, payload: queued, mode: full.mode, model: context.model ?? metadata.model as string | undefined });
    }

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-turn-prompt-')));
        dataDir = at('data');
        process.env.HOME = process.env.USERPROFILE = at('home');
        for (const [folder, name] of [['repo', 'own'], ['second', 'member']]) {
            write(at(folder, '.github', 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name}\n---\nDo it.\n`);
        }
        write(at('repo', '.github', 'coc', 'instructions.md'), 'Tabs, not spaces.\n');
        write(at('repo', '.github', 'coc', 'instructions-ask.md'), 'Name the files you read.\n');
        write(at('repo', '.github', 'coc', 'instructions-autopilot.md'), 'Run the tests.\n');
        fs.mkdirSync(at('box'));
        write(path.join(dataDir, 'config.yaml'), [
            'chat:', '  globalSystemPrompt: "Be kind — always."',
            'features:', '  defaultChatStyle: terse', '  chatStylePrompts:', '    direct: "Every step, please."', '',
        ].join('\n'));
        settings = new RuntimeConfigService({ configPath: path.join(dataDir, 'config.yaml') });
        setChatStylePromptOverridesProvider(() => settings.config.features.chatStylePrompts);

        store = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
        for (const id of ['repo', 'second']) {await store.registerWorkspace({ id, name: id, rootPath: at(id), disabledSkills: ['gone'] });}
        project = await createRepoGroup(dataDir, store, { name: 'P', members: ['repo', 'second'] });
        fs.mkdirSync(path.join(dataDir, 'repos', 'repo', 'notes', 'Plans', 'parser'), { recursive: true });
        await store.registerWorkspace({ id: 'sandbox-one', name: 'one', rootPath: at('box'), virtual: true });
        new DocumentCollection<Record<string, unknown>>(store.getDatabase(), 'sandboxes').put('_server', 'one', {
            id: 'one', workspaceId: 'sandbox-one', local: true, state: 'active', rootPath: at('box'), projectName: 'P', branch: 'work',
            repos: [{ name: 'repo', path: at('box'), branch: 'work' }], origin: { server: 'me', project: project.id },
        });

        const answer = createFrontEventHandler([
            skillsFrontRegistration({ dataDir, store, config: () => settings.config as ResolvedCLIConfig }),
            repoPreferencesFrontRegistration({ dataDir, store, runtimeConfig: settings } as unknown as SettingsFrontDeps),
            projectClonesFrontRegistration({ dataDir, store, workspaceDirectory: directory }),
        ]);
        server = http.createServer((req, res) => {
            if (!answer(req, res)) {
                res.writeHead(req.url === '/api/health' ? 200 : 404, { 'content-type': 'application/json' });
                res.end('{}');
            }
        });
        await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
        const info = at('front.json');
        front = spawn(builtCocServer(), ['--port', '0', '--node', process.execPath, '--entry', CHILD], {
            env: { ...process.env, COC_SERVER_WITHOUT_NODE: '0', ...defaultsInNode(), COC_STORE_OWNER_SQLITE: 'server', FRONT_INFO_FILE: info, FRONT_NODE_PORT: String((server.address() as AddressInfo).port) },
            stdio: ['ignore', 'ignore', 'pipe'],
        });
        let stderr = '';
        front.stderr!.on('data', chunk => { stderr += String(chunk); });
        const deadline = Date.now() + 60_000;
        while (!stderr.includes('[coc-server] ready') || !fs.existsSync(info)) {
            if (Date.now() > deadline || front.exitCode !== null) {throw new Error(`coc-server did not start: ${stderr}`);}
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        const channel = JSON.parse(fs.readFileSync(info, 'utf8')) as { port: number; secret: string };
        configureInternalChannel(channel);
        setFrontSecret(channel.secret);
        await internalChannel().call('sqlite', 'open', { dataDir });
        await FrontRuntimeConfigService.open(path.join(dataDir, 'config.yaml'));
    }, 120_000);
    afterAll(async () => {
        setChatStylePromptOverridesProvider(undefined);
        configureInternalChannel(undefined);
        setFrontSecret(undefined);
        if (front && front.exitCode === null) {
            const exited = new Promise(resolve => front!.once('exit', resolve));
            front.kill('SIGTERM');
            await exited;
        }
        await new Promise(resolve => { server ? server.close(resolve) : resolve(undefined); });
        store?.close();
        for (const [name, value] of Object.entries(home)) {
            if (value === undefined) {delete process.env[name];} else {process.env[name] = value;}
        }
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    describe.each(PROVIDERS)('%s', provider => {
        it('tells the model the same with a first message', async () => {
            const ask = await first('ask', provider);
            expect(ask.prompt).toContain('Look at the parser');
            expect(ask.prompt).toContain('Name the files you read.');
            expect(ask.prompt).toContain('<chat-style>');
            expect(ask.system).toContain('Be kind — always.');
            expect(ask.system).toContain('Tabs, not spaces.');
            expect(ask.skills).toHaveLength(1);
            expect((await first('autopilot', provider, { mode: 'autopilot' })).prompt).toContain('Run the tests.');
            expect((await first('styled', provider, { chatStyle: 'direct' })).prompt).toContain('Every step, please.');
            expect((await first('unstyled', provider, { chatStyle: 'default' })).prompt).not.toContain('<chat-style>');
            await first('skills', provider, { context: { skills: ['own', 'missing', 'own'] } });
            await first('images', provider, { images: [IMAGE] });
            write(at('images.json'), JSON.stringify([IMAGE]));
            const moved = await first('images in a file', provider, { images: [], imagesFilePath: at('images.json') });
            expect(moved.prompt.length).toBeGreaterThan(ask.prompt.length);
            await first('no repo', provider, { workspaceId: undefined, workingDirectory: at('box') });
            expect((await first('another server', provider, { prompt: 'Compare with #far@box' })).prompt).toContain('far-repo');
            expect((await first('long', provider, { prompt: 'word '.repeat(40_000) })).prompt.length).toBeLessThan(10_000);
        }, 60_000);

        it('tells the model the same with a first message in a project', async () => {
            const chat = await first('project', provider, { workspaceId: project.id, workingDirectory: project.rootPath });
            expect(chat.project).toContain('Project "P" members:');
            expect(chat.prompt).toContain(chat.project);
            expect(chat.folders[0]).toEqual(expect.arrayContaining([at('second')]));
            const own = await first('orchestrator', provider, { workspaceId: project.id, workingDirectory: project.rootPath, context: { orchestrator: true } });
            expect(own.excluded.length).toBeGreaterThan(0);
            await first('sandbox', provider, { workspaceId: 'sandbox-one', workingDirectory: at('box') });
        }, 60_000);

        it('tells the model the same with a first message about a commit, a note or comments', async () => {
            await first('commit', provider, { context: { commitChat: { commitHash: 'abc123', commitMessage: 'Fix it' } } });
            await first('pull request', provider, { context: { pullRequestChat: { prId: '7', prNumber: 7, prTitle: 'Fix it' } } });
            await first('note', provider, { context: { noteChat: { notePath: 'Plans/a.md', noteTitle: 'A' } } });
            await first('grilling', provider, { context: { ralph: { phase: 'grilling', sessionId: 'r1' } } });
        }, 60_000);

        it('tells the model the same when a chat writes a task file', async () => {
            const tasks = path.join(dataDir, 'repos', 'repo', 'tasks');
            for (const folder of ['parser', 'parser/lexer', 'archive', 'parser/archive', '.hidden']) {fs.mkdirSync(path.join(tasks, folder), { recursive: true });}
            const feature = path.join(tasks, 'feature');
            write(path.join(feature, 'related.yaml'), 'description: The parser\nitems:\n  - { name: main, type: file, path: src/main.ts }\n  - { name: Fix, type: commit, hash: abcdef123 }\n');
            write(path.join(feature, 'plan.md'), `# Plan ${'x'.repeat(3000)}`);
            write(path.join(feature, 'a.spec.md'), '# Spec\nAs in #far@box.\n');
            const taskChat = (name: string, taskGeneration: Record<string, unknown>, more = {}) =>
                first(`task, ${name}`, provider, { ...more, context: { taskGeneration } });

            const plain = await taskChat('no folder', {});
            expect(plain.system).toContain('You are a plan generator.');
            expect(plain.system).toContain('Be kind');
            expect(plain.prompt).not.toContain('<chat-style>');
            expect((await taskChat('new folder', { targetFolder: 'new/one', name: 'Split it', depth: 'deep' })).prompt).toContain('new/one');
            expect(fs.existsSync(path.join(tasks, 'new', 'one'))).toBe(true);
            expect((await taskChat('picked folder', { targetFolder: '__auto__' })).system).toContain('parser/lexer');
            await taskChat('picked folder and name', { targetFolder: '__auto__', name: ' ' });
            const from = await taskChat('from a feature', { targetFolder: 'feature', mode: 'from-feature' });
            expect(from.prompt).toContain('src/main.ts');
            expect(from.prompt).toContain('far-repo');
            await taskChat('from a feature, deep', { targetFolder: 'feature', mode: 'from-feature', depth: 'deep', name: 'next' }, { skills: ['own'], images: [IMAGE] });
            write(path.join(feature, 'related.yaml'), 'description: [unclosed\n');
            await taskChat('unusable related.yaml', { targetFolder: 'feature', mode: 'from-feature' });
            await taskChat('no repo', {}, { workspaceId: undefined });
        }, 60_000);

        it('tells the model the same in a Ralph run', async () => {
            const run = (name: string, ralph: Record<string, unknown>, more = {}) => first(`Ralph, ${name}`, provider, { mode: 'ralph', ...more, context: { ralph } });
            const goal = { phase: 'executing', sessionId: 'r1', originalGoal: 'Split the parser, like #far@box', currentIteration: 3, maxIterations: 9 };
            const iteration = await run('iteration', goal);
            expect(iteration.prompt).toContain('Iteration 3 of 9.');
            expect(iteration.prompt).toContain('far-repo');
            expect(iteration.system).toContain('Be kind');
            await run('answered', { ...goal, humanInput: {
                iteration: 2, answeredAt: '2026-12-01T00:00:00.000Z', note: 'Go on', answers: [{ question: 'Which?', answer: ['a', 'b'] }, { question: 'Why?', answer: 'So' }],
            } }, { skills: ['own'], images: [IMAGE] });
            await run('no session', { phase: 'executing' });
            const check = await run('final check', { ...goal, finalCheck: { loopIndex: 1 } });
            expect(check.prompt).toContain('Look at the parser');
            expect(check.system).toContain('Name the files you read.');
            await run('pull request', { ...goal, submit: { loopIndex: 1 } });
            await run('project', goal, { workspaceId: project.id, workingDirectory: project.rootPath });
        }, 60_000);

        it('tells the model the same with a follow-up', async () => {
            const known = await first('ask', provider);
            const fresh = await later('nothing noted', provider, { metadata: { chatStyle: 'terse' } });
            expect(fresh.mode).toBeTruthy();
            expect(fresh.prompt).toContain('<chat-style>');
            const style = { chatStyle: 'terse', chatStyleContext: { ...fresh.style!, turnIndex: 0, throughTurnIndex: 1 } };
            const marks = { chatModeContext: known.mode, content: `${fresh.style!.block}\n\nLook at the parser` };
            const noted = await later('noted', provider, { noted: marks, metadata: style });
            expect(noted.mode).toBeUndefined();
            expect(noted.prompt).not.toContain('<chat-style>');
            expect((await later('to autopilot', provider, { noted: marks, payload: { mode: 'autopilot' } })).prompt).toContain('Run the tests.');
            await later('back to ask', provider, { noted: marks, metadata: { mode: 'autopilot' } });
            await later('ralph', provider, { noted: marks, metadata: { mode: 'ralph', ...style }, payload: { mode: 'ralph' } });
            await later('other rules', provider, { noted: { chatModeContext: known.mode!.replace('Name the files', 'Name no files') } });
            await later('compacted', provider, { noted: marks, metadata: { ...style, compaction: { state: 'completed', completedAt: new Date().toISOString() } } });
            await later('new style', provider, { noted: marks, metadata: style, payload: { chatStyle: 'direct' } });
            await later('no style', provider, { noted: marks, metadata: style, payload: { chatStyle: 'default' } });
            await later('skills and images', provider, { payload: { model: MODELS[provider], context: { skills: ['own'] }, images: [IMAGE] } });
            await later('note', provider, { metadata: { notePath: 'Plans/a.md' } });
            await later('commit', provider, { metadata: { commitChat: { commitHash: 'abc123' } } });
            await later('no repo', provider, { metadata: { workspaceId: undefined } });
            await later('open questions', provider, { chat: { pendingAskUser: [
                { batchId: 'b', questionId: 'q', question: 'Which one?', type: 'select', options: [{ value: 'a', label: 'A' }], turnIndex: 1, index: 0, batchSize: 1, detached: true },
            ] } as never });
        }, 60_000);

        it('tells the model the same with the answers after a restart', async () => {
            const pending = { batchId: 'b', submittedAt: '2026-12-01T00:00:00.000Z', answers: [
                { questionId: 'q', question: 'Which one?', answer: 'a', answerLabel: 'The first', skipped: false, deferred: false },
                { questionId: 'r', question: 'And why?', answer: null, skipped: true, deferred: false },
            ] };
            const payload = { prompt: buildAskUserResumeMessage(pending), historyCutoffTurnIndex: undefined };
            const answered = await later('answers', provider, { payload, answers: true, chat: { pendingAskUserAnswer: pending } });
            expect(answered.prompt).toContain('The first');
            await later('answers in a new session', provider, {
                payload, answers: true, metadata: { mode: 'autopilot' }, mode: 'autopilot',
                chat: { pendingAskUserAnswer: pending, sdkSessionId: undefined, activeProviderSession: undefined },
            });
        }, 60_000);

        it('tells the model the same with a follow-up in a project', async () => {
            const place = { folder: project.rootPath, metadata: { workspaceId: project.id } };
            const told = await later('project', provider, place);
            expect(told.project).toBeTruthy();
            expect((await later('project noted', provider, { ...place, noted: { repoGroupContext: told.project } })).project).toBeUndefined();
            await later('project changed', provider, { ...place, noted: { repoGroupContext: '<repo_group_context>\nold\n</repo_group_context>' } });
            const own = await later('orchestrator', provider, { ...place, metadata: { workspaceId: project.id, orchestrator: true } });
            expect(own.mode).toBeUndefined();
            await later('sandbox', provider, { folder: at('box'), metadata: { workspaceId: 'sandbox-one' } });
        }, 60_000);

        it('tells a new session what was said before', async () => {
            const from = provider === 'copilot' ? 'codex' : 'copilot';
            expect((await later('switched', provider, { from })).system).toContain('It reads tokens.');
            await later('switched with a model', provider, { from, payload: { model: MODELS[provider] } });
            await later('switched orchestrator', provider, { from, folder: project.rootPath, metadata: { workspaceId: project.id, orchestrator: true } });
        }, 60_000);

        it('says the same of browser mode', async () => {
            browser = true;
            try {
                expect((await first('browser', provider, { prompt: '/browser open the page' })).browserMode).toBe(true);
                await first('no browser', provider);
                await first('browser on a task', provider, { prompt: '/browser look', context: { taskGeneration: {} } });
                await first('browser in a Ralph run', provider, { prompt: '/browser look', mode: 'ralph', context: { ralph: { originalGoal: 'Look' } } });
                await first('browser on a commit', provider, { prompt: '/browser look', context: { commitChat: { commitHash: 'abc123' } } });
                expect((await later('browser', provider, { payload: { prompt: '/browser again' } })).browserMode).toBe(true);
                await later('browser on', provider, { metadata: { browserMode: true } });
                await later('demo', provider, { payload: { context: { browserDemo: { inputAllowed: false } } } });
            } finally {
                browser = false;
            }
        }, 60_000);
    });
});
