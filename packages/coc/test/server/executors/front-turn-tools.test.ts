/** The tools and approval cards of a turn that coc-server runs are the ones the turn would get here. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteProcessStore, toQueueProcessId, type QueuedTask } from '@plusplusoneplusplus/forge';
import { turnWrites } from '@plusplusoneplusplus/coc-native';
import { runTurnTool } from '../../../src/agents/llm-tools/server-bridge';
import type { SendMessageOptions } from '../../../src/agents';
import { AutopilotExecutor } from '../../../src/server/executors/autopilot-executor';
import { ChatExecutor } from '../../../src/server/executors/chat-executor';
import { ExecutorRegistry } from '../../../src/server/executors/executor-registry';
import type { ChatModeExecutorOptions } from '../../../src/server/executors/chat-base-executor';
import { turnToolsFrontRegistration } from '../../../src/server/executors/front-turn-tools';
import { writeRepoPreferences } from '../../../src/server/preferences-handler';
import { TaskCommentsManager } from '../../../src/server/tasks/comments/task-comments-manager';
import { createMockSDKService } from '../../helpers/mock-sdk-service';

const CHAT = toQueueProcessId('task');
const command = { kind: 'dangerous-command', command: 'rm -rf /', ruleId: 'rm', description: 'deletes', matchedSegment: 'rm -rf /' };

describe('tools of a turn that coc-server runs', () => {
    let dir: string;
    let store: SqliteProcessStore;
    let executor: ChatExecutor;
    let options: ChatModeExecutorOptions;
    let front: ReturnType<typeof turnToolsFrontRegistration>;
    const sdk = createMockSDKService();

    beforeEach(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-turn-tools-')));
        store = new SqliteProcessStore({ dbPath: path.join(dir, 'processes.db') });
        await store.addProcess({
            id: CHAT, type: 'chat', promptPreview: 'Hi', fullPrompt: 'Hi', status: 'running', startTime: new Date(),
            workingDirectory: dir, metadata: { type: 'chat', mode: 'ask' },
            conversationTurns: [{ role: 'user', content: 'Hi', timestamp: new Date(), turnIndex: 0, timeline: [] }],
        });
        options = {
            aiService: sdk.service as never, askUser: { enabled: true }, followUpSuggestions: { enabled: true, count: 3 },
            resolveSkillConfig: async () => ({}), resolveWorkspaceIdForPath: async () => 'ws', workingDirectory: dir,
        };
        executor = new ChatExecutor(store, options, dir);
        front = turnToolsFrontRegistration({ openTurnTools: request => executor.openTurnTools(request) });
    });
    afterEach(() => {
        store.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });

    type Answer = { error?: string; tools: { name: string }[]; overrides: string[]; told: { names: string[]; guidance: string; threadsDigest: string } };
    const open = (turn: string, request: object = {}) => front.queries!['turn-tools']({
        turn, sessionId: null,
        request: {
            chatId: CHAT, taskId: 'task', first: true, payload: { kind: 'chat', mode: 'ask', prompt: 'Hi' },
            provider: 'copilot', mode: 'ask', workingDirectory: dir, sessionCarriesHistory: false, ...request,
        },
    }) as Promise<Answer>;
    const end = (turn: string, outcome = 'stopped') => front.events!['turn-tools-ended'].handle({ turn, outcome });
    const approve = (turn: string) => front.queries!['turn-approval']({ turn, request: command });
    const card = () => vi.waitFor(async () => {
        const [question] = (await store.getProcess(CHAT))!.pendingAskUser!;
        expect(question.approval).toEqual(command);
        return question;
    });

    it.each([['ask', ChatExecutor], ['autopilot', AutopilotExecutor]] as const)('a first message in %s gets the same tools as here', async (mode, Executor) => {
        const payload = { kind: 'chat', mode, prompt: 'Hi', workingDirectory: dir };
        const task = { id: 'task', type: 'chat', priority: 'normal', status: 'running', createdAt: 1, payload, config: {}, displayName: 'Hi' } as unknown as QueuedTask;
        await new Executor(store, options, dir).execute(task, 'Hi');
        const here = (sdk.mockSendMessage.mock.calls.at(-1)![0] as SendMessageOptions).tools!;

        const { tools, told, overrides } = await open('t', { payload, mode });
        expect(tools.map(tool => tool.name)).toEqual(here.map(tool => tool.name));
        expect(told.names).toEqual(here.map(tool => tool.name));
        expect(overrides).toEqual(here.filter(tool => tool.overridesBuiltInTool).map(tool => tool.name));
        expect(overrides).toContain('ask_user');
        await end('t');
    });

    it('tools run until the turn ends', async () => {
        await open('t');
        expect(await runTurnTool('t', 'react', { emoji: '👍' })).toMatchObject({ isError: false });
        await end('t');
        expect(await runTurnTool('t', 'react', { emoji: '👍' })).toBeUndefined();
        await end('t');
    });

    it('an approval waits on a card for the user', async () => {
        await open('t');
        const asked = approve('t');
        const { questionId, turnIndex } = await card();
        expect(turnIndex).toBe(1);
        executor.getAskUserHandles(CHAT)!.answerQuestions([{ questionId, answer: 'approve-once' }]);
        expect(await asked).toBe('approve-once');
        await end('t');
    });

    it('the end of the turn refuses an open approval and takes its card away', async () => {
        await open('t', { first: false, payload: { kind: 'chat', prompt: 'more', processId: CHAT } });
        const asked = approve('t');
        await card();
        await end('t');
        expect(await asked).toBe('deny');
        expect((await store.getProcess(CHAT))!.pendingAskUser ?? []).toEqual([]);
        expect(executor.getAskUserHandles(CHAT)).toBeUndefined();
        expect(await approve('t')).toBeUndefined();
    });

    it('a late end leaves the next turn its cards', async () => {
        await open('one');
        await open('two');
        const asked = approve('two');
        const { questionId } = await card();
        await end('one');
        executor.getAskUserHandles(CHAT)!.answerQuestions([{ questionId, answer: 'approve-session' }]);
        expect(await asked).toBe('approve-session');
        await end('two');
    });

    it('nobody can approve on a turn a timer started', async () => {
        await open('t', { first: false, payload: { kind: 'chat', prompt: 'tick', processId: CHAT, context: { source: 'cron', cronId: 'c' } } });
        expect(await approve('t')).toBe('deny');
        await end('t');
    });

    it('notes the calls of a script and its approvals on the turn coc-server writes', async () => {
        const noted: unknown[] = [];
        const noteOn = vi.spyOn(turnWrites(), 'noteOn').mockReturnValue({
            approval: ({ toolName, outcome }) => noted.push([toolName, outcome]),
            nested: event => { const { type, toolName } = event as { type: string; toolName: string }; noted.push([toolName, type]); },
        });
        writeRepoPreferences(dir, 'ws', { disabledLlmTools: [], approvalRequiredLlmTools: ['search_conversations'] });
        await open('t', { payload: { kind: 'chat', mode: 'ask', prompt: 'Hi', workspaceId: 'ws' } });
        const ran = runTurnTool('t', 'run_tool_script', { code: `await tools.search_conversations({ query: 'x' });` });
        const questionId = await vi.waitFor(async () => (await store.getProcess(CHAT))!.pendingAskUser![0].questionId);
        executor.getAskUserHandles(CHAT)!.answerQuestions([{ questionId, answer: 'approve-once' }]);
        expect(await ran).toMatchObject({ isError: false });
        expect(noteOn).toHaveBeenCalledWith(CHAT);
        expect(noted).toEqual([
            ['search_conversations', 'tool-start'], ['search_conversations', 'approve-once'], ['search_conversations', 'tool-complete'],
        ]);
        noteOn.mockRestore();
        await end('t');
    });

    it('says why a turn gets no tools', async () => {
        expect(await open('t', { chatId: 'none' })).toEqual({ error: 'Process not found: none' });
    });

    describe('chats with tools of their own', () => {
        let registry: ExecutorRegistry;
        const file = 'plan.md';
        const comment = { taskPath: file, selection: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 2 }, selectedText: 'x', comment: 'why?', status: 'open' };
        beforeEach(() => {
            registry = new ExecutorRegistry(store, { ...options, approvePermissions: true, dataDir: dir, runtime: {} } as never);
            front = turnToolsFrontRegistration({ openTurnTools: request => registry.openTurnTools(request) });
        });
        const resolving = async () => {
            const comments = new TaskCommentsManager(store.getDatabase());
            const ids = [(await comments.addComment('ws', file, comment as never)).id, (await comments.addComment('ws', file, comment as never)).id];
            const context = { resolveComments: { wsId: 'ws', filePath: file, commentIds: ids, documentContent: '', documentUri: file } };
            const states = async () => {
                const saved = await comments.getComments('ws', file);
                return ids.map(id => saved.find(entry => entry.id === id)!.status);
            };
            return { ids, states, payload: { kind: 'chat', mode: 'ask', prompt: 'Resolve', workspaceId: 'ws', context } };
        };

        it.each([
            ['task', { taskGeneration: { targetFolder: '' } }, undefined],
            ['Ralph', { ralph: { phase: 'executing', sessionId: 's', currentIteration: 1, maxIterations: 2 } }, 'search_conversations', 'ralph'],
            ['commit', { commitChat: { commitHash: 'abc' } }, 'add_diff_comment'],
            ['note', { noteChat: { notePath: 'a.md', noteTitle: 'A' } }, 'search_conversations'],
            ['comment', { resolveComments: { wsId: 'ws', filePath: file, commentIds: ['1'] } }, 'resolve_comment'],
        ])('a first message in a %s chat gets the same tools as here', async (_kind, context, expected, mode = 'ask') => {
            const payload = { kind: 'chat', mode, prompt: 'Hi', workspaceId: 'ws', workingDirectory: dir, context };
            const task = { id: 'task', type: 'chat', priority: 'normal', status: 'running', createdAt: 1, payload, config: {}, displayName: 'Hi' } as unknown as QueuedTask;
            await registry.dispatch(task, 'Hi');
            const here = ((sdk.mockSendMessage.mock.calls.at(-1)![0] as SendMessageOptions).tools ?? []).map(tool => tool.name);

            const { tools, told, error } = await open('t', { payload, mode });
            expect(error).toBeUndefined();
            expect(tools.map(tool => tool.name)).toEqual(here);
            expect(told.names).toEqual(here);
            if (expected) expect(here).toContain(expected);
            else expect(here).toEqual([]);
            expect(await approve('t')).toBe('deny');
            await end('t');
        });

        it('marks the comments the AI resolved once it has answered', async () => {
            const { ids, states, payload } = await resolving();
            await open('t', { payload });
            expect((await store.getProcess(CHAT))!.promptPreview).toBe(`Resolve 2 comment(s) in ${file}`);
            await runTurnTool('t', 'resolve_comment', { commentId: ids[1], summary: 'done' });
            await end('t', 'answered');
            expect(await states()).toEqual(['open', 'resolved']);
        });

        it('leaves the comments open when the turn was stopped', async () => {
            const { ids, states, payload } = await resolving();
            await open('t', { payload });
            await runTurnTool('t', 'resolve_comment', { commentId: ids[1], summary: 'done' });
            await end('t');
            expect(await states()).toEqual(['open', 'open']);
        });
    });
});
