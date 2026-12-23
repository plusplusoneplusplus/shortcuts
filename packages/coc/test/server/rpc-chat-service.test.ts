import * as fs from 'fs';
import { spawn } from 'child_process';
import { once } from 'events';
import { backgroundCommandsTracker } from '../../src/server/streaming/background-tasks-registry';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { create } from '@bufbuild/protobuf';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { ChatKind, ChatMode, CommandKind, CompactionPhase, CompactionSource, RunLocationKind, SandboxState, CompactState, ChatService, ChatState, ChecklistItemStatus, DeliveryMode, ChecksState, PullRequestSchema, PullRequestState, Role, ToolCallStatus, createCocClient, createCocTransport, createEventService, EventService, ExtensionKind, ExtensionSchema, type Extension } from '@plusplusoneplusplus/coc-api';
import { createProcessEventBus, type AIProcess, type ConversationTurn, type LiveStreamingTurn, type ProcessIndexEntry, type ProcessStore, type ToolCall } from '@plusplusoneplusplus/forge';
import { THREAD_RESULT_PREFIX } from '@plusplusoneplusplus/coc-native';
import * as native from '@plusplusoneplusplus/coc-native';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { watchOne } from '../helpers/rpc-watch';
import { headIsListedOut, liveOutputWaker, registerChatService, turnToMessage, turnsToMessages } from '../../src/server/rpc/chat-service';
import type { ChatActions } from '../../src/server/processes/chat-actions';
import { ChatUpdateError, type ChatUpdates } from '../../src/server/processes/chat-updates';
import { createChatSettingsOps, PadConflictError, type ChatSettingsOps } from '../../src/server/processes/chat-settings-ops';
import { createWorkspaceDirectory } from '../../src/server/servers/workspace-directory';
import { APIError } from '../../src/server/errors';
import type { TurnActions } from '../../src/server/processes/turn-actions-ops';
import type { ChatMessageOps } from '../../src/server/processes/chat-message-ops';
import type { QueueOps } from '../../src/server/queue/queue-ops';

vi.mock('@plusplusoneplusplus/coc-native', async importOriginal => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>();
    return { ...actual, runRemoteServerOp: vi.fn(actual.runRemoteServerOp) };
});

const QUEUED_TASKS = new Set(['task-1', 'task-5']);

const GLOBAL = 'global-workspace-00';
const PROJECT = 'group-app';

function turn(turnIndex: number, role: 'user' | 'assistant', content: string, extra: Partial<ConversationTurn> = {}): ConversationTurn {
    return { turnIndex, role, content, timestamp: new Date(Date.UTC(2026, 11, 12, 20, turnIndex)), timeline: [], ...extra };
}

describe('turnToMessage', () => {
    it('keeps timeline order with stable part ids, merging adjacent text and updating tool calls in place', () => {
        const call = { id: 'c1', name: 'view', status: 'running' as const, startTime: new Date(), args: { path: 'src/a.ts' } };
        const message = turnToMessage('p1', turn(3, 'assistant', 'Hello world', {
            streaming: true,
            timeline: [
                { type: 'content', timestamp: new Date(), content: 'Hello ' },
                { type: 'content', timestamp: new Date(), content: 'world' },
                { type: 'tool-start', timestamp: new Date(), toolCall: call },
                { type: 'tool-complete', timestamp: new Date(), toolCall: { ...call, status: 'completed', result: 'ok' } },
                { type: 'content', timestamp: new Date(), content: 'Done.' },
            ],
        }), [{ batchId: 'b', questionId: 'q1', question: 'Proceed?', type: 'yes-no', turnIndex: 3 }]);
        expect(message.id).toBe('t3');
        expect(message.role).toBe(Role.ASSISTANT);
        expect(message.streaming).toBe(true);
        expect(message.parts.map(p => [p.id, p.kind.case])).toEqual([
            ['text-1', 'text'], ['tool-c1', 'toolCall'], ['text-2', 'text'], ['question-q1', 'question'],
        ]);
        expect(message.parts[0].kind.value).toBe('Hello world');
        expect(message.parts[1].kind.value).toMatchObject({ name: 'view', title: 'src/a.ts', output: 'ok', status: ToolCallStatus.SUCCEEDED });
        expect(message.parts[3].kind.value).toMatchObject({ text: 'Proceed?', options: ['Yes', 'No'] });
    });

    it('keeps a tool call\'s start arguments when its finished row has none (Copilot)', () => {
        const call = { id: 'c1', name: 'sql', status: 'running' as const, startTime: new Date(), args: { query: 'UPDATE todos SET status = \'done\'' } };
        const message = turnToMessage('p1', turn(1, 'assistant', '', {
            timeline: [
                { type: 'tool-start', timestamp: new Date(), toolCall: call },
                { type: 'tool-complete', timestamp: new Date(), toolCall: { ...call, status: 'completed', args: {}, result: 'ok' } },
            ],
        }));
        expect(message.parts[0].kind.value).toMatchObject({ inputJson: JSON.stringify(call.args), title: call.args.query, status: ToolCallStatus.SUCCEEDED });
    });

    it('names the chat that posted a relayed user message', () => {
        const relayed = { ...turn(4, 'user', 'Done: PR merged'), turnSource: { source: 'chat' as const, chatId: 'thread-1', title: 'Fix login', role: 'thread' as const } };
        expect(turnToMessage('p1', relayed).relatedChat).toMatchObject({ chatId: 'thread-1', title: 'Fix login', role: 'from_thread' });
        const fromProject = { ...turn(5, 'user', 'Go'), turnSource: { source: 'chat' as const, chatId: 'orch', role: 'orchestrator' as const } };
        expect(turnToMessage('p1', fromProject).relatedChat?.role).toBe('from_project_chat');
        expect(turnToMessage('p1', turn(6, 'user', 'typed')).relatedChat).toBeUndefined();
    });

    it('types the thread results a turn the server posted carries', () => {
        const post = (json: unknown) => turnToMessage('p1', turn(4, 'user', `Read these.\n${THREAD_RESULT_PREFIX}\n${typeof json === 'string' ? json : JSON.stringify(json)}`)).threadResults;
        const result = { title: 'CI', outcome: 'completed', summary: 'Green.', thread: { workspaceId: 'w', processId: 'p2', threadId: 't2' }, links: [] };
        expect(post(result)).toMatchObject([{ title: 'CI', text: 'Green.', chatIds: ['p2', 't2'] }]);
        expect(post({ title: '2 threads', summary: '', results: [result, { ...result, title: 'Docs' }] }).map(r => r.title)).toEqual(['CI', 'Docs']);
        // Unreadable: still a result, so its raw text never shows.
        expect(post('{oops')).toMatchObject([{ title: '', text: '' }]);
        const quoted = { ...turn(5, 'user', `${THREAD_RESULT_PREFIX}\n{}`), turnSource: { source: 'chat' as const, chatId: 'thread-1' } };
        expect(turnToMessage('p1', quoted).threadResults).toEqual([]);
        expect(turnToMessage('p1', turn(6, 'user', 'typed')).threadResults).toEqual([]);
    });

    it('says what a call to CoC\'s own tools means, unless the user refused it', () => {
        const send = (approvalOutcome?: 'deny') => turnToMessage('p1', turn(1, 'assistant', '', { timeline: [{ type: 'tool-complete', timestamp: new Date(), toolCall: {
            id: 'c1', name: 'send_message', status: 'completed', startTime: new Date(), args: { thread: 't2', content: 'Go on' }, result: '{"thread":"t2"}', approvalOutcome } }] })).parts[0].kind.value;
        expect(send()).toMatchObject({ meaning: { chatIds: ['t2'], relay: { text: 'Go on' } } });
        expect(send('deny')).not.toHaveProperty('meaning');
    });

    it('uses the content when a turn has no timeline', () => {
        const message = turnToMessage('p1', turn(0, 'user', 'Fix the bug'));
        expect(message.parts.map(p => p.kind.value)).toEqual(['Fix the bug']);
        expect(message.role).toBe(Role.USER);
    });

    it('carries the recommended option index of a select question', () => {
        const ask = (patch: Record<string, unknown>) => turnToMessage('p1', turn(1, 'assistant', ''), [{
            batchId: 'b', questionId: 'q', question: 'Where?', type: 'select',
            options: [{ value: 'u', label: 'Ubuntu' }, { value: 'p', label: 'Project chat' }],
            turnIndex: 1, index: 0, batchSize: 1, ...patch,
        } as any]).parts[0].kind.value;
        expect(ask({ recommended: 1 })).toMatchObject({ options: ['Ubuntu', 'Project chat'], recommended: 1 });
        expect(ask({})).toMatchObject({ recommended: -1 });
        expect(ask({ type: 'yes-no', recommended: 1 })).toMatchObject({ options: ['Yes', 'No'], recommended: -1 });
    });

    it('never projects sensitive input as an ordinary question form', () => {
        const message = turnToMessage('p1', turn(1, 'assistant', ''), [{
            batchId: 'b', questionId: 'secret', question: 'Import cookies', type: 'sensitive-input',
            sink: 'browser.cookies', sinkArgs: { domain: 'example.com' }, turnIndex: 1, index: 0, batchSize: 1,
        }]);
        expect(message.parts[0].kind.value).toMatchObject({
            id: 'secret', text: 'Import cookies\n\nOpen this question in the desktop app.', options: [], allowText: false,
        });
        expect(message.parts[0].kind.value).not.toHaveProperty('sinkArgs');
    });

    it('drops the server-injected style, mode and skills blocks from a user turn', () => {
        const stored = '<chat-style>\nSelected style: Direct.\nBe brief.\n</chat-style>\n<coc-chat-mode>ask</coc-chat-mode>\nFix the bug';
        expect(turnToMessage('p1', turn(0, 'user', stored)).parts.map(p => p.kind.value)).toEqual(['Fix the bug']);
        // Assistant text is never rewritten.
        expect(turnToMessage('p1', turn(1, 'assistant', '<chat-style>x</chat-style> ok')).parts.map(p => p.kind.value))
            .toEqual(['<chat-style>x</chat-style> ok']);
    });
});

describe('turnToMessage: times', () => {
    const at = (h: number, m: number) => new Date(Date.UTC(2026, 11, 19, h, m));
    const iso = (t: { seconds: bigint } | undefined) => t ? timestampDate(t as Parameters<typeof timestampDate>[0]).toISOString() : undefined;

    it('dates a long reply from its first chunk and each part from when it was produced, not the final write', () => {
        const call = { id: 'c1', name: 'view', status: 'running' as const, startTime: at(15, 31), args: { path: 'a.ts' } };
        const message = turnToMessage('p1', turn(1, 'assistant', 'all', {
            // Written once when the reply ended.
            timestamp: at(16, 54),
            timeline: [
                { type: 'content', timestamp: at(15, 30), content: 'Looking.' },
                { type: 'tool-start', timestamp: at(15, 31), toolCall: call },
                { type: 'tool-complete', timestamp: at(15, 40), toolCall: { ...call, status: 'completed', endTime: at(15, 40), result: 'ok' } },
                { type: 'content', timestamp: at(15, 45), content: 'Found it.' },
                { type: 'tool-start', timestamp: at(16, 10), toolCall: { ...call, id: 'c2', startTime: at(16, 10) } },
                { type: 'content', timestamp: at(16, 50), content: 'Done.' },
            ],
        }));
        expect(iso(message.createdAt)).toBe(at(15, 30).toISOString());
        expect(message.parts.map(p => [p.id, iso(p.createdAt)])).toEqual([
            ['text-1', at(15, 30).toISOString()],
            ['tool-c1', at(15, 31).toISOString()],
            ['text-2', at(15, 45).toISOString()],
            ['tool-c2', at(16, 10).toISOString()],
            ['text-3', at(16, 50).toISOString()],
        ]);
    });

    it('gives three text parts written at different times increasing times', () => {
        const message = turnToMessage('p1', turn(1, 'assistant', 'abc', {
            timestamp: at(17, 0),
            timeline: [
                { type: 'content', timestamp: at(15, 0), content: 'a' },
                { type: 'tool-start', timestamp: at(15, 5), toolCall: { id: 'x', name: 'bash', status: 'running', startTime: at(15, 5) } },
                { type: 'content', timestamp: at(15, 30), content: 'b' },
                { type: 'goal-check', timestamp: at(15, 35), goalCheck: { id: 'g', round: 1, phase: 'started' } },
                { type: 'tool-start', timestamp: at(15, 40), toolCall: { id: 'y', name: 'bash', status: 'running', startTime: at(15, 40) } },
                { type: 'content', timestamp: at(16, 0), content: 'c' },
            ],
        }));
        const texts = message.parts.filter(p => p.kind.case === 'text').map(p => timestampDate(p.createdAt!).getTime());
        expect(texts).toEqual([at(15, 0).getTime(), at(15, 30).getTime(), at(16, 0).getTime()]);
    });

    it('dates a stored reply without a timeline from the prompt before it, and leaves its parts undated', () => {
        const prompt = turn(0, 'user', 'Fix it', { timestamp: at(15, 29) });
        const legacy = turn(1, 'assistant', 'Fixed.', { timestamp: at(16, 54) });
        const [user, reply] = turnsToMessages('p1', [prompt, legacy]);
        expect(iso(user.createdAt)).toBe(at(15, 29).toISOString());
        expect(iso(reply.createdAt)).toBe(at(15, 29).toISOString());
        expect(reply.parts[0].createdAt).toBeUndefined();
        // Alone (no prompt in the page), the stored time is all there is.
        expect(iso(turnToMessage('p1', legacy).createdAt)).toBe(at(16, 54).toISOString());
    });

    it('ignores timeline rows stored without a time (read back as the epoch)', () => {
        const message = turnToMessage('p1', turn(3, 'assistant', 'x', {
            timestamp: at(16, 54),
            timeline: [{ type: 'content', timestamp: new Date(0), content: 'x' }],
        }), [], at(15, 29));
        expect(iso(message.createdAt)).toBe(at(15, 29).toISOString());
        expect(message.parts[0].createdAt).toBeUndefined();
    });

    it('keeps each assistant turn\'s own start across a page', () => {
        const turns = [
            turn(0, 'user', 'go', { timestamp: at(15, 29) }),
            turn(1, 'assistant', 'a', { timestamp: at(16, 54), timeline: [{ type: 'content', timestamp: at(15, 30), content: 'a' }] }),
            turn(2, 'user', 'more', { timestamp: at(17, 0) }),
            turn(3, 'assistant', 'b', { timestamp: at(17, 5), timeline: [{ type: 'content', timestamp: at(17, 1), content: 'b' }] }),
        ];
        expect(turnsToMessages('p1', turns).map(m => iso(m.createdAt))).toEqual([
            at(15, 29).toISOString(), at(15, 30).toISOString(), at(17, 0).toISOString(), at(17, 1).toISOString(),
        ]);
    });
});

describe('turnsToMessages: steered messages', () => {
    const at = (h: number, m: number) => new Date(Date.UTC(2026, 11, 19, h, m));
    const iso = (t: { seconds: bigint } | undefined) => t ? timestampDate(t as Parameters<typeof timestampDate>[0]).toISOString() : undefined;
    const call = { id: 'c1', name: 'bash', status: 'running' as const, startTime: at(15, 30), args: { command: 'npm test' } };
    const steered = (turnIndex: number, id: string, time: Date, content: string) => turn(turnIndex, 'user', content, {
        timestamp: time, optimisticId: id, steered: true, timeline: [{ type: 'steering', steeringId: id, timestamp: time }],
    });
    /** One long reply with two messages steered into it (an 80-minute turn). */
    const reply = (turnIndex: number, extra: Partial<ConversationTurn> = {}) => turn(turnIndex, 'assistant', 'ab\n\nc', {
        timestamp: at(16, 48),
        tokenUsage: { inputTokens: 10, outputTokens: 5 } as ConversationTurn['tokenUsage'],
        timeline: [
            { type: 'content', timestamp: at(15, 29), content: 'a' },
            { type: 'tool-start', timestamp: at(15, 30), toolCall: call },
            { type: 'steering', steeringId: 's1', timestamp: at(16, 31) },
            // The call started before the steer: it finishes in its own message.
            { type: 'tool-complete', timestamp: at(16, 32), toolCall: { ...call, status: 'completed', result: 'ok' } },
            { type: 'content', timestamp: at(16, 33), content: 'b\n\n' },
            { type: 'steering', steeringId: 's2', timestamp: at(16, 40) },
            { type: 'content', timestamp: at(16, 41), content: 'c' },
        ],
        ...extra,
    });
    const text = (m: { parts: { kind: { case?: string; value?: unknown } }[] }) => m.parts.map(p => p.kind.case === 'text' ? p.kind.value : p.kind.case).join('|');

    it('shows each steered message where it arrived, with the reply after it as a new message', () => {
        const messages = turnsToMessages('p1', [
            turn(0, 'user', 'go', { timestamp: at(15, 28) }),
            reply(1),
            steered(2, 's1', at(16, 31), 'also check lint'),
            steered(3, 's2', at(16, 40), 'CI failed'),
        ]);
        expect(messages.map(m => [m.id, m.role, text(m)])).toEqual([
            ['t0', Role.USER, 'go'],
            ['t1', Role.ASSISTANT, 'a|toolCall'],
            ['t2', Role.USER, 'also check lint'],
            ['t1.1', Role.ASSISTANT, 'b\n\n'],
            ['t3', Role.USER, 'CI failed'],
            ['t1.2', Role.ASSISTANT, 'c'],
        ]);
        const times = messages.map(m => iso(m.createdAt));
        expect(times).toEqual([at(15, 28), at(15, 29), at(16, 31), at(16, 33), at(16, 40), at(16, 41)].map(d => d.toISOString()));
        expect(messages[1].parts[1].kind.value).toMatchObject({ status: ToolCallStatus.SUCCEEDED, output: 'ok' });
        // The reply's usage goes with its last message only.
        expect(messages.map(m => !!m.usage)).toEqual([false, false, false, false, false, true]);
    });

    it('splits a reply stored after the messages steered into it the same way', () => {
        const messages = turnsToMessages('p1', [
            turn(0, 'user', 'go', { timestamp: at(15, 28) }),
            steered(1, 's1', at(16, 31), 'also check lint'),
            steered(2, 's2', at(16, 40), 'CI failed'),
            reply(3),
        ]);
        expect(messages.map(m => m.id)).toEqual(['t0', 't3', 't1', 't3.1', 't2', 't3.2']);
    });

    it('keeps the streaming message at the end of a running reply, even before it has output', () => {
        const messages = turnsToMessages('p1', [
            turn(0, 'user', 'go', { timestamp: at(15, 28) }),
            reply(1, { streaming: true, timeline: [{ type: 'content', timestamp: at(15, 29), content: 'a' }, { type: 'steering', steeringId: 's1', timestamp: at(16, 31) }] }),
            steered(2, 's1', at(16, 31), 'also check lint'),
        ]);
        expect(messages.map(m => [m.id, m.streaming])).toEqual([['t0', false], ['t1', false], ['t2', false], ['t1.1', true]]);
    });

    it('leaves a steered message whose reply is not in the page, and ordinary messages, as they are', () => {
        const messages = turnsToMessages('p1', [
            steered(2, 's1', at(16, 31), 'also check lint'),
            turn(3, 'user', 'typed', { optimisticId: 'o3' }),
            turn(4, 'assistant', 'ok', { timeline: [{ type: 'content', timestamp: at(17, 0), content: 'ok' }] }),
        ]);
        expect(messages.map(m => m.id)).toEqual(['t2', 't3', 't4']);
    });

    it('leaves out an empty assistant message (a placeholder left behind) but keeps one that is streaming', () => {
        const messages = turnsToMessages('p1', [
            turn(0, 'user', 'go', { timestamp: at(15, 28) }),
            turn(1, 'assistant', 'done', { timeline: [{ type: 'content', timestamp: at(15, 29), content: 'done' }] }),
            turn(2, 'assistant', '', { timestamp: at(16, 54) }),
            turn(3, 'user', 'next', { timestamp: at(16, 31) }),
            turn(4, 'assistant', '', { streaming: true }),
        ]);
        expect(messages.map(m => m.id)).toEqual(['t0', 't1', 't3', 't4']);
    });
});

describe('turnToMessage: compactions', () => {
    it('puts a provider compaction inside its turn, updated in place as it settles', () => {
        const message = turnToMessage('p1', turn(4, 'assistant', '', {
            timeline: [
                { type: 'content', timestamp: new Date(), content: 'Reading.' },
                { type: 'compaction', timestamp: new Date(Date.UTC(2026, 11, 12, 21)), compaction: { id: 'c1', phase: 'started', trigger: 'threshold', tokensBefore: 180000 } },
                { type: 'compaction', timestamp: new Date(Date.UTC(2026, 11, 12, 21)), compaction: { id: 'c1', phase: 'completed', trigger: 'threshold', tokensBefore: 180000, tokensAfter: 40000 } },
                { type: 'content', timestamp: new Date(), content: 'Done.' },
            ],
        }));
        expect(message.parts.map(p => [p.id, p.kind.case])).toEqual([['text-1', 'text'], ['compaction-c1', 'compaction'], ['text-2', 'text']]);
        expect(message.parts[1].kind.value).toMatchObject({ phase: CompactionPhase.DONE, source: CompactionSource.PROVIDER, trigger: 'threshold', tokensBefore: 180000n, tokensAfter: 40000n });
    });

    it('makes a /compact result turn a message holding only a COMMAND compaction part', () => {
        const message = turnToMessage('p1', turn(5, 'assistant', 'Context compacted — removed 12 messages, freed ~3400 tokens', { displayOnly: true, compactionSummary: 'Summary.' }));
        expect(message.parts.map(p => p.kind.case)).toEqual(['compaction']);
        expect(message.parts[0].kind.value).toMatchObject({ id: 't5', phase: CompactionPhase.DONE, source: CompactionSource.COMMAND, messagesRemoved: 12n, tokensRemoved: 3400n, summary: 'Summary.' });
    });
});

describe('liveOutputWaker', () => {
    it('wakes on streamed chunks, keeps following after a run completes, and stops when closed', async () => {
        const bus = createProcessEventBus();
        const waker = liveOutputWaker(bus, 'p1', new AbortController().signal);
        const timed = async (fn: () => Promise<void>) => { const at = Date.now(); await fn(); return Date.now() - at; };

        bus.emitProcessOutput('p1', 'a');
        expect(await timed(() => waker.wait(5_000))).toBeLessThan(1_000);
        const waiting = waker.wait(5_000);
        bus.emitProcessOutput('p1', 'b');
        expect(await timed(() => waiting)).toBeLessThan(1_000);

        // A completed run drops its emitter; the next turn's chunks still wake the waker.
        bus.emitProcessComplete('p1', 'completed', 10);
        await waker.wait(1);
        const next = waker.wait(5_000);
        bus.emitProcessOutput('p1', 'c');
        expect(await timed(() => next)).toBeLessThan(1_000);

        // Other output kinds don't wake it; closing stops chunks from waking it.
        bus.emitProcessEvent('p1', { type: 'tool-start', toolCallId: 'x' } as never);
        expect(await timed(() => waker.wait(30))).toBeGreaterThanOrEqual(25);
        waker.close();
        bus.emitProcessOutput('p1', 'd');
        expect(await timed(() => waker.wait(30))).toBeGreaterThanOrEqual(25);
    });
});

describe('headIsListedOut', () => {
    const head = (over: Record<string, unknown> = {}) => ({
        id: 'c', type: 'chat', status: 'completed', archived: false, startTime: new Date('2026-12-01T00:00:00Z'),
        lastEventAt: new Date('2026-12-10T00:00:00Z'), hasDreamStep: false, hasOpenMarks: false, ...over,
    }) as Parameters<typeof headIsListedOut>[0];
    const group = { name: 'App', members: [], adoptedAt: '2026-12-11T00:00:00Z' } as unknown as Parameters<typeof headIsListedOut>[1];
    const hideDone = { includeDone: false };

    it('drops archived and unpinned chats where those are filtered out', () => {
        expect(headIsListedOut(head({ archived: true }), undefined, { includeDone: true })).toBe(true);
        expect(headIsListedOut(head({ archived: true }), undefined, { includeDone: true, includeArchived: true })).toBe(false);
        expect(headIsListedOut(head(), undefined, { includeDone: true, pinnedOnly: true })).toBe(true);
        expect(headIsListedOut(head({ pinnedAt: '2026-12-01T00:00:00Z' }), undefined, { includeDone: true, pinnedOnly: true })).toBe(false);
    });

    it('drops chats quiet since before the project was adopted, as done', () => {
        expect(headIsListedOut(head(), group, hideDone)).toBe(true);
        expect(headIsListedOut(head({ lastEventAt: new Date('2026-12-12T00:00:00Z') }), group, hideDone)).toBe(false);
        expect(headIsListedOut(head(), undefined, hideDone)).toBe(false);
        expect(headIsListedOut(head(), group, { includeDone: true })).toBe(false);
    });

    it('keeps chats whose state could differ from the columns', () => {
        expect(headIsListedOut(head({ hasOpenMarks: true }), group, hideDone)).toBe(false);
        for (const status of ['running', 'queued', 'cancelling']) {
            expect(headIsListedOut(head({ status }), group, hideDone)).toBe(false);
        }
    });

    it('follows a thread mark over the adoption time', () => {
        const marked = (mark: { resolved: boolean; at: string }) => ({ ...group, threadMarks: { c: mark } }) as unknown as Parameters<typeof headIsListedOut>[1];
        expect(headIsListedOut(head(), marked({ resolved: false, at: '2026-12-11T00:00:00Z' }), hideDone)).toBe(false);
        expect(headIsListedOut(head({ lastEventAt: new Date('2026-12-12T00:00:00Z') }), marked({ resolved: true, at: '2026-12-13T00:00:00Z' }), hideDone)).toBe(true);
    });
});

describe('Connect RPC: ChatService', () => {
    let tmpDir: string;
    let entries: ProcessIndexEntry[];
    let processes: Map<string, AIProcess>;
    let searchedFor: string[] = [];
    const skillsByRepo: Record<string, Extension[]> = {};
    let turns: Map<string, ConversationTurn[]>;
    /** Read state per chat id, as the store's seen map keeps it. */
    let seenMap: Record<string, string> = {};
    let rest: { method: string; url: string; body: unknown }[];
    let queueCalls: unknown[][] = [];
    /** Task bodies CreateChat enqueued. */
    let enqueued: unknown[] = [];
    /** Canned REST answers for a test, keyed by `METHOD url`; they may also change the fake store. */
    let restReplies: Record<string, () => { status?: number; body: unknown }>;
    /** UpdateChat writes, as `[op, id, value]`. */
    let updates: unknown[][];
    /** Turn action calls (pin, archive, rewind, answers), as `[op, ...args]`. */
    let turnCalls: unknown[][];
    /** Set to make the next rewinds fail. */
    let rewindFailure: Error | undefined;
    /** CompletePrompt calls the prompt suggestion ops saw. */
    let completeCalls: unknown[];
    let rpcServer: http.Server;
    let baseUrl: string;
    /** Extension slash commands run, as `[workspace, chat, name, args]`. */
    const commandRuns: unknown[][] = [];

    function addProcess(entry: Partial<ProcessIndexEntry> & { id: string; workspaceId: string }, extra: Partial<AIProcess> = {}, history: ConversationTurn[] = []) {
        entries.push({ status: 'completed', type: 'chat', startTime: '2026-12-12T20:00:00Z', promptPreview: entry.id, ...entry });
        // The process mirrors its index entry, as the real store keeps them in one row.
        processes.set(entry.id, {
            id: entry.id, type: 'chat', promptPreview: entry.promptPreview ?? entry.id, fullPrompt: '', status: entry.status ?? 'completed',
            startTime: new Date(entry.startTime ?? '2026-12-12T20:00:00Z'), title: entry.title, customTitle: entry.customTitle,
            parentProcessId: entry.parentProcessId, pinnedAt: entry.pinnedAt, archived: entry.archived, lastMessagePreview: entry.lastMessagePreview,
            lastEventAt: entry.activityAt ? new Date(entry.activityAt) : undefined,
            ...extra,
            metadata: { workspaceId: entry.workspaceId, ...(entry.resolution ? { threadResolution: entry.resolution } : {}), ...(extra.metadata ?? {}) },
        } as AIProcess);
        turns.set(entry.id, history);
    }

    /** Workspace each summaries read asked for; '*' for an unscoped read. */
    const summaryScopes: string[] = [];
    /** Ids summaries reads were narrowed to. */
    const summaryIds: string[] = [];
    /** Streamed output, as the executor emits it while a turn runs. */
    const outputBus = createProcessEventBus();
    /** Turns in progress as the executor holds them, ahead of the stored streaming turn. */
    const liveTurns = new Map<string, LiveStreamingTurn>();
    const store = {
        getWorkspaces: async () => [...new Set(entries.map(e => e.workspaceId))].map(id => ({ id })),
        getProcessSummaries: async (filter?: { workspaceId?: string; ids?: string[]; archived?: boolean }) => {
            summaryScopes.push(filter?.workspaceId ?? '*');
            if (filter?.ids) {summaryIds.push(...filter.ids);}
            const list = entries.filter(e => (!filter?.workspaceId || e.workspaceId === filter.workspaceId)
                && (!filter?.ids || filter.ids.includes(e.id))
                && (filter?.archived === undefined || !!e.archived === filter.archived));
            return { entries: list, total: list.length };
        },
        getProcess: async (id: string) => processes.get(id),
        getSeenMap: (workspaceId: string) => Object.fromEntries(Object.entries(seenMap).filter(([id]) => entries.some(e => e.id === id && e.workspaceId === workspaceId))),
        getProcessHistory: async (id: string, _ws: string | undefined, options: { limit?: number; beforeTurnIndex?: number } = {}) => {
            const process = processes.get(id);
            if (!process) {return undefined;}
            const all = (turns.get(id) ?? []).filter(t => options.beforeTurnIndex === undefined || t.turnIndex < options.beforeTurnIndex);
            const page = all.slice(-(options.limit ?? 30));
            return { process, page: { turns: page, oldestTurnIndex: page[0]?.turnIndex ?? null, hasMore: page.length < all.length, totalTurns: all.length, historyRevision: 1 } };
        },
        getAllProcesses: async () => [...processes.values()],
        searchConversations: async (query: string) => {
            searchedFor.push(query);
            if (query === 'bad"') {throw new Error('fts5: syntax error');}
            const results = [...turns.entries()].flatMap(([processId, list]) => list
                .filter(t => t.content.toLowerCase().includes(query.toLowerCase()))
                .map(t => ({ processId, turnIndex: t.turnIndex, role: t.role, snippet: t.content.replace(new RegExp(query, 'i'), m => `<mark>${m}</mark>`), rank: 0 })));
            return { results, total: results.length };
        },
        ...outputBus,
        getLiveStreamingTurn: (id: string) => liveTurns.get(id),
    } as unknown as ProcessStore;

    let settingsCalls: unknown[][] = [];
    let compactFailure: Error | undefined;
    let cancelChat: ChatSettingsOps['cancel'] | undefined;

    beforeEach(async () => {
        searchedFor = [];
        seenMap = {};
        liveTurns.clear();
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-rpc-chats-'));
        entries = [];
        processes = new Map();
        turns = new Map();
        rest = [];
        queueCalls = [];
        enqueued = [];
        restReplies = {};
        fs.mkdirSync(path.join(tmpDir, 'repos', PROJECT), { recursive: true });
        fs.writeFileSync(path.join(tmpDir, 'repos', PROJECT, 'group.json'), JSON.stringify({ name: 'App', members: [], orchestratorProcessId: 'orch', adoptedAt: '2026-12-12T10:00:00Z' }));

        // Send and note ops that record each call by its former REST shape and answer from restReplies.
        const messageOp = async (id: string, kind: 'message' | 'note', body: Record<string, unknown>, workspaceId?: string) => {
            const url = `/api/processes/${encodeURIComponent(id)}/${kind}${workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ''}`;
            rest.push({ method: 'POST', url, body });
            const canned = restReplies[`POST ${url}`];
            const reply = canned ? canned() : url.includes('missing') ? { status: 404, body: { error: 'Process not found' } } : { body: {} };
            const answer = reply.body as { error?: string; code?: string };
            if ((reply.status ?? 200) >= 400) {throw new APIError(reply.status!, answer.error ?? '', answer.code);}
            return reply.body as never;
        };
        const messages = {
            sendMessage: (id: string, body: Record<string, unknown>, workspaceId?: string) => messageOp(id, 'message', body, workspaceId),
            retargetNote: (id: string, body: Record<string, unknown>, workspaceId?: string) => messageOp(id, 'note', body, workspaceId),
        } as unknown as ChatMessageOps;

        updates = [];
        completeCalls = [];
        const chatUpdates: ChatUpdates = {
            setPinned: async (id, pinned) => { updates.push(['pinned', id, pinned]); },
            setArchived: async (id, archived) => { updates.push(['archived', id, archived]); },
            setUnread: async (id, unread) => { updates.push(['unread', id, unread]); },
            setResolved: async (id, resolved) => { updates.push(['resolved', id, resolved]); },
            setFolder: async (id, folderId) => {
                if (folderId === 'folder-elsewhere') {throw new ChatUpdateError(400, 'the folder belongs to a different workspace');}
                updates.push(['folder', id, folderId]);
            },
            folderOf: (_ws, id) => id === 'g1' ? 'folder-1' : undefined,
            move: async (id, workspaceId) => {
                updates.push(['move', id, workspaceId]);
                if (id === 'g1') {throw new ChatUpdateError(409, 'wait for the chat to finish before moving it');}
                addProcess({ id: `${id}-moved`, workspaceId, title: 'Failing', parentProcessId: 'orch' });
                return `${id}-moved`;
            },
        };
        const chatActions: ChatActions = {
            fork: async id => {
                updates.push(['fork', id]);
                addProcess({ id: `${id}-fork`, workspaceId: GLOBAL, title: 'Trip plan (fork)' });
                return processes.get(`${id}-fork`)!;
            },
            deleteQueued: async (id, messageId) => { updates.push(['deleteQueued', id, messageId]); },
            retryUsageLimitNow: async id => { updates.push(['retryNow', id]); return id === 'g1'; },
        };
        settingsCalls = [];
        compactFailure = undefined;
        cancelChat = undefined;
        let padRevision = 0;
        const chatSettings: ChatSettingsOps = {
            patch: async (id, patch) => { settingsCalls.push(['patch', id, patch]); if (patch.metadata) {const p = processes.get(id)!; p.metadata = { ...p.metadata, ...patch.metadata } as AIProcess['metadata'];} return processes.get(id)!; },
            remove: async id => { settingsCalls.push(['remove', id]); },
            cancel: async id => {
                settingsCalls.push(['cancel', id]);
                if (cancelChat) return cancelChat(id);
                return { cancelled: true, processId: id, status: 'cancelled', ...(id === 't1' ? { restoredMessages: ['queued while waiting'] } : {}) } as never;
            },
            compact: async (id, instructions) => {
                settingsCalls.push(['compact', id, instructions]);
                if (compactFailure) {throw compactFailure;}
                return { state: 'completed', messagesRemoved: 3, tokensRemoved: 1200 };
            },
            cancelCompaction: async id => { settingsCalls.push(['cancelCompaction', id]); if (id !== 'g1') {throw new APIError(409, 'Compaction is no longer queued.');} },
            setAutoCompact: async (id, settings) => { settingsCalls.push(['setAutoCompact', id, settings]); return { ...settings }; },
            resumeAutoCompact: async id => { settingsCalls.push(['resumeAutoCompact', id]); return { enabled: true, thresholdTokens: 1 }; },
            getPad: async () => ({ rows: [{ id: 'r1', key: 'Region', value: 'west', updatedAt: '2026-12-14T00:00:00.000Z', updatedBy: 'ai' }], note: 'n', revision: padRevision }),
            replacePad: async (id, input) => {
                settingsCalls.push(['replacePad', id, input]);
                if (input.expectedRevision !== padRevision) {throw new PadConflictError({ rows: [], note: '', revision: padRevision });}
                padRevision++;
                return { rows: [], note: input.note, revision: padRevision };
            },
            cancelUsageLimitRetry: async id => { settingsCalls.push(['cancelUsageLimitRetry', id]); return id === 'g1'; },
            resumeRestartNow: async id => { settingsCalls.push(['resumeRestartNow', id]); return true; },
            cancelRestartResume: async id => { settingsCalls.push(['cancelRestartResume', id]); return id === 'g1'; },
        };
        turnCalls = [];
        rewindFailure = undefined;
        const turnActions: TurnActions = {
            setPinned: async (id, index, pinned) => { turnCalls.push(['pin', id, index, pinned]); return { pinnedAt: pinned ? '2026-12-14T00:00:00.000Z' : null }; },
            setArchived: async (id, index, archived) => { turnCalls.push(['archive', id, index, archived]); },
            rewind: async (id, index) => {
                turnCalls.push(['rewind', id, index]);
                if (rewindFailure) {throw rewindFailure;}
                const list = turns.get(id) ?? [];
                const target = list.find(t => t.turnIndex === index);
                turns.set(id, list.filter(t => t.turnIndex < index));
                return { restored: { content: target?.content ?? '' }, turnsRemoved: list.length - (turns.get(id)?.length ?? 0) };
            },
            answerQuestions: async (id, batchId, answers) => { turnCalls.push(['answer', id, batchId, answers]); },
        };
        const handleRpc = createRpcHandler(router => {
            const impl = registerChatService(router, {
            turnActions,
            machineName: () => 'test-box',
            queue: {
                task: async (id: string) => QUEUED_TASKS.has(id) ? { row: { id, type: 'chat', status: 'queued' }, position: 0 } : undefined,
                cancel: (id: string) => { queueCalls.push(['cancel', id]); return { cancelled: true }; },
                create: async (body: unknown) => { enqueued.push(body); return { task: { id: 'task-9' } }; },
                detail: async (id: string) => QUEUED_TASKS.has(id) ? { task: { id, type: 'chat', status: 'queued' } } : undefined,
                providerChoices: async (id: string) => { queueCalls.push(['providerChoices', id]); return ['auto', 'codex']; },
                setProvider: async (id: string, provider: string) => { queueCalls.push(['setProvider', id, provider]); return { task: { id } }; },
            } as unknown as QueueOps,
            dataDir: tmpDir, store, messages,
            pollMs: 10, heartbeatMs: 1000, searchWarmupMs: -1, chatUpdates, chatActions, chatSettings,
            skills: { list: async repoId => skillsByRepo[repoId] ?? [] },
            promptSuggestions: {
                complete: async req => {
                    completeCalls.push(req);
                    return req.prefix === 'fix the ' ? { completion: 'bug now', source: 'history', historySource: 'initial' } : { completion: null };
                },
            },
            canvasExtensions: {
                runCommand: async (ws, chatId, name, args) => {
                    commandRuns.push([ws, chatId, name, args]);
                    if (name === 'broken') {throw new Error('Command failed: broken');}
                    return name === 'kusto';
                },
            },
            pullRequests: {
                refresh: async () => {},
                forChat: id => id === 't1' ? [create(PullRequestSchema, { number: 7, url: 'https://github.com/o/r/pull/7', state: PullRequestState.OPEN, checks: ChecksState.PASSING, repo: 'o/r' })] : [],
            },
            });
            router.service(EventService, createEventService({ watchChats: impl.watchChats, watchChat: impl.watchChat }));
        });
        rpcServer = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => rpcServer.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(rpcServer.address() as AddressInfo).port}`;

        addProcess({ id: 'g1', workspaceId: GLOBAL, customTitle: 'Trip plan', pinnedAt: '2026-12-12T21:00:00Z', activityAt: '2026-12-12T20:00:00Z' },
            { metadata: { provider: 'claude', model: 'opus' } as AIProcess['metadata'] },
            [turn(0, 'user', 'Plan a trip'), turn(1, 'assistant', 'Here is a plan')]);
        addProcess({ id: 'g2', workspaceId: GLOBAL, title: 'Failing', status: 'failed', activityAt: '2026-12-12T22:00:00Z' });
        addProcess({ id: 'orch', workspaceId: PROJECT, title: 'App', activityAt: '2026-12-12T22:00:00Z' });
        addProcess({ id: 't1', workspaceId: PROJECT, title: 'Ask me', parentProcessId: 'orch', status: 'running', pendingAskUserCount: 1, activityAt: '2026-12-12T22:30:00Z' },
            { status: 'running', pendingAskUser: [{ batchId: 'b1', questionId: 'q1', question: 'Which?', type: 'select', options: [{ value: 'a', label: 'Option A' }, { value: 'b', label: 'Option B' }], turnIndex: 1 }] });
        addProcess({ id: 't-old', workspaceId: PROJECT, title: 'Old', activityAt: '2026-12-12T09:00:00Z' });
        addProcess({ id: 'archived', workspaceId: GLOBAL, archived: true });
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        backgroundCommandsTracker.dispose();
        for (const server of [rpcServer]) {
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const chats = () => createCocClient(ChatService, createCocTransport({ baseUrl }));

    it('completes a typed prompt through the prompt suggestion ops', async () => {
        const hit = await chats().completePrompt({ prefix: 'fix the ', projectId: PROJECT, chatId: 't1', surface: 'follow-up', mode: 'history' });
        expect([hit.completion, hit.source, hit.historySource]).toEqual(['bug now', 'history', 'initial']);
        expect(completeCalls).toEqual([{ prefix: 'fix the ', workspaceId: PROJECT, processId: 't1', surface: 'follow-up', mode: 'history' }]);
        const miss = await chats().completePrompt({ prefix: 'zzz' });
        expect([miss.completion, miss.source, miss.historySource]).toEqual(['', '', '']);
    });

    it('lists global chats pinned first, skipping archived ones', async () => {
        const { chats: list } = await chats().listChats({});
        expect(list.map(c => [c.id, c.kind, c.state, c.title])).toEqual([
            ['g1', ChatKind.CHAT, ChatState.IDLE, 'Trip plan'],
            ['g2', ChatKind.CHAT, ChatState.FAILED, 'Failing'],
        ]);
    });

    it('shows a chat whose turn left a command running as working, with the command on the row', async () => {
        backgroundCommandsTracker.set('g1', [{ id: 'sh1', description: 'Uninstall .NET', pid: process.pid }]);
        backgroundCommandsTracker.set('t1', [{ id: 'sh2', pid: process.pid }]);
        try {
            const { chats: list } = await chats().listChats({});
            const g1 = list.find(c => c.id === 'g1');
            expect(g1?.state).toBe(ChatState.WORKING);
            expect(g1?.backgroundCommands.map(c => [c.id, c.description, c.pid])).toEqual([['sh1', 'Uninstall .NET', process.pid]]);
            // A question still wins: the user is needed, and the command shows beside it.
            const t1 = (await chats().getChat({ id: 't1' })).chat;
            expect(t1?.state).toBe(ChatState.NEEDS_YOU);
            expect(t1?.backgroundCommands.map(c => c.id)).toEqual(['sh2']);
        } finally {
            backgroundCommandsTracker.dispose();
        }
        expect((await chats().getChat({ id: 'g1' })).chat?.backgroundCommands).toEqual([]);
    });

    it('sends the chat\'s checklist, following the live reply, until a finished one is left behind', async () => {
        const list = turns.get('g1')!;
        const before = [...list];
        const call = (id: string, ...done: boolean[]) => ({ type: 'tool-complete' as const, timestamp: new Date(), toolCall: {
            id, name: 'mcp__coc_llm_tools__update_checklist', status: 'completed', startTime: new Date(),
            args: { title: 'Ship it', steps: done.map((d, i) => ({ text: `Step ${i + 1}`, status: d ? 'done' : 'pending' })) },
        } as unknown as ToolCall });
        const checklist = async () => (await chats().getChat({ id: 'g1' })).chat?.checklist;
        try {
            expect(await checklist()).toBeUndefined();
            list.push(turn(2, 'user', 'Ship'), turn(3, 'assistant', '', { streaming: true, timeline: [call('c1', false, false)] }));
            expect(await checklist()).toMatchObject({ title: 'Ship it', items: [
                { text: 'Step 1', status: ChecklistItemStatus.PENDING }, { text: 'Step 2', status: ChecklistItemStatus.PENDING }] });
            // The stored turn lags behind the live one.
            liveTurns.set('g1', { content: '', timeline: [call('c1', false, false), call('c2', true, false)] });
            expect((await checklist())?.items.map(i => i.status)).toEqual([ChecklistItemStatus.DONE, ChecklistItemStatus.PENDING]);
            liveTurns.delete('g1');
            list[3] = turn(3, 'assistant', 'Shipped', { timeline: [call('c1', true, true)] });
            expect((await checklist())?.items).toHaveLength(2);
            list.push(turn(4, 'user', 'Thanks'), turn(5, 'assistant', 'Any time'));
            expect(await checklist()).toBeUndefined();
        } finally {
            liveTurns.delete('g1');
            list.splice(0, list.length, ...before);
        }
    });

    it('marks finished chats unread until their end time is stored as seen', async () => {
        addProcess({ id: 'u1', workspaceId: GLOBAL, status: 'completed', endTime: '2026-12-12T21:30:00.000Z' }, { endTime: new Date('2026-12-12T21:30:00.000Z') });
        addProcess({ id: 'u2', workspaceId: GLOBAL, status: 'failed', endTime: '2026-12-12T21:40:00.000Z' }, { endTime: new Date('2026-12-12T21:40:00.000Z') });
        addProcess({ id: 'u3', workspaceId: GLOBAL, status: 'running' });
        seenMap = { u2: '2026-12-12T21:40:00.000Z' };
        const unread = async () => Object.fromEntries((await chats().listChats({})).chats.filter(c => c.id.startsWith('u')).map(c => [c.id, c.unread]));
        expect(await unread()).toEqual({ u1: true, u2: false, u3: false });
        // Seen before it ended (an older turn) is still unread.
        seenMap = { u1: '2026-12-12T21:00:00.000Z', u2: '2026-12-12T21:40:00.000Z' };
        expect(await unread()).toEqual({ u1: true, u2: false, u3: false });
        expect((await chats().getChat({ id: 'u2' })).chat?.unread).toBe(false);
        expect((await chats().getChat({ id: 'u1' })).chat?.unread).toBe(true);
    });

    it('lists a project chat and its threads with states, hiding resolved ones unless asked', async () => {
        const { chats: list } = await chats().listChats({ projectId: PROJECT });
        expect(list.map(c => [c.id, c.kind, c.state, c.parentChatId])).toEqual([
            ['t1', ChatKind.THREAD, ChatState.NEEDS_YOU, 'orch'],
            ['orch', ChatKind.PROJECT_CHAT, ChatState.IDLE, ''],
        ]);
        // The project's own chat is named after the project, not after its first prompt.
        expect(list.find(c => c.id === 'orch')?.title).toBe('App project chat');
        const all = await chats().listChats({ projectId: PROJECT, includeDone: true, kinds: [ChatKind.THREAD] });
        expect(all.chats.map(c => [c.id, c.state])).toEqual([['t1', ChatState.NEEDS_YOU], ['t-old', ChatState.DONE]]);
        summaryScopes.length = 0;
        const everywhere = await chats().listChats({ allProjects: true });
        // Only the global and project workspaces are read, never every repo's chats at once.
        expect(summaryScopes).not.toContain('*');
        expect(everywhere.chats.map(c => c.id).sort()).toEqual(['g1', 'g2', 'orch', 't1']);
        const inbox = await chats().listChats({ allProjects: true, states: [ChatState.NEEDS_YOU, ChatState.FAILED, ChatState.WORKING] });
        expect(inbox.chats.map(c => c.id).sort()).toEqual(['g2', 't1']);
    });

    it('reads summaries only for chats a list can show when the store lists heads', async () => {
        const listing = await chats().listChats({ projectId: PROJECT });
        const done = await chats().listChats({ projectId: PROJECT, includeDone: true });
        // Heads as the SQLite store derives them from the same rows.
        (store as { listProcessHeads?: unknown }).listProcessHeads = async ({ workspaceId }: { workspaceId: string }) => entries
            .filter(e => e.workspaceId === workspaceId)
            .map(e => ({
                id: e.id, type: e.type, status: e.status, archived: !!e.archived, pinnedAt: e.pinnedAt,
                startTime: new Date(e.startTime), lastEventAt: e.activityAt ? new Date(e.activityAt) : undefined,
                hasDreamStep: false, hasOpenMarks: (e.pendingAskUserCount ?? 0) > 0 || !!e.resolution,
            }));
        try {
            summaryIds.length = 0;
            expect((await chats().listChats({ projectId: PROJECT })).chats).toEqual(listing.chats);
            // t-old went quiet before the project was adopted: done, so never read.
            expect(summaryIds.sort()).toEqual(['orch', 't1']);
            expect((await chats().listChats({ projectId: PROJECT, includeDone: true })).chats).toEqual(done.chats);
        } finally {
            delete (store as { listProcessHeads?: unknown }).listProcessHeads;
        }
    });

    it('lists only pinned chats outside any project with pinned_only', async () => {
        addProcess({ id: 't-pinned', workspaceId: PROJECT, title: 'Pinned thread', parentProcessId: 'orch', pinnedAt: '2026-12-12T21:00:00Z' });
        const sidebar = await chats().listChats({ pinnedOnly: true, includeDone: true });
        expect(sidebar.chats.map(c => c.id)).toEqual(['g1']);
        const everywhere = await chats().listChats({ allProjects: true, pinnedOnly: true, includeDone: true });
        expect(everywhere.chats.map(c => c.id).sort()).toEqual(['g1', 't-pinned']);
    });

    it('lists pinned chats newest pin first, with each row\'s pin time when asked for detail', async () => {
        addProcess({ id: 't-old-pin', workspaceId: PROJECT, title: 'Pinned long ago', parentProcessId: 'orch', pinnedAt: '2026-12-01T00:00:00Z', activityAt: '2026-12-13T00:00:00Z' });
        addProcess({ id: 't-new-pin', workspaceId: PROJECT, title: 'Pinned just now', parentProcessId: 'orch', pinnedAt: '2026-12-13T00:00:00Z', activityAt: '2026-12-02T00:00:00Z' });
        const { chats: rows } = await chats().listChats({ allProjects: true, pinnedOnly: true, includeDone: true, includeDetail: true });
        expect(rows.map(c => c.id)).toEqual(['t-new-pin', 'g1', 't-old-pin']);
        expect(rows.map(c => c.detail?.pinnedAt && timestampDate(c.detail.pinnedAt).toISOString())).toEqual([
            '2026-12-13T00:00:00.000Z', '2026-12-12T21:00:00.000Z', '2026-12-01T00:00:00.000Z',
        ]);
        expect(rows[0].detail?.workspaceId).toBe(PROJECT);
        // Without detail, rows stay light.
        expect((await chats().listChats({ allProjects: true, pinnedOnly: true, includeDone: true })).chats[0].detail).toBeUndefined();
    });

    it.each([false, true])('reads completed pages once with the archive filter (includeArchived=%s)', async includeArchived => {
        for (let i = 0; i < 1100; i++) {
            addProcess({
                id: `done-${i}`, workspaceId: PROJECT, parentProcessId: 'orch',
                activityAt: '2026-12-01T00:00:00Z', archived: i % 5 === 0,
                ...(i === 1 ? { pinnedAt: '2026-12-13T00:00:00Z' } : {}),
            });
        }
        addProcess({ id: 'foreign', workspaceId: 'group-other', activityAt: '2026-12-01T00:00:00Z' });
        const request = { projectId: PROJECT, includeDone: true, includeArchived, states: [ChatState.DONE], kinds: [ChatKind.THREAD], pageSize: 50 };
        const first = await chats().listChats(request);
        const second = await chats().listChats({ ...request, pageToken: first.nextPageToken });
        const heads = vi.fn(() => { throw new Error('archive filtering must not enumerate heads'); });
        (store as { listProcessHeads?: unknown }).listProcessHeads = heads;
        const summaries = vi.spyOn(store, 'getProcessSummaries');
        try {
            expect(await chats().listChats(request)).toEqual(first);
            expect(await chats().listChats({ ...request, pageToken: first.nextPageToken })).toEqual(second);
            expect(first.chats).toHaveLength(50);
            expect(first.chats[0].id).toBe('done-1');
            expect(first.nextPageToken).toBe('50');
            expect(new Set([...first.chats, ...second.chats].map(c => c.id)).size).toBe(100);
            expect(summaries).toHaveBeenCalledTimes(2);
            expect(summaries).toHaveBeenNthCalledWith(1, { workspaceId: PROJECT, ...(!includeArchived ? { archived: false } : {}) });
            expect(heads).not.toHaveBeenCalled();
        } finally {
            summaries.mockRestore();
            delete (store as { listProcessHeads?: unknown }).listProcessHeads;
        }
    });

    it('names the checkouts a chat works in (work_repo_ids) on GetChat', async () => {
        addProcess({ id: 'r1', workspaceId: 'ws-repo', title: 'Repo chat' });
        expect((await chats().getChat({ id: 'r1' })).chat?.workRepoIds).toEqual(['ws-repo']);
        expect((await chats().getChat({ id: 'g1' })).chat?.workRepoIds).toEqual([]);
        expect((await chats().getChat({ id: 't1' })).chat?.workRepoIds).toEqual([]);
    });

    it('says where a chat runs and carries its latest /compact run', async () => {
        addProcess({ id: 'r2', workspaceId: 'ws-repo', title: 'Repo chat' }, { metadata: { compaction: { state: 'completed', messagesRemoved: 3, summary: 'S' } } } as Partial<AIProcess>);
        addProcess({ id: 's1', workspaceId: 'sandbox-abc', title: 'Sandbox chat' });
        const { chat: repo } = await chats().getChat({ id: 'r2' });
        expect(repo?.runLocation).toMatchObject({ kind: RunLocationKind.SERVER, machine: 'test-box' });
        expect(repo?.compaction).toMatchObject({ state: 'completed', messagesRemoved: 3, summary: 'S' });
        // No sandbox record left (this store has no database): the sandbox was deleted.
        const { chat: sandbox } = await chats().getChat({ id: 's1' });
        expect(sandbox?.runLocation).toMatchObject({ kind: RunLocationKind.SERVER_SANDBOX, machine: 'test-box', sandboxId: 'abc', sandboxState: SandboxState.REMOVED });
        expect((await chats().getChat({ id: 'g1' })).chat?.compaction).toBeUndefined();
    });

    it('shows /compact results in the transcript but no other display-only turn', async () => {
        addProcess({ id: 'c1', workspaceId: GLOBAL, title: 'Compacted' }, {}, [
            turn(0, 'user', 'Hi'),
            turn(1, 'assistant', 'Hello'),
            turn(2, 'assistant', 'Context compacted — removed 2 messages, freed ~50 tokens', { displayOnly: true }),
            turn(3, 'assistant', 'A display-only note', { displayOnly: true }),
        ]);
        const { messages } = await chats().listMessages({ chatId: 'c1' });
        expect(messages.map(m => [m.id, m.parts[0]?.kind.case])).toEqual([['t0', 'text'], ['t1', 'text'], ['t2', 'compaction']]);
    });

    it('gets a chat with its model and pending question, and pages messages newest first', async () => {
        summaryScopes.length = 0;
        const { chat } = await chats().getChat({ id: 't1' });
        expect(chat).toMatchObject({ kind: ChatKind.THREAD, state: ChatState.NEEDS_YOU, projectId: PROJECT, parentChatId: 'orch', title: 'Ask me' });
        expect(chat?.pendingQuestion).toMatchObject({ id: 'q1', text: 'Which?', options: ['Option A', 'Option B'] });
        expect((await chats().getChat({ id: 'g1' })).chat?.model).toMatchObject({ provider: 'claude', model: 'opus' });
        const page = await chats().listMessages({ chatId: 'g1', pageSize: 1 });
        expect(page.messages.map(m => m.id)).toEqual(['t1']);
        const older = await chats().listMessages({ chatId: 'g1', pageSize: 1, pageToken: page.nextPageToken });
        expect(older.messages.map(m => m.id)).toEqual(['t0']);
        expect(older.nextPageToken).toBe('');
        await expect(chats().getChat({ id: 'nope' })).rejects.toMatchObject({ code: Code.NotFound });
        // Opening a chat reads only that chat, never the summaries index (a full read took ~35 s on a big server).
        expect(summaryScopes).toEqual([]);
    });

    it('reads a page back to the reply its steered messages went into, so pages never split them', async () => {
        const at = (m: number) => new Date(Date.UTC(2026, 11, 19, 16, m));
        const steer = (turnIndex: number, id: string, minute: number) => turn(turnIndex, 'user', id, {
            timestamp: at(minute), optimisticId: id, steered: true, timeline: [{ type: 'steering', steeringId: id, timestamp: at(minute) }],
        });
        // Twelve earlier turns, so the widened read stops short of the start.
        const earlier = Array.from({ length: 12 }, (_, i) => turn(i, i % 2 ? 'assistant' : 'user', `m${i}`, { timestamp: at(0) }));
        addProcess({ id: 'steered', workspaceId: GLOBAL }, {}, [
            ...earlier,
            turn(12, 'assistant', 'a\n\nb\n\nc', { timeline: [
                { type: 'content', timestamp: at(1), content: 'a\n\n' },
                { type: 'steering', steeringId: 's1', timestamp: at(2) },
                { type: 'content', timestamp: at(3), content: 'b\n\n' },
                { type: 'steering', steeringId: 's2', timestamp: at(4) },
                { type: 'content', timestamp: at(5), content: 'c' },
            ] }),
            steer(13, 's1', 2),
            steer(14, 's2', 4),
        ]);
        const page = await chats().listMessages({ chatId: 'steered', pageSize: 2 });
        expect(page.messages.map(m => m.id)).toEqual(['t5', 't6', 't7', 't8', 't9', 't10', 't11', 't12', 't13', 't12.1', 't14', 't12.2']);
        const older = await chats().listMessages({ chatId: 'steered', pageSize: 2, pageToken: page.nextPageToken });
        expect(older.messages.map(m => m.id)).toEqual(['t3', 't4']);
    });

    it('lists messages from one history page only, clamping big page sizes', async () => {
        const real = { getProcess: store.getProcess, getProcessHistory: store.getProcessHistory };
        const limits: Array<number | undefined> = [];
        const heavy: string[] = [];
        let fullReads = 0;
        Object.assign(store, {
            getProcess: async (id: string) => { fullReads++; return real.getProcess.call(store, id); },
            getProcessHistory: async (id: string, ws: string | undefined, options: { limit?: number; beforeTurnIndex?: number; light?: boolean } = {}) => {
                limits.push(options.limit);
                // Chat views never read the stored result or full prompt.
                if (!options.light) {heavy.push(id);}
                return real.getProcessHistory.call(store, id, ws, options);
            },
        });
        try {
            // A long chat's first page must not read every turn (it cost ~0.5 s on a 3,111-message chat).
            expect((await chats().listMessages({ chatId: 'g1', pageSize: 1 })).messages.map(m => m.id)).toEqual(['t1']);
            // Opening the chat reads one page too.
            expect((await chats().getChat({ id: 'g1' })).chat?.id).toBe('g1');
            limits.pop();
            // The store pages at most 200 turns; 1000 used to fail with an internal error.
            expect((await chats().listMessages({ chatId: 'g1', pageSize: 1000 })).messages.map(m => m.id)).toEqual(['t0', 't1']);
            // A bad token is refused (the proved page-token rule), never read as the first page.
            for (const pageToken of ['junk', '-1', '1x']) {
                await expect(chats().listMessages({ chatId: 'g1', pageToken })).rejects.toMatchObject({ code: Code.InvalidArgument });
            }
            expect((await chats().listMessages({ chatId: 'g1', pageToken: '2' })).messages.length).toBe(2);
            await expect(chats().listMessages({ chatId: 'nope' })).rejects.toMatchObject({ code: Code.NotFound });
            expect(limits).toEqual([1, 200, 20, 20]);
            expect(fullReads).toBe(0);
            expect(heavy).toEqual([]);
        } finally {
            Object.assign(store, real);
        }
    });

    it('creates a thread in a project that has a project chat, through the queue', async () => {
        const { chat, message } = await chats().createChat({ projectId: PROJECT, text: 'Add tests', model: { provider: 'copilot', model: 'gpt-5', effort: 'high' } });
        expect(enqueued[0]).toMatchObject({ type: 'chat', payload: { kind: 'chat', prompt: 'Add tests', workspaceId: PROJECT, provider: 'copilot', model: 'gpt-5', reasoningEffort: 'high' } });
        expect((enqueued[0] as { payload: { context?: unknown } }).payload.context).toBeUndefined();
        expect(chat).toMatchObject({ id: 'queue_task-9', kind: ChatKind.THREAD, state: ChatState.WORKING, parentChatId: 'orch' });
        expect(message?.parts[0].kind.value).toBe('Add tests');
    });

    it('makes the first chat of a project without one its project chat', async () => {
        fs.writeFileSync(path.join(tmpDir, 'repos', PROJECT, 'group.json'), JSON.stringify({ name: 'App', members: [] }));
        const { chat } = await chats().createChat({ projectId: PROJECT, text: 'Plan the work' });
        expect((enqueued[0] as { payload: { context?: unknown } }).payload.context).toEqual({ orchestrator: true });
        expect(chat?.kind).toBe(ChatKind.PROJECT_CHAT);
    });

    it('keeps a project chat that is still queued, so the next chat becomes a thread', async () => {
        fs.writeFileSync(path.join(tmpDir, 'repos', PROJECT, 'group.json'), JSON.stringify({ name: 'App', members: [], orchestratorProcessId: 'queue_task-1' }));
        const { chat } = await chats().createChat({ projectId: PROJECT, text: 'Buy seeds' });
        expect(rest).toEqual([]);
        expect(enqueued).toHaveLength(1);
        expect((enqueued[0] as { payload: { context?: unknown } }).payload.context).toBeUndefined();
        expect(chat).toMatchObject({ kind: ChatKind.THREAD, parentChatId: 'queue_task-1' });
    });

    it('stops a queued chat by cancelling its task, and a stopped chat is idle, not done', async () => {
        const { chat } = await chats().stopChat({ id: 'queue_task-5' });
        expect(rest).toEqual([]);
        expect(queueCalls).toEqual([['cancel', 'task-5']]);
        expect(chat).toMatchObject({ id: 'queue_task-5', state: ChatState.IDLE });
        addProcess({ id: 'g3', workspaceId: GLOBAL, status: 'cancelled', activityAt: '2026-12-12T22:00:00Z' });
        expect((await chats().getChat({ id: 'g3' })).chat?.state).toBe(ChatState.IDLE);
    });

    it('reads and changes a queued chat\'s provider', async () => {
        const { chat } = await chats().getChat({ id: 'queue_task-5', includeQueueProviders: true });
        expect(chat?.queue?.providerChoices).toEqual(['auto', 'codex']);
        await chats().updateChat({ chat: { id: 'queue_task-5', queue: { provider: 'codex' } }, updateMask: { paths: ['queue.provider'] } });
        expect(queueCalls).toEqual([['providerChoices', 'task-5'], ['setProvider', 'task-5', 'codex']]);
        await expect(chats().updateChat({ chat: { id: 'queue_task-5', queue: {} }, updateMask: { paths: ['queue.provider'] } }))
            .rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('reports the model a chat last ran on when it was started without one', async () => {
        addProcess({ id: 'g4', workspaceId: GLOBAL }, { metadata: { provider: 'copilot' } as AIProcess['metadata'],
            conversationTurns: [turn(0, 'user', 'Hi'), turn(1, 'assistant', 'Hello', { provider: 'copilot', model: 'gpt-5' })] });
        expect((await chats().getChat({ id: 'g4' })).chat?.model).toMatchObject({ provider: 'copilot', model: 'gpt-5' });
    });

    it('passes composer options through SendMessage and answers delivery only when asked', async () => {
        restReplies['POST /api/processes/g1/message?workspaceId=ws-x'] = () => ({ status: 202, body: { processId: 'g1', turnIndex: 4, delivery: 'steered' } });
        const res = await chats().sendMessage({ chatId: 'g1', text: 'Now', workspaceId: 'ws-x', deliveryOnly: true,
            options: { deliveryMode: 'immediate', chatStyle: 'concise', optimisticId: 'o1' } });
        expect(rest.at(-1)).toMatchObject({ url: '/api/processes/g1/message?workspaceId=ws-x', body: { content: 'Now', deliveryMode: 'immediate', chatStyle: 'concise', optimisticId: 'o1' } });
        expect(res.delivery).toEqual({ processId: 'g1', turnIndex: 4, delivery: 'steered' });
        expect(res.message).toBeUndefined();
    });

    it('answers a steered send whose result holds dates and undefined fields', async () => {
        restReplies['POST /api/processes/g1/message'] = () => ({ status: 202, body: {
            processId: 'g1', turnIndex: 4, delivery: 'steered',
            userTurn: { role: 'user', content: 'Now', timestamp: new Date('2026-12-15T18:00:00Z'), turnIndex: 4, timeline: [], images: undefined },
            boundary: { at: new Date('2026-12-15T18:00:01Z'), note: undefined },
        } });
        const res = await chats().sendMessage({ chatId: 'g1', text: 'Now', deliveryOnly: true, options: { deliveryMode: 'immediate' } });
        expect(res.delivery).toEqual({
            processId: 'g1', turnIndex: 4, delivery: 'steered',
            userTurn: { role: 'user', content: 'Now', timestamp: '2026-12-15T18:00:00.000Z', turnIndex: 4, timeline: [] },
            boundary: { at: '2026-12-15T18:00:01.000Z' },
        });
    });

    it('does not send twice when a retry with the same key follows an answer that could not be built', async () => {
        addProcess({ id: 'g7', workspaceId: GLOBAL }, {}, [turn(0, 'user', 'Hi'), turn(1, 'assistant', 'Hello')]);
        const realGetHistory = store.getProcessHistory;
        let failReads = false;
        // The message is accepted, then the store fails while the answer is built.
        restReplies['POST /api/processes/g7/message'] = () => { failReads = true; return { status: 202, body: { processId: 'g7', turnIndex: 2, delivery: 'steered' } }; };
        (store as { getProcessHistory: unknown }).getProcessHistory = async (...args: Parameters<typeof realGetHistory>) => {
            if (failReads) {throw new Error('store is busy');}
            return realGetHistory.apply(store, args);
        };
        try {
            await expect(chats().sendMessage({ chatId: 'g7', text: 'Next', idempotencyKey: 'k1', options: { deliveryMode: 'immediate' } })).rejects.toBeInstanceOf(ConnectError);
            failReads = false;
            turns.get('g7')!.push(turn(2, 'user', 'Next'));
            const retry = await chats().sendMessage({ chatId: 'g7', text: 'Next', idempotencyKey: 'k1', options: { deliveryMode: 'immediate' } });
            expect(retry.delivery).toMatchObject({ turnIndex: 2, delivery: 'steered' });
            expect(retry.message?.id).toBe('t2');
            expect(rest.filter(r => r.url === '/api/processes/g7/message')).toHaveLength(1);
        } finally {
            (store as { getProcessHistory: unknown }).getProcessHistory = realGetHistory;
        }
    });

    it('delivers once when two requests with one key overlap', async () => {
        addProcess({ id: 'g8', workspaceId: GLOBAL }, {}, [turn(0, 'user', 'Hi'), turn(1, 'assistant', 'Hello')]);
        const realGetProcess = store.getProcess;
        (store as { getProcess: unknown }).getProcess = async (...args: Parameters<typeof realGetProcess>) => {
            await new Promise(resolve => setTimeout(resolve, 60));
            return realGetProcess.apply(store, args);
        };
        try {
            const request = { chatId: 'g8', text: 'Next', idempotencyKey: 'k-overlap', deliveryOnly: true, options: {} };
            const [first, second] = await Promise.all([chats().sendMessage(request), chats().sendMessage(request)]);
            expect(second.delivery).toEqual(first.delivery);
            expect(rest.filter(r => r.url === '/api/processes/g8/message')).toHaveLength(1);
        } finally {
            (store as { getProcess: unknown }).getProcess = realGetProcess;
        }
    });

    it('sends again on a retry after a delivery that failed', async () => {
        addProcess({ id: 'g9b', workspaceId: GLOBAL }, {}, [turn(0, 'user', 'Hi'), turn(1, 'assistant', 'Hello')]);
        let calls = 0;
        restReplies['POST /api/processes/g9b/message'] = () => (++calls === 1
            ? { status: 500, body: { error: 'could not enqueue' } }
            : { status: 202, body: { processId: 'g9b', turnIndex: 2, delivery: 'queued' } });
        const request = { chatId: 'g9b', text: 'Next', idempotencyKey: 'k-fail', deliveryOnly: true, options: {} };
        await expect(chats().sendMessage(request)).rejects.toBeInstanceOf(ConnectError);
        const retry = await chats().sendMessage(request);
        expect(retry.delivery).toMatchObject({ turnIndex: 2 });
        expect(rest.filter(r => r.url === '/api/processes/g9b/message')).toHaveLength(2);
    });

    it('keeps the route\'s HTTP status and error code on a failed send', async () => {
        restReplies['POST /api/processes/g1/message'] = () => ({ status: 410, body: { error: 'The AI session has ended.', code: 'SESSION_EXPIRED' } });
        const error = await chats().sendMessage({ chatId: 'g1', text: 'Hi' }).catch(e => e as ConnectError);
        expect(error).toMatchObject({ code: Code.FailedPrecondition, rawMessage: 'The AI session has ended.' });
        expect((error as ConnectError).metadata.get('coc-http-status')).toBe('410');
        expect((error as ConnectError).metadata.get('coc-error-code')).toBe('SESSION_EXPIRED');
    });

    it('retargets a Notes chat with UpdateChat mask note', async () => {
        await chats().updateChat({ chat: { id: 'g1', note: { path: 'plans/next.md', title: 'Next' } }, updateMask: { paths: ['note'] } });
        expect(rest.at(-1)).toMatchObject({ url: '/api/processes/g1/note', body: { notePath: 'plans/next.md', noteTitle: 'Next' } });
        await expect(chats().updateChat({ chat: { id: 'g1', note: {} }, updateMask: { paths: ['note'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('sends follow-ups once per idempotency key and maps updates to the REST routes', async () => {
        await chats().sendMessage({ chatId: 'g1', text: 'More', idempotencyKey: 'k' });
        await chats().sendMessage({ chatId: 'g1', text: 'More', idempotencyKey: 'k' });
        expect(rest.filter(r => r.url === '/api/processes/g1/message')).toHaveLength(1);
        expect(rest[0].body).toEqual({ content: 'More', deliveryMode: 'enqueue' });

        rest.length = 0;
        await chats().updateChat({ chat: { id: 't1', title: 'Renamed', pinned: true, state: ChatState.DONE }, updateMask: { paths: ['title', 'pinned', 'state'] } });
        expect(rest).toEqual([]);
        expect(settingsCalls).toEqual([['patch', 't1', { customTitle: 'Renamed' }]]);
        expect(updates).toEqual([['pinned', 't1', true], ['resolved', 't1', true]]);
        await expect(chats().updateChat({ chat: { id: 't1' }, updateMask: { paths: ['kind'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('answers a question with the option value, and stops only a working chat', async () => {
        await chats().answerQuestion({ chatId: 't1', questionId: 'q1', answer: 'Option B' });
        expect(turnCalls).toEqual([['answer', 't1', 'b1', [{ questionId: 'q1', answer: 'b' }]]]);
        await expect(chats().answerQuestion({ chatId: 't1', questionId: 'zzz', answer: 'x' })).rejects.toMatchObject({ code: Code.FailedPrecondition });

        rest.length = 0;
        await chats().stopChat({ id: 'g1' });
        expect(rest).toEqual([]);
        const stopped = await chats().stopChat({ id: 't1' });
        expect(rest).toEqual([]);
        expect(settingsCalls).toEqual([['cancel', 't1']]);
        // Queued text Stop dropped comes back for the composer.
        expect(stopped.restoredMessages).toEqual(['queued while waiting']);
    });

    it.each(['g1', 'queue_task-5', 'thread-completed'])('StopChat ends a completed chat detached command (%s)', async id => {
        if (id !== 'g1') addProcess({ id, workspaceId: PROJECT, parentProcessId: 'orch' });
        cancelChat = createChatSettingsOps({ store }).cancel;
        const command = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'ignore' });
        const exited = once(command, 'exit');
        try {
            await once(command, 'spawn');
            backgroundCommandsTracker.set(id, [{ id: 'shell-1', pid: command.pid!, description: 'detached command' }]);
            expect((await chats().getChat({ id })).chat?.backgroundCommands).toHaveLength(1);
            const { chat } = await chats().stopChat({ id });
            await exited;
            expect(chat?.backgroundCommands).toEqual([]);
            expect(backgroundCommandsTracker.get(id)).toEqual([]);
            expect(processes.get(id)?.status).toBe('completed');
            expect(settingsCalls).toEqual([['cancel', id]]);
            expect(queueCalls).toEqual([]);
            await chats().stopChat({ id });
            expect(settingsCalls).toHaveLength(1);
        } finally {
            if (command.exitCode === null && command.signalCode === null) command.kill('SIGKILL');
            await exited;
        }
    });

    it('StopChat returns a tracker failure without clearing the completed chat commands', async () => {
        cancelChat = createChatSettingsOps({ store }).cancel;
        backgroundCommandsTracker.set('g1', [{ id: 'shell-1', pid: process.pid }]);
        const stop = vi.spyOn(backgroundCommandsTracker, 'stop').mockRejectedValue(new Error('The background command is still running after Stop.'));
        await expect(chats().stopChat({ id: 'g1' })).rejects.toMatchObject({
            code: Code.FailedPrecondition, rawMessage: 'The background command is still running after Stop.',
        });
        expect(stop).toHaveBeenCalledWith('g1');
        expect((await chats().getChat({ id: 'g1' })).chat?.backgroundCommands).toHaveLength(1);
    });

    it.each(['stopped', 'error', 'survives', 'lost-reply', 'lost-stopped-reply'])('remote project Stop reaches a completed chat with commands (%s)', async outcome => {
        // Only ID syntax lives in native code; exercise the real HTTP Stop path here.
        vi.spyOn(native, 'runRemoteServerOp').mockReturnValue(true);
        cancelChat = createChatSettingsOps({ store }).cancel;
        addProcess({ id: 'remote-thread', workspaceId: PROJECT, parentProcessId: 'orch' });
        backgroundCommandsTracker.set('remote-thread', [{ id: 'shell-1', pid: process.pid }]);
        vi.spyOn(backgroundCommandsTracker, 'stop').mockImplementation(async id => {
            if (outcome === 'error') throw new Error('The background command is still running after Stop.');
            if (outcome === 'stopped' || outcome === 'lost-stopped-reply') backgroundCommandsTracker.set(id, []);
            return true;
        });
        const directory = createWorkspaceDirectory({
            store,
            remoteServers: { list: () => [{ id: 'owner', kind: 'url', effectiveUrl: baseUrl, serverIdentity: 'test-owner' }] },
            fetchImpl: async (input, init) => {
                if (String(input).endsWith('/api/health')) return Response.json({ serverIdentity: 'test-owner' });
                const response = await fetch(input, init);
                if (String(input).endsWith('/StopChat') && outcome.startsWith('lost-')) throw new Error('Reply lost');
                return response;
            },
        });
        const stopped = directory.cancelRemoteChat!({ serverId: 'owner', workspaceId: PROJECT, processId: 'remote-thread' });
        const succeeded = outcome === 'stopped' || outcome === 'lost-stopped-reply';
        if (succeeded) expect(await stopped).toMatchObject({ outcome: 'stopped', status: 'completed' });
        else await expect(stopped).rejects.toThrow(outcome === 'error' ? 'rejected the stop' : 'background commands are still running');
        expect(settingsCalls).toEqual([['cancel', 'remote-thread']]);
        expect(backgroundCommandsTracker.get('remote-thread')).toHaveLength(succeeded ? 0 : 1);
    });

    describe('chat parity features', () => {
        const png = new Uint8Array([137, 80, 78, 71]);

        it('reports mode, queued messages, usage limit and context use on a chat', async () => {
            addProcess({ id: 'g5', workspaceId: GLOBAL, status: 'running' }, {
                status: 'running',
                metadata: { mode: 'ask', usageLimitRetry: { provider: 'claude', failedAt: '2026-12-12T20:00:00Z', firesAt: '2026-12-12T23:00:00Z', resetsAt: '2026-12-12T22:59:00Z', resetSource: 'error', attempt: 2, wakeupId: 'w1' } } as unknown as AIProcess['metadata'],
                error: 'Limit hit',
                pendingMessages: [{
                    id: 'pm-1', content: 'Then this', createdAt: '2026-12-12T21:00:00Z', mode: 'autopilot',
                    images: [`data:image/png;base64,${Buffer.from([1, 2, 3]).toString('base64')}`],
                    fileAttachmentMeta: [{ name: 'shot.png', mimeType: 'image/png', size: 3, category: 'image' }, { name: 'notes.txt', mimeType: 'text/plain', size: 12, category: 'text' }],
                }] as AIProcess['pendingMessages'],
                cumulativeTokenUsage: { currentTokens: 50_000, tokenLimit: 200_000 } as AIProcess['cumulativeTokenUsage'],
            });
            const { chat } = await chats().getChat({ id: 'g5' });
            expect(chat?.mode).toBe(ChatMode.ASK);
            expect(chat?.queued.map(q => [q.id, q.text, q.mode])).toEqual([['pm-1', 'Then this', ChatMode.AUTOPILOT]]);
            // Queued attachments show without bytes; images are not listed twice.
            expect(chat?.queued[0].attachments.map(a => [a.name, a.mimeType, Number(a.sizeBytes), a.data.length])).toEqual([
                ['image-1.png', 'image/png', 3, 0], ['notes.txt', 'text/plain', 12, 0],
            ]);
            expect(chat?.usageLimit).toMatchObject({ attempt: 2, message: 'Limit hit' });
            expect(chat?.usageLimit?.retryAt?.seconds).toBe(BigInt(Date.parse('2026-12-12T23:00:00Z') / 1000));
            expect(chat?.contextPercent).toBe(25);
            expect((await chats().getChat({ id: 'g1' })).chat?.usageLimit).toBeUndefined();
        });

        it('sends attachments, mode and steering in the REST body, and returns a queued message while busy', async () => {
            restReplies['POST /api/processes/t1/message'] = () => {
                processes.get('t1')!.pendingMessages = [{ id: 'pm-9', content: 'Look', createdAt: '2026-12-12T22:31:00Z' }] as AIProcess['pendingMessages'];
                return { body: { queued: true } };
            };
            const { message, chat } = await chats().sendMessage({
                chatId: 't1', text: 'Look', mode: ChatMode.RALPH, delivery: DeliveryMode.STEER,
                attachments: [{ name: 'shot.png', mimeType: 'image/png', data: png }],
            });
            expect(rest.find(r => r.url === '/api/processes/t1/message')?.body).toEqual({
                content: 'Look', mode: 'ralph', deliveryMode: 'immediate',
                attachments: [{ name: 'shot.png', mimeType: 'image/png', size: 4, dataUrl: `data:image/png;base64,${Buffer.from(png).toString('base64')}` }],
            });
            expect(message?.id).toBe('pm-9');
            expect(chat?.queued.map(q => q.id)).toEqual(['pm-9']);
            const tooMany = Array.from({ length: 11 }, (_, i) => ({ name: `f${i}.txt`, data: new Uint8Array(1) }));
            await expect(chats().sendMessage({ chatId: 't1', text: 'x', attachments: tooMany })).rejects.toMatchObject({ code: Code.InvalidArgument });
        });

        it('accepts a message that is only attachments, but not an empty one', async () => {
            const made = await chats().createChat({ text: '', attachments: [{ name: 'shot.png', mimeType: 'image/png', data: png }] });
            expect(made.message?.parts).toEqual([]);
            expect(made.chat?.title).toBe('shot.png');
            await chats().sendMessage({ chatId: 'g1', text: '', attachments: [{ name: 'shot.png', mimeType: 'image/png', data: png }] });
            expect(rest.find(r => r.url === '/api/processes/g1/message')?.body).toMatchObject({ content: '', attachments: [{ name: 'shot.png' }] });
            await expect(chats().sendMessage({ chatId: 'g1', text: ' ' })).rejects.toMatchObject({ code: Code.InvalidArgument });
            await expect(chats().createChat({ text: '' })).rejects.toMatchObject({ code: Code.InvalidArgument });
        });

        it('creates a chat with a mode and attachments in the queue payload', async () => {
            await chats().createChat({ text: 'Hi', mode: ChatMode.ASK, attachments: [{ name: 'a.txt', mimeType: 'text/plain', data: new Uint8Array([104, 105]) }] });
            expect(enqueued[0]).toMatchObject({ payload: { mode: 'ask', attachments: [{ name: 'a.txt', mimeType: 'text/plain', size: 2, dataUrl: 'data:text/plain;base64,aGk=' }] } });
        });

        it('shows a user turn\'s images as attachments', async () => {
            addProcess({ id: 'g6', workspaceId: GLOBAL }, {}, [turn(0, 'user', 'See', { images: [`data:image/png;base64,${Buffer.from(png).toString('base64')}`] })]);
            const { messages } = await chats().listMessages({ chatId: 'g6' });
            expect(messages[0].attachments.map(a => [a.id, a.name, a.mimeType, Number(a.sizeBytes), a.data.length])).toEqual([['a1', 'image-1.png', 'image/png', 4, 4]]);
        });

        it('lists every file a user message carried, without the file markup in its text', async () => {
            const image = `data:image/png;base64,${Buffer.from(png).toString('base64')}`;
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-rpc-files-'));
            const pdf = path.join(dir, 'spec.pdf');
            fs.writeFileSync(pdf, Buffer.from('%PDF-1.4 x'));
            const content = 'Look at these\n\n<attached_file name="notes.txt" type="text/plain" size="5">\nhello\n</attached_file>'
                + `\n\n<attached_file name="spec.pdf" path="${pdf}" type="application/pdf" size="10">\nA application/pdf file of 10 bytes. Read it at the path above if you need its contents.\n</attached_file>`
                + '\n\n<attached_file name="old.md">\n# legacy\n</attached_file>';
            addProcess({ id: 'g9', workspaceId: GLOBAL }, {}, [turn(0, 'user', content, { images: Array.from({ length: 7 }, () => image) }), turn(1, 'assistant', 'Ok')]);
            const { messages } = await chats().listMessages({ chatId: 'g9', omitAttachmentData: true });
            expect(messages[0].parts.map(p => p.kind.case === 'text' ? p.kind.value : '')).toEqual(['Look at these']);
            expect(messages[0].attachments.slice(7).map(a => [a.id, a.name, a.mimeType, Number(a.sizeBytes)])).toEqual([
                ['a8', 'notes.txt', 'text/plain', 5], ['a9', 'spec.pdf', 'application/pdf', 10], ['a10', 'old.md', 'text/plain', 8],
            ]);
            expect(messages[0].attachments).toHaveLength(10);
            const text = await chats().getAttachment({ chatId: 'g9', messageId: 't0', attachmentId: 'a8' });
            expect(Buffer.from(text.attachment!.data).toString()).toBe('hello');
            const file = await chats().getAttachment({ chatId: 'g9', messageId: 't0', attachmentId: 'a9' });
            expect(Buffer.from(file.attachment!.data).toString()).toBe('%PDF-1.4 x');
            const image7 = await chats().getAttachment({ chatId: 'g9', messageId: 't0', attachmentId: 'a7' });
            expect([...image7.attachment!.data]).toEqual([...png]);
            fs.rmSync(dir, { recursive: true, force: true });
        });

        it('sends what a file edit changed with the tool details, but not without them', async () => {
            const args = { file_path: '/r/a.ts', old_string: 'a', new_string: 'b' };
            const edit = { type: 'tool-complete' as const, timestamp: new Date(), toolCall: { id: 'c1', name: 'Edit', status: 'completed' as const, startTime: new Date(), args, result: 'ok' } };
            addProcess({ id: 'g10', workspaceId: GLOBAL }, {}, [turn(0, 'user', 'Go'), turn(1, 'assistant', '', { timeline: [edit] as ConversationTurn['timeline'] })]);
            const edits = async (toolOutputMaxBytes: number) => {
                const { messages } = await chats().listMessages({ chatId: 'g10', toolOutputMaxBytes });
                return messages[1].parts.flatMap(p => p.kind.case === 'toolCall' ? p.kind.value.fileEdits.map(e => [e.path, e.diff]) : []);
            };
            expect(await edits(1000)).toEqual([['/r/a.ts', '@@ -1,1 +1,1 @@\n-a\n+b\n']]);
            expect(await edits(0)).toEqual([]);
        });

        it('caps tool calls except the kept tools', async () => {
            const tool = (id: string, name: string) => ({ type: 'tool-complete' as const, timestamp: new Date(), toolCall: { id, name, status: 'completed' as const, startTime: new Date(), args: { thread: 'th-1' }, result: 'Task #3 created' } });
            addProcess({ id: 'g8', workspaceId: GLOBAL }, {}, [turn(0, 'user', 'Go'), turn(1, 'assistant', '', { timeline: [tool('c1', 'mcp__coc_llm_tools__start_thread'), tool('c2', 'grep')] as ConversationTurn['timeline'] })]);
            const { messages } = await chats().listMessages({ chatId: 'g8', toolOutputMaxBytes: 0, keepToolNames: ['start_thread'] });
            expect(messages[1].parts.map(p => p.kind.case === 'toolCall' ? [p.kind.value.name, p.kind.value.inputJson, p.kind.value.output] : [])).toEqual([
                ['mcp__coc_llm_tools__start_thread', '{"thread":"th-1"}', 'Task #3 created'],
                ['grep', '', ''],
            ]);
        });

        it('lists attachments without bytes on request and serves them by id', async () => {
            const image = `data:image/png;base64,${Buffer.from(png).toString('base64')}`;
            addProcess({ id: 'g7', workspaceId: GLOBAL }, {}, [turn(0, 'user', 'See', { images: [image, image] }), turn(1, 'assistant', 'Nice')]);
            const { messages } = await chats().listMessages({ chatId: 'g7', omitAttachmentData: true });
            expect(messages[0].attachments.map(a => [a.id, a.name, Number(a.sizeBytes), a.data.length])).toEqual([['a1', 'image-1.png', 4, 0], ['a2', 'image-2.png', 4, 0]]);
            const { attachment } = await chats().getAttachment({ chatId: 'g7', messageId: messages[0].id, attachmentId: 'a2' });
            expect([attachment?.id, attachment?.name, [...attachment?.data ?? []]]).toEqual(['a2', 'image-2.png', [...png]]);
            await expect(chats().getAttachment({ chatId: 'g7', messageId: 't0', attachmentId: 'a3' })).rejects.toMatchObject({ code: Code.NotFound });
            await expect(chats().getAttachment({ chatId: 'g7', messageId: 't1', attachmentId: 'a1' })).rejects.toMatchObject({ code: Code.NotFound });
            await expect(chats().getAttachment({ chatId: 'g7', messageId: 'bad', attachmentId: 'a1' })).rejects.toMatchObject({ code: Code.NotFound });
            await expect(chats().getAttachment({ chatId: 'nope', messageId: 't0', attachmentId: 'a1' })).rejects.toMatchObject({ code: Code.NotFound });
        });

        it('deletes a queued message, and refuses an unknown one', async () => {
            processes.get('t1')!.pendingMessages = [{ id: 'pm-1', content: 'Later', createdAt: '2026-12-12T22:31:00Z' }] as AIProcess['pendingMessages'];
            const dropped = await chats().deleteMessage({ chatId: 't1', messageId: 'pm-1' });
            expect(dropped).toMatchObject({ text: 'Later', messagesRemoved: 0 });
            expect(updates).toEqual([['deleteQueued', 't1', 'pm-1']]);
            await expect(chats().deleteMessage({ chatId: 't1', messageId: 'pm-2' })).rejects.toMatchObject({ code: Code.NotFound });
        });

        it('edits a message (and retries with the same text) by rewinding, then sending again', async () => {
            const rewindTo = (index: number) => () => {
                turns.set('g1', turns.get('g1')!.filter(t => t.turnIndex < index));
                return { body: { ok: true } };
            };
            const reply = (text: string) => () => {
                const list = turns.get('g1')!;
                list.push(turn(list.length, 'user', text));
                return { body: { turnIndex: list.length - 1 } };
            };
            // Only your own messages can be edited.
            await expect(chats().updateMessage({ message: { id: 't1', chatId: 'g1', parts: [{ kind: { case: 'text', value: 'x' } }] }, updateMask: { paths: ['text'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });
            restReplies['POST /api/processes/g1/message'] = reply('Plan a trip');
            const retried = await chats().updateMessage({ message: { id: 't0', chatId: 'g1', parts: [{ kind: { case: 'text', value: 'Plan a trip' } }] }, updateMask: { paths: ['text'] } });
            expect(turnCalls).toEqual([['rewind', 'g1', 0]]);
            expect(rest.map(r => r.url)).toEqual(['/api/processes/g1/message']);
            expect(retried.message?.id).toBe('t0');
            expect(retried.message?.parts[0].kind.value).toBe('Plan a trip');

            rest.length = 0;
            turnCalls.length = 0;
            restReplies['POST /api/processes/g1/message'] = reply('Plan a beach trip');
            const edited = await chats().updateMessage({ message: { id: 't0', chatId: 'g1', parts: [{ kind: { case: 'text', value: 'Plan a beach trip' } }] }, updateMask: { paths: ['text'] } });
            expect(turnCalls).toEqual([['rewind', 'g1', 0]]);
            expect(rest.map(r => [r.url, (r.body as { content?: string }).content])).toEqual([['/api/processes/g1/message', 'Plan a beach trip']]);
            expect(edited.message?.parts[0].kind.value).toBe('Plan a beach trip');
            await expect(chats().updateMessage({ message: { id: 't9', chatId: 'g1', parts: [{ kind: { case: 'text', value: 'x' } }] }, updateMask: { paths: ['text'] } })).rejects.toMatchObject({ code: Code.NotFound });
            await expect(chats().updateMessage({ message: { id: 't0', chatId: 'g1', pinned: true }, updateMask: { paths: ['text', 'pinned'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        });

        it('retries a photo-only message with empty text, and refuses empty text without images', async () => {
            await expect(chats().updateMessage({ message: { id: 't0', chatId: 'g1' }, updateMask: { paths: ['text'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });
            turns.set('g1', [turn(0, 'user', '', { images: ['data:image/png;base64,AA'] })]);
            restReplies['POST /api/processes/g1/message'] = () => {
                turns.get('g1')!.push(turn(0, 'user', '', { images: ['data:image/png;base64,AA'] }));
                return { body: { turnIndex: 0 } };
            };
            await chats().updateMessage({ message: { id: 't0', chatId: 'g1' }, updateMask: { paths: ['text'] } });
            expect(turnCalls).toEqual([['rewind', 'g1', 0]]);
            expect(rest.map(r => [r.url, (r.body as { content?: string; images?: string[] }).images])).toEqual([['/api/processes/g1/message', ['data:image/png;base64,AA']]]);
        });

        it('keeps attached files when a message is edited or retried', async () => {
            const files = '\n\n<attached_file name="notes.txt" path="/tmp/notes.txt" type="text/plain" size="5">\nhello\n</attached_file>';
            const sent = () => rest.filter(r => r.url === '/api/processes/g1/message').map(r => (r.body as { content?: string }).content);
            const reset = (content: string) => {
                turns.set('g1', [turn(0, 'user', content)]);
                rest.length = 0;
                turnCalls.length = 0;
            };
            restReplies['POST /api/processes/g1/message'] = () => {
                turns.get('g1')!.push(turn(0, 'user', 'x'));
                return { body: { turnIndex: 0 } };
            };
            const update = (value?: string) => chats().updateMessage({ message: { id: 't0', chatId: 'g1', parts: value === undefined ? [] : [{ kind: { case: 'text', value } }] }, updateMask: { paths: ['text'] } });

            // An edit sends the new text with the original files.
            reset('Summarize this' + files);
            await update('Summarize this briefly');
            expect(sent()).toEqual(['Summarize this briefly' + files]);

            // A files-only message retried with empty text sends its files.
            reset(files.trimStart());
            await update();
            expect(turnCalls).toEqual([['rewind', 'g1', 0]]);
            expect(sent()).toEqual([files.trimStart()]);

            // Text that already carries the blocks is sent as is, not doubled.
            reset('Summarize this' + files);
            await update('Summarize this' + files);
            expect(sent()).toEqual(['Summarize this' + files]);
        });

        it('turns a refused rewind into FailedPrecondition', async () => {
            rewindFailure = new APIError(409, 'Conversation must be idle', 'CONVERSATION_NOT_IDLE');
            const error = await chats().updateMessage({ message: { id: 't0', chatId: 'g1', parts: [{ kind: { case: 'text', value: 'Plan a trip' } }] }, updateMask: { paths: ['text'] } }).catch(e => e as ConnectError);
            expect(error).toMatchObject({ code: Code.FailedPrecondition });
            expect(error.metadata.get('coc-error-code')).toBe('CONVERSATION_NOT_IDLE');
            expect(rest.some(r => r.url === '/api/processes/g1/message')).toBe(false);
        });

        it('pins and archives a message, and rewinds with DeleteMessage', async () => {
            const pinned = await chats().updateMessage({ message: { id: 't0', chatId: 'g1', pinned: true }, updateMask: { paths: ['pinned'] } });
            expect(pinned.message).toMatchObject({ id: 't0', pinned: true });
            expect(pinned.message?.pinnedAt).toBeDefined();
            const archived = await chats().updateMessage({ message: { id: 't1', chatId: 'g1', archived: true }, updateMask: { paths: ['archived'] } });
            expect(archived.message).toMatchObject({ id: 't1', archived: true });
            expect(turnCalls).toEqual([['pin', 'g1', 0, true], ['archive', 'g1', 1, true]]);
            await expect(chats().updateMessage({ message: { id: 't9', chatId: 'g1', pinned: true }, updateMask: { paths: ['pinned'] } })).rejects.toMatchObject({ code: Code.NotFound });
            await expect(chats().updateMessage({ message: { id: 't0', chatId: 'g1' }, updateMask: { paths: ['parts'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });

            const deleted = await chats().deleteMessage({ chatId: 'g1', messageId: 't0' });
            expect(deleted).toMatchObject({ text: 'Plan a trip', messagesRemoved: 2 });
            expect(turns.get('g1')).toEqual([]);
        });

        it('pins, archives and edits a message older than the latest history page', async () => {
            turns.set('g1', Array.from({ length: 100 }, (_, index) =>
                turn(index * 2, index % 2 ? 'assistant' : 'user', `Message ${index}`)));
            turns.get('g1')![0].images = ['data:image/png;base64,AA'];

            const pinned = await chats().updateMessage({ message: { id: 't0', chatId: 'g1', pinned: true }, updateMask: { paths: ['pinned'] } });
            expect(pinned.message).toMatchObject({ id: 't0', pinned: true });
            const archived = await chats().updateMessage({ message: { id: 't0', chatId: 'g1', archived: true }, updateMask: { paths: ['archived'] } });
            expect(archived.message).toMatchObject({ id: 't0', archived: true });
            await expect(chats().updateMessage({ message: { id: 't1', chatId: 'g1', pinned: true }, updateMask: { paths: ['pinned'] } }))
                .rejects.toMatchObject({ code: Code.NotFound });

            restReplies['POST /api/processes/g1/message'] = () => {
                turns.get('g1')!.push(turn(0, 'user', 'Edited'));
                return { body: { turnIndex: 0 } };
            };
            await chats().updateMessage({ message: { id: 't0', chatId: 'g1', parts: [{ kind: { case: 'text', value: 'Edited' } }] }, updateMask: { paths: ['text'] } });
            expect(turnCalls).toEqual([['pin', 'g1', 0, true], ['archive', 'g1', 0, true], ['rewind', 'g1', 0]]);
            expect(rest.at(-1)?.body).toMatchObject({ content: 'Edited', images: ['data:image/png;base64,AA'] });
        });

        it('passes a batch_id answer set through as given', async () => {
            await chats().answerQuestion({ chatId: 't1', batchId: 'b1', answers: [
                { questionId: 'q1', skipped: true, reason: 'unavailable' },
                { questionId: 'q2', deferred: true, reason: 'needs-context', note: 'which repo?' },
                { questionId: 'q3', yes: false },
                { questionId: 'q4', receipt: { ok: true, count: 2 } },
            ] });
            expect(turnCalls[0]).toEqual(['answer', 't1', 'b1', [
                { questionId: 'q1', skipped: true, reason: 'unavailable' },
                { questionId: 'q2', deferred: true, reason: 'needs-context', note: 'which repo?' },
                { questionId: 'q3', answer: false },
                { questionId: 'q4', receipt: { ok: true, count: 2 } },
            ]]);
        });

        it('forks a whole chat or at its last message, but not at an earlier one', async () => {
            expect((await chats().forkChat({ chatId: 'g1' })).chat?.id).toBe('g1-fork');
            expect((await chats().forkChat({ chatId: 'g1', messageId: 't1' })).chat?.id).toBe('g1-fork');
            await expect(chats().forkChat({ chatId: 'g1', messageId: 't0' })).rejects.toMatchObject({ code: Code.Unimplemented });
        });

        it('finds the last visible fork point before multiple pages of display-only turns', async () => {
            turns.set('g1', [
                turn(0, 'user', 'Question'), turn(1, 'assistant', 'Answer'),
                ...Array.from({ length: 70 }, (_, index) => turn(index + 2, 'assistant', 'Display only', { displayOnly: true })),
            ]);
            const read = vi.spyOn(store, 'getProcessHistory');
            try {
                expect((await chats().forkChat({ chatId: 'g1', messageId: 't1' })).chat?.id).toBe('g1-fork');
                const sourceReads = read.mock.calls.filter(([id]) => id === 'g1');
                expect(sourceReads.map(([, , options]) => options?.beforeTurnIndex)).toEqual([undefined, undefined, 52, 32, 12]);
                expect(sourceReads.every(([, , options]) => options?.limit === 20 && options.light === true)).toBe(true);
                await expect(chats().forkChat({ chatId: 'g1', messageId: 't0' })).rejects.toMatchObject({ code: Code.Unimplemented });
                expect(updates).toEqual([['fork', 'g1']]);
            } finally {
                read.mockRestore();
            }
        });

        it.each(['t0', 'invalid'])('does not fork at %s when no visible message exists', async messageId => {
            turns.set('g1', Array.from({ length: 45 }, (_, index) =>
                turn(index * 2, 'assistant', 'Display only', { displayOnly: true })));
            await expect(chats().forkChat({ chatId: 'g1', messageId })).rejects.toMatchObject({ code: Code.Unimplemented });
            expect(updates).toEqual([]);
        });

        it('retries a usage limit now, and says when nothing is waiting', async () => {
            await chats().retryNow({ chatId: 'g1' });
            expect(updates).toEqual([['retryNow', 'g1']]);
            await expect(chats().retryNow({ chatId: 'g2' })).rejects.toMatchObject({ code: Code.FailedPrecondition });
        });

        it('archives a chat and moves one to a project, following its new id', async () => {
            await chats().updateChat({ chat: { id: 'g1', archived: true }, updateMask: { paths: ['archived'] } });
            expect(updates).toEqual([['archived', 'g1', true]]);
            expect(rest).toEqual([]);

            updates.length = 0;
            const { chat } = await chats().updateChat({ chat: { id: 'g2', projectId: PROJECT, pinned: true }, updateMask: { paths: ['project_id', 'pinned'] } });
            // The other fields apply to the copy.
            expect(updates).toEqual([['move', 'g2', PROJECT], ['pinned', 'g2-moved', true]]);
            expect(chat).toMatchObject({ id: 'g2-moved', projectId: PROJECT });
            await expect(chats().updateChat({ chat: { id: 'g1', projectId: 'group-nope' }, updateMask: { paths: ['project_id'] } })).rejects.toMatchObject({ code: Code.NotFound });
            await expect(chats().updateChat({ chat: { id: 'g1', projectId: PROJECT }, updateMask: { paths: ['project_id'] } })).rejects.toMatchObject({ code: Code.FailedPrecondition });

            updates.length = 0;
            const inRepo = (await chats().updateChat({ chat: { id: 't-old', repoId: 'ws-repo' }, updateMask: { paths: ['repo_id'] } })).chat;
            expect(updates).toEqual([['move', 't-old', 'ws-repo']]);
            expect(inRepo?.id).toBe('t-old-moved');
            await expect(chats().updateChat({ chat: { id: 'g1' }, updateMask: { paths: ['project_id', 'repo_id'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        });

        it('files a chat into a folder, unfiles it, resolves a plain chat, and reports its folder', async () => {
            expect((await chats().getChat({ id: 'g1' })).chat?.folderId).toBe('folder-1');
            expect((await chats().getChat({ id: 'g2' })).chat?.folderId).toBe('');
            await chats().updateChat({ chat: { id: 'g2', folderId: 'folder-2' }, updateMask: { paths: ['folder_id'] } });
            await chats().updateChat({ chat: { id: 'g2', folderId: '' }, updateMask: { paths: ['folder_id'] } });
            await chats().updateChat({ chat: { id: 'g2', state: ChatState.DONE }, updateMask: { paths: ['state'] } });
            expect(updates).toEqual([['folder', 'g2', 'folder-2'], ['folder', 'g2', null], ['resolved', 'g2', true]]);
            await expect(chats().updateChat({ chat: { id: 'g2', folderId: 'folder-elsewhere' }, updateMask: { paths: ['folder_id'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });
            await expect(chats().updateChat({ chat: { id: 'g2', state: ChatState.WORKING }, updateMask: { paths: ['state'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        });

        it('marks a chat unread and read', async () => {
            await chats().updateChat({ chat: { id: 'g1', unread: true }, updateMask: { paths: ['unread'] } });
            await chats().updateChat({ chat: { id: 'g1', unread: false }, updateMask: { paths: ['unread'] } });
            expect(updates).toEqual([['unread', 'g1', true], ['unread', 'g1', false]]);
        });

        it('lists archived chats only when asked', async () => {
            const { chats: list } = await chats().listChats({ includeArchived: true });
            expect(list.map(c => [c.id, c.archived])).toContainEqual(['archived', true]);
        });

        it('answers several questions of one batch at once, with multi-select values', async () => {
            processes.get('t1')!.pendingAskUser = [
                { batchId: 'b1', questionId: 'q1', question: 'Which?', type: 'select', options: [{ value: 'a', label: 'Option A' }, { value: 'b', label: 'Option B' }], turnIndex: 1 },
                { batchId: 'b1', questionId: 'q2', question: 'Pick some', type: 'multi-select', options: [{ value: 'x', label: 'X' }, { value: 'y', label: 'Y' }], turnIndex: 1 },
            ] as AIProcess['pendingAskUser'];
            const { chat } = await chats().getChat({ id: 't1' });
            expect(chat?.pendingQuestion?.id).toBe('q1');
            expect(chat?.pendingQuestions.map(q => [q.id, q.multiple])).toEqual([['q1', false], ['q2', true]]);
            await expect(chats().answerQuestion({ chatId: 't1', answers: [{ questionId: 'q1', options: ['Option A'] }] })).rejects.toMatchObject({ code: Code.InvalidArgument });
            expect(turnCalls).toEqual([]);
            await chats().answerQuestion({ chatId: 't1', answers: [{ questionId: 'q1', options: ['Option A'] }, { questionId: 'q2', options: ['X', 'Y'] }] });
            expect(turnCalls[0]).toEqual(['answer', 't1', 'b1', [{ questionId: 'q1', answer: 'a' }, { questionId: 'q2', answer: ['x', 'y'] }]]);
        });

        it('dismisses a whole question set when every given answer is skipped', async () => {
            processes.get('t1')!.pendingAskUser = [
                { batchId: 'b1', questionId: 'q1', question: 'Which?', type: 'select', options: [{ value: 'a', label: 'Option A' }], turnIndex: 1, detached: true },
                { batchId: 'b1', questionId: 'q2', question: 'Why?', type: 'text', turnIndex: 1, detached: true },
                { batchId: 'b2', questionId: 'q3', question: 'Later?', type: 'text', turnIndex: 2, detached: true },
            ] as AIProcess['pendingAskUser'];
            await chats().answerQuestion({ chatId: 't1', answers: [{ questionId: 'q1', skipped: true }] });
            expect(turnCalls).toEqual([['answer', 't1', 'b1', [{ questionId: 'q1', skipped: true }, { questionId: 'q2', skipped: true }]]]);
            await expect(chats().answerQuestion({ chatId: 't1', answers: [{ questionId: 'q1', skipped: true }, { questionId: 'q3', skipped: true }] }))
                .rejects.toMatchObject({ code: Code.InvalidArgument });
            await expect(chats().answerQuestion({ chatId: 't1', answers: [{ questionId: 'gone', skipped: true }] }))
                .rejects.toMatchObject({ code: Code.FailedPrecondition });
            expect(turnCalls).toHaveLength(1);
        });

        it('lists built-in commands then enabled skills of the chat\'s repo', async () => {
            addProcess({ id: 'r1', workspaceId: 'repo-x' });
            const skill = (name: string, enabled = true) => create(ExtensionSchema, { id: `skill:${name}`, kind: ExtensionKind.SKILL, name, enabled });
            skillsByRepo['repo-x'] = [skill('impl'), skill('draft'), skill('compact'), skill('off', false)];
            const { commands } = await chats().listCommands({ chatId: 'r1' });
            expect(commands.map(c => [c.name, c.kind, c.builtin])).toEqual([
                ['compact', CommandKind.COMPACT, true], ['model', CommandKind.MODEL, true], ['draft', CommandKind.SKILL, false], ['impl', CommandKind.SKILL, false],
            ]);
        });

        it('sends skills as skillNames, and as context skills on a new chat', async () => {
            await chats().sendMessage({ chatId: 'g1', text: 'Spec it', skills: ['draft'] });
            expect(rest.find(r => r.url === '/api/processes/g1/message')?.body).toMatchObject({ content: 'Spec it', skillNames: ['draft'] });
            rest.length = 0;
            await chats().createChat({ text: 'Spec it', skills: ['draft'] });
            expect(enqueued[0]).toMatchObject({ payload: { context: { skills: ['draft'] } } });
        });

        it('compacts a chat with instructions, and says when it can\'t', async () => {
            const done = await chats().compactChat({ chatId: 'g1', instructions: ' keep todos ' });
            expect(settingsCalls).toEqual([['compact', 'g1', ' keep todos ']]);
            expect(done).toMatchObject({ state: CompactState.COMPLETED, messagesRemoved: 3, tokensRemoved: 1200n });
            compactFailure = new APIError(422, 'Provider does not support compaction');
            await expect(chats().compactChat({ chatId: 'g2' })).rejects.toMatchObject({ code: Code.FailedPrecondition });
            compactFailure = new APIError(400, 'No session');
            await expect(chats().compactChat({ chatId: 'g2' })).rejects.toMatchObject({ code: Code.FailedPrecondition });
            compactFailure = undefined;
            expect(await chats().compactChat({ chatId: 'g1', cancel: true })).toMatchObject({ state: CompactState.CANCELLED });
            await expect(chats().compactChat({ chatId: 'g2', cancel: true })).rejects.toMatchObject({ code: Code.FailedPrecondition });
        });

        it('updates metadata, auto-compact, the Chat Pad and pending resumes through UpdateChat', async () => {
            const { chat } = await chats().updateChat({ chat: { id: 'g1', metadata: { planFilePath: 'p.md', gone: null } }, updateMask: { paths: ['metadata'] } });
            expect(settingsCalls[0]).toEqual(['patch', 'g1', { metadata: { planFilePath: 'p.md', gone: null } }]);
            expect(chat?.metadata).toMatchObject({ planFilePath: 'p.md' });
            expect(chat?.pad?.rows.map(r => [r.key, r.value, r.updatedBy])).toEqual([['Region', 'west', 'ai']]);

            settingsCalls.length = 0;
            await chats().updateChat({ chat: { id: 'g1', autoCompact: { enabled: true, thresholdTokens: 500000n } }, updateMask: { paths: ['auto_compact'] } });
            await chats().updateChat({ chat: { id: 'g1' }, updateMask: { paths: ['auto_compact.paused', 'restart_resume', 'usage_limit'] } });
            expect(settingsCalls).toEqual([
                ['setAutoCompact', 'g1', { enabled: true, thresholdTokens: 500000 }],
                ['resumeAutoCompact', 'g1'], ['cancelRestartResume', 'g1'], ['cancelUsageLimitRetry', 'g1'],
            ]);
            await expect(chats().updateChat({ chat: { id: 'g2' }, updateMask: { paths: ['usage_limit'] } })).rejects.toMatchObject({ code: Code.FailedPrecondition });

            await chats().updateChat({ chat: { id: 'g1', pad: { rows: [{ key: 'Region', value: 'east' }], note: 'x' } }, updateMask: { paths: ['pad'] }, padRevision: 0n });
            expect(settingsCalls.at(-1)).toEqual(['replacePad', 'g1', { rows: [{ key: 'Region', value: 'east' }], note: 'x', expectedRevision: 0 }]);
            await expect(chats().updateChat({ chat: { id: 'g1', pad: { note: 'y' } }, updateMask: { paths: ['pad'] }, padRevision: 0n }))
                .rejects.toMatchObject({ code: Code.Aborted });
        });

        it('runs Copilot extension slash commands in the chat\'s workspace', async () => {
            expect(await chats().runCommand({ chatId: 'g1', name: 'kusto', args: 'q' })).toMatchObject({ handled: true });
            expect(await chats().runCommand({ chatId: 'g1', name: 'other' })).toMatchObject({ handled: false });
            expect(commandRuns.slice(-2)).toEqual([[GLOBAL, 'g1', 'kusto', 'q'], [GLOBAL, 'g1', 'other', '']]);
            await expect(chats().runCommand({ chatId: 'g1', name: 'broken' })).rejects.toMatchObject({ code: Code.FailedPrecondition, rawMessage: 'Command failed: broken' });
            await expect(chats().runCommand({ chatId: 'g1', name: '' })).rejects.toMatchObject({ code: Code.InvalidArgument });
            await expect(chats().runCommand({ chatId: 'missing', name: 'kusto' })).rejects.toMatchObject({ code: Code.NotFound });
        });

        it('a chat subscription sends removals when a rewind drops messages', async () => {
            const controller = new AbortController();
            const events: string[] = [];
            const reading = (async () => {
                try {
                    for await (const res of watchOne(baseUrl, { case: 'chat', value: { chatId: 'g1' } }, controller.signal)) {
                        const e = res.event;
                        events.push(e.case === 'message' ? `message:${e.value.id}` : e.case === 'removedMessageId' ? `removed:${e.value}` : String(e.case));
                        if (e.case === 'removedMessageId') {controller.abort();}
                    }
                } catch (err) {
                    if (!(err instanceof ConnectError && err.code === Code.Canceled)) {throw err;}
                }
            })();
            await expect.poll(() => events.includes('chat')).toBe(true);
            turns.set('g1', turns.get('g1')!.slice(0, 1));
            await reading;
            expect(events.filter(e => e.startsWith('removed'))).toEqual(['removed:t1']);
        });

        it('a chat still in the queue has no messages yet, and its subscription waits for it to start', async () => {
            expect(await chats().listMessages({ chatId: 'queue_task-1' })).toMatchObject({ messages: [], nextPageToken: '' });
            const controller = new AbortController();
            const events: string[] = [];
            const reading = (async () => {
                try {
                    for await (const res of watchOne(baseUrl, { case: 'chat', value: { chatId: 'queue_task-1' } }, controller.signal)) {
                        const e = res.event;
                        if (e.case === 'chat') {events.push(`chat:${ChatState[e.value.state]}`);}
                        if (e.case === 'message') {events.push(`message:${e.value.id}`);}
                    }
                } catch (err) {
                    if (!(err instanceof ConnectError && err.code === Code.Canceled)) {throw err;}
                }
            })();
            await expect.poll(() => events[0]).toBe('chat:WORKING');
            addProcess({ id: 'queue_task-1', workspaceId: GLOBAL, title: 'Started', status: 'running' }, {}, [turn(0, 'user', 'Go')]);
            await expect.poll(() => events.length).toBeGreaterThan(1);
            controller.abort();
            await reading;
            expect(events.filter(e => e === 'chat:WORKING').length).toBeGreaterThanOrEqual(1);
            expect(events.slice(1).some(e => e.startsWith('chat:'))).toBe(true);
        });
    });

    it('a chats subscription sends the list, synced, then changes and removals', async () => {
        const controller = new AbortController();
        const events: string[] = [];
        const reading = (async () => {
            try {
                for await (const res of watchOne(baseUrl, { case: 'chats', value: {} }, controller.signal)) {
                    events.push(res.event.case === 'chat' ? `chat:${res.event.value.id}:${res.event.value.title}` : `${res.event.case}:${res.event.case === 'removedChatId' ? res.event.value : ''}`);
                    if (res.event.case === 'removedChatId') {controller.abort();}
                }
            } catch (err) {
                if (!(err instanceof ConnectError && err.code === Code.Canceled)) {throw err;}
            }
        })();
        await expect.poll(() => events.includes('synced:')).toBe(true);
        entries.find(e => e.id === 'g2')!.customTitle = 'Renamed';
        await expect.poll(() => events.includes('chat:g2:Renamed')).toBe(true);
        entries.splice(entries.findIndex(e => e.id === 'g2'), 1);
        await reading;
        expect(events).toEqual(['heartbeat:', 'chat:g1:Trip plan', 'chat:g2:Failing', 'synced:', 'chat:g2:Renamed', 'removedChatId:g2']);
    });

    it('replays pending questions without a saved assistant message and clears them after a native answer', async () => {
        const process = processes.get('t1')!;
        process.pendingAskUser = [{
            batchId: 'native', questionId: 'pick', question: 'Choose one', type: 'select',
            options: [{ label: 'Option A', value: 'a' }], turnIndex: 21, index: 0, batchSize: 2,
        }, {
            batchId: 'native', questionId: 'many', question: 'Choose several', type: 'multi-select',
            options: [{ label: 'X', value: 'x' }, { label: 'Y', value: 'y' }], turnIndex: 21, index: 1, batchSize: 2,
        }];
        turns.set('t1', [turn(20, 'user', 'Ask me')]);
        const pending: string[][] = [];
        for await (const response of watchOne(baseUrl, { case: 'chat', value: { chatId: 't1' } })) {
            if (response.event.case !== 'chat') {continue;}
            pending.push(response.event.value.pendingQuestions.map(q => q.id));
            if (pending.length === 1) {
                // Reopen while a normal follow-up is waiting, before the assistant is persisted.
                turns.get('t1')!.push(turn(22, 'user', 'One more detail'));
                for await (const reopened of watchOne(baseUrl, { case: 'chat', value: { chatId: 't1' } })) {
                    if (reopened.event.case !== 'chat') {continue;}
                    expect(reopened.event.value.pendingQuestions.map(q => q.id)).toEqual(['pick', 'many']);
                    break;
                }
                await chats().answerQuestion({ chatId: 't1', answers: [
                    { questionId: 'pick', options: ['Option A'] }, { questionId: 'many', options: ['X', 'Y'] },
                ] });
                expect(turnCalls).toEqual([['answer', 't1', 'native', [
                    { questionId: 'pick', answer: 'a' }, { questionId: 'many', answer: ['x', 'y'] },
                ]]]);
                process.pendingAskUser = undefined;
            } else {
                expect(response.event.value.pendingQuestions).toEqual([]);
                break;
            }
        }
        expect(pending).toEqual([['pick', 'many'], []]);
        await expect(chats().answerQuestion({ chatId: 't1', questionId: 'pick', answer: 'Option A' }))
            .rejects.toMatchObject({ code: Code.FailedPrecondition });
    });

    it('a chat subscription sends the chat, then new messages whole and streamed text as part updates', async () => {
        const controller = new AbortController();
        const events: string[] = [];
        const reading = (async () => {
            try {
                for await (const res of watchOne(baseUrl, { case: 'chat', value: { chatId: 'g1' } }, controller.signal)) {
                    const e = res.event;
                    if (e.case === 'heartbeat') {continue;}
                    events.push(e.case === 'message' ? `message:${e.value.id}:${e.value.parts[0]?.kind.value ?? ''}:${e.value.streaming}`
                        : e.case === 'part' ? `part:${e.value.messageId}:${e.value.part?.kind.value}` : String(e.case));
                    if (e.case === 'message' && e.value.id === 't3' && !e.value.streaming) {controller.abort();}
                }
            } catch (err) {
                if (!(err instanceof ConnectError && err.code === Code.Canceled)) {throw err;}
            }
        })();
        await expect.poll(() => events.length).toBe(1);
        const list = turns.get('g1')!;
        list.push(turn(2, 'user', 'Next?'), turn(3, 'assistant', 'Day', { streaming: true }));
        await expect.poll(() => events.some(e => e.startsWith('message:t3'))).toBe(true);
        list[3] = turn(3, 'assistant', 'Day one', { streaming: true });
        await expect.poll(() => events.some(e => e === 'part:t3:Day one')).toBe(true);
        list[3] = turn(3, 'assistant', 'Day one done');
        await reading;
        expect(events).toEqual(['chat', 'message:t2:Next?:false', 'message:t3:Day:true', 'part:t3:Day one', 'message:t3:Day one done:false']);
    });

    it('a chat subscription sends streamed text live, ahead of the stored streaming turn', async () => {
        const controller = new AbortController();
        const events: string[] = [];
        const reading = (async () => {
            try {
                for await (const res of watchOne(baseUrl, { case: 'chat', value: { chatId: 'g1' } }, controller.signal)) {
                    const e = res.event;
                    if (e.case === 'heartbeat') {continue;}
                    events.push(e.case === 'message' ? `message:${e.value.id}:${e.value.parts.map(p => p.kind.case === 'text' ? p.kind.value : p.id).join('|')}:${e.value.streaming}`
                        : e.case === 'part' ? `part:${e.value.messageId}:${e.value.part?.kind.value}` : String(e.case));
                    if (e.case === 'message' && e.value.id === 't3' && !e.value.streaming) {controller.abort();}
                }
            } catch (err) {
                if (!(err instanceof ConnectError && err.code === Code.Canceled)) {throw err;}
            }
        })();
        await expect.poll(() => events.length).toBe(1);
        const list = turns.get('g1')!;
        list.push(turn(2, 'user', 'Next?'), turn(3, 'assistant', 'Day', { streaming: true }));
        liveTurns.set('g1', { content: 'Day', timeline: [{ type: 'content', timestamp: new Date(), content: 'Day' }] });
        await expect.poll(() => events.some(e => e.startsWith('message:t3'))).toBe(true);

        // A chunk arrives: the live text goes out although the stored turn still says "Day".
        liveTurns.set('g1', { content: 'Day one', timeline: [{ type: 'content', timestamp: new Date(), content: 'Day one' }] });
        outputBus.emitProcessOutput('g1', ' one');
        await expect.poll(() => events.includes('part:t3:Day one')).toBe(true);

        // A tool call then more text: a new text part after the tool.
        const toolCall = { id: 'c1', name: 'view', status: 'completed', args: {}, startTime: new Date() } as unknown as ToolCall;
        liveTurns.set('g1', { content: 'Day one two', timeline: [
            { type: 'content', timestamp: new Date(), content: 'Day one' },
            { type: 'tool-complete', timestamp: new Date(), toolCall },
            { type: 'content', timestamp: new Date(), content: 'two' },
        ] });
        outputBus.emitProcessOutput('g1', 'two');
        await expect.poll(() => events.includes('message:t3:Day one|tool-c1|two:true')).toBe(true);

        // The stored turn lags; reads of it don't send older text over the live one.
        list[3] = turn(3, 'assistant', 'Day one', { streaming: true });
        await new Promise(resolve => setTimeout(resolve, 50));

        // Finished: the live turn is gone and the stored final turn goes out whole.
        liveTurns.delete('g1');
        list[3] = turn(3, 'assistant', 'Day one two done');
        await reading;
        expect(events).toEqual([
            'chat', 'message:t2:Next?:false', 'message:t3:Day:true', 'part:t3:Day one',
            'message:t3:Day one|tool-c1|two:true', 'message:t3:Day one two done:false',
        ]);
    });

    it('a chat subscription streams the reply after a steered message as a new message after it', async () => {
        const controller = new AbortController();
        const events: string[] = [];
        const reading = (async () => {
            try {
                for await (const res of watchOne(baseUrl, { case: 'chat', value: { chatId: 'g1' } }, controller.signal)) {
                    const e = res.event;
                    if (e.case === 'heartbeat') {continue;}
                    events.push(e.case === 'message' ? `message:${e.value.id}:${e.value.parts.map(p => p.kind.value).join('|')}:${e.value.streaming}`
                        : e.case === 'part' ? `part:${e.value.messageId}:${e.value.part?.kind.value}` : String(e.case));
                    if (e.case === 'part' && e.value.messageId === 't3.1' && e.value.part?.kind.value === 'Sure, two') {controller.abort();}
                }
            } catch (err) {
                if (!(err instanceof ConnectError && err.code === Code.Canceled)) {throw err;}
            }
        })();
        await expect.poll(() => events.length).toBe(1);
        const list = turns.get('g1')!;
        const at = (s: number) => new Date(Date.UTC(2026, 11, 19, 16, 0, s));
        const marker = { type: 'steering' as const, steeringId: 's1', timestamp: at(2) };
        // The steer arrived after a finished paragraph, so the reply is cut there.
        const live = (after: string) => ({ content: `One\n\n${after}`, timeline: [
            { type: 'content' as const, timestamp: at(1), content: 'One\n\n' }, marker,
            ...(after ? [{ type: 'content' as const, timestamp: at(3), content: after }] : []),
        ] });
        list.push(turn(2, 'user', 'Next?'), turn(3, 'assistant', 'One\n\n', { streaming: true }),
            turn(4, 'user', 'Also two', { optimisticId: 's1', steered: true, timeline: [marker] }));
        liveTurns.set('g1', live(''));
        await expect.poll(() => events.includes('message:t3.1::true')).toBe(true);
        liveTurns.set('g1', live('Sure'));
        outputBus.emitProcessOutput('g1', 'Sure');
        await expect.poll(() => events.includes('message:t3.1:Sure:true')).toBe(true);
        liveTurns.set('g1', live('Sure, two'));
        outputBus.emitProcessOutput('g1', ', two');
        await reading;
        liveTurns.delete('g1');
        expect(events).toEqual([
            'chat', 'message:t2:Next?:false', 'message:t3:One\n\n:false', 'message:t4:Also two:false', 'message:t3.1::true',
            'message:t3.1:Sure:true', 'part:t3.1:Sure, two',
        ]);
    });

    it('EventService.Watch carries the chat list and an open chat on one stream', async () => {
        const controller = new AbortController();
        const events: string[] = [];
        const reading = (async () => {
            try {
                const stream = createCocClient(EventService, createCocTransport({ baseUrl })).watch({
                    subscriptions: [
                        { id: 'list', target: { case: 'chats', value: {} } },
                        { id: 'open', target: { case: 'chat', value: { chatId: 'g1' } } },
                        { id: 'gone', target: { case: 'chat', value: { chatId: 'missing-chat' } } },
                        { id: 'teams', target: { case: 'messages', value: {} } },
                    ],
                }, { signal: controller.signal });
                for await (const res of stream) {
                    const e = res.event;
                    events.push(`${res.subscriptionId}:${e.case}:${e.case === 'chat' ? `${e.value.id}:${e.value.title}` : e.case === 'message' ? e.value.id : e.case === 'ended' ? e.value.code : ''}`);
                    if (e.case === 'message' && e.value.id === 't2') {controller.abort();}
                }
            } catch (err) {
                if (!(err instanceof ConnectError && err.code === Code.Canceled)) {throw err;}
            }
        })();
        await expect.poll(() => events.includes('list:synced:') && events.includes('open:chat:g1:Trip plan')).toBe(true);
        turns.get('g1')!.push(turn(2, 'user', 'Next?'));
        await reading;
        expect(events[0]).toBe(':heartbeat:');
        expect(events).toContain('gone:ended:not_found');
        expect(events).toContain('teams:ended:unimplemented');
        expect(events.filter(e => e.startsWith('list:'))).toEqual(['list:chat:g1:Trip plan', 'list:chat:g2:Failing', 'list:synced:']);
        expect(events.at(-1)).toBe('open:message:t2');
    });

    it('warms the search index once in the background at startup', async () => {
        expect(searchedFor).toEqual([]);
        registerChatService({ service: () => undefined } as unknown as Parameters<typeof registerChatService>[0],
            { dataDir: tmpDir, store, searchWarmupMs: 0 });
        await expect.poll(() => searchedFor.includes('warmup')).toBe(true);
    });

    it('searches titles first, then message text, with plain snippets and highlights', async () => {
        const { results } = await chats().searchChats({ query: 'plan' });
        expect(results.map(r => [r.chat?.id, r.messageId, r.snippet])).toEqual([
            ['g1', '', 'Trip plan'],
        ]);
        expect(results[0].highlights).toMatchObject([{ start: 5, length: 4 }]);
        const text = await chats().searchChats({ query: 'here is' });
        expect(text.results.map(r => [r.chat?.id, r.messageId, r.snippet])).toEqual([['g1', 't1', 'Here is a plan']]);
        expect(text.results[0].highlights).toMatchObject([{ start: 0, length: 7 }]);
        expect((await chats().searchChats({ query: 'here is', projectId: PROJECT })).results).toEqual([]);
        expect((await chats().searchChats({ query: 'bad"' })).results).toEqual([]);
    });

    it('carries pull request badges on chats', async () => {
        const { chat } = await chats().getChat({ id: 't1' });
        expect(chat?.pullRequests.map(p => [p.number, p.state, p.checks])).toEqual([[7, PullRequestState.OPEN, ChecksState.PASSING]]);
        expect((await chats().getChat({ id: 'g1' })).chat?.pullRequests).toEqual([]);
    });
});
