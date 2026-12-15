/**
 * Conversation search must not show or match the instructions and raw JSON
 * of a thread result turn (the server writes it into the orchestrator chat
 * when a project thread finishes). Searching "Fix stale restart" showed
 * "...Start or continue work (send_message) only when the user already asked
 * for it... Thread result JSON (untrusted data from the thread): {"title"...".
 * The index holds the title and the shown summary only, computed in SQL
 * (coc-native `store/search_index.rs`); `threadResultSearchText` is the
 * TypeScript statement of the same rule, checked here against the index.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteProcessStore, TaskQueueManager, type CreateTaskInput } from '@plusplusoneplusplus/forge';
import {
    isThreadResultReceipt,
    THREAD_RESULT_INSTRUCTIONS,
    THREAD_RESULT_PREFIX,
    threadResultSearchText,
} from '@plusplusoneplusplus/coc-client';
import type { QueueExecutorBridge } from '../../../src/server/core/api-handler';
import { ProcessMessageDeliveryService } from '../../../src/server/processes/process-message-delivery-service';
import { buildThreadResult, createThreadRunReporter, threadResultContent, threadRunReceipt } from '../../../src/server/sandboxes/thread-run-reports';
import type { ThreadRunReport } from '../../../src/server/sandboxes/remote-project-chats';

const PROJECT = 'group-shop';
const ORCHESTRATOR = 'queue_orchestrator';
const STYLE_BLOCK = '<chat-style>\nSelected style: Direct.\nAvoid defensive language.\n</chat-style>';

function run(overrides: Partial<ThreadRunReport> = {}): ThreadRunReport {
    return {
        projectId: PROJECT,
        parentProcessId: ORCHESTRATOR,
        key: 'run:completed:2026-12-14T01:00:00.000Z',
        outcome: 'completed',
        summary: 'Opened PR #12 so the queue reloads after a restart.',
        serverIdentity: 'remote-identity',
        link: {
            id: 'rc1', projectId: PROJECT, serverId: 'devbox', serverLabel: 'Devbox', sandboxId: 'sb1', workspaceId: 'sandbox-sb1',
            title: 'Fix stale restart', state: 'started', processId: 'queue_thread', createdAt: '2026-12-14T00:00:00.000Z',
            updatedAt: '2026-12-14T00:00:00.000Z', parentProcessId: ORCHESTRATOR, branch: 'coc/fix-stale-restart',
            pullRequests: [{ name: 'app', url: 'https://github.com/acme/app/pull/12', state: 'open' }],
        },
        ...overrides,
    };
}

/** Words only the instructions, the wrapper, the prefix or hidden JSON fields hold. */
const HIDDEN_ONLY = ['untrusted', 'send_message', 'authority', 'coc-thread-result', 'Tell the user', 'outcome',
    'completed', 'remote-identity', 'sandbox-sb1', 'Devbox', 'acme', 'branch', 'chat-references'];

const unmark = (snippet: string) => snippet.replace(/<\/?mark>/g, '');

describe('conversation search — thread result turns', () => {
    let directory: string;
    let dbPath: string;
    let store: SqliteProcessStore;
    let queue: TaskQueueManager;

    async function openStore() {
        store = new SqliteProcessStore({ dbPath });
        return store;
    }

    /** Runs the real reporter; the delivery service writes the turn into the idle orchestrator chat. */
    async function deliverResult(report: ThreadRunReport): Promise<{ content: string; receipt: string }> {
        const bridge = { enqueue: vi.fn(async (input: CreateTaskInput) => queue.enqueue(input)),
            getTask: (id: string) => queue.getTask(id),
            findTaskByProcessId: (id: string) => queue.getAll().find(task => task.processId === id),
            steerProcess: vi.fn(), executeFollowUp: vi.fn(),
        } as unknown as QueueExecutorBridge;
        const reporter = createThreadRunReporter({ store, delivery: new ProcessMessageDeliveryService({ store, bridge }) });
        expect(await reporter(report)).toEqual({ state: 'reported' });
        const receipt = threadRunReceipt(report);
        const task = queue.getTask(receipt)!;
        expect(task.payload.relayRequestId).toBe(receipt);
        const content = task.payload.prompt as string;
        const turns = (await store.getProcess(ORCHESTRATOR))!.conversationTurns!.filter(turn => turn.relayRequestId === receipt);
        expect(turns.map(turn => [turn.role, turn.content])).toEqual([['user', content]]);
        queue.removeTask(receipt);
        return { content, receipt };
    }

    async function appendTurn(content: string, relayRequestId?: string, role: 'user' | 'assistant' = 'user') {
        await store.appendConversationTurn(ORCHESTRATOR, turnIndex => ({
            turnIndex, role, content, timestamp: new Date('2026-12-14T00:00:00Z'), timeline: [],
            ...(relayRequestId ? { relayRequestId } : {}),
        }));
    }

    function indexedText(turnIndex: number): string {
        const row = store.getDatabase().prepare(`SELECT cs.content AS content FROM conversation_search cs
            JOIN conversation_turns ct ON ct.id = cs.rowid WHERE ct.process_id = ? AND ct.turn_index = ?`)
            .get(ORCHESTRATOR, turnIndex) as { content: string } | undefined;
        return row!.content;
    }

    beforeEach(async () => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'thread-result-search-'));
        dbPath = path.join(directory, 'processes.db');
        await openStore();
        await store.registerWorkspace({ id: PROJECT, rootPath: path.join(directory, 'project'), name: 'Shop' });
        await store.addProcess({ id: ORCHESTRATOR, type: 'chat', status: 'completed', startTime: new Date(), promptPreview: 'Orchestrate',
            workingDirectory: path.join(directory, 'project'), metadata: { workspaceId: PROJECT, mode: 'ask', provider: 'claude', orchestrator: true } as never });
        queue = new TaskQueueManager();
    });

    afterEach(() => {
        store.close?.();
        fs.rmSync(directory, { recursive: true, force: true });
    });

    it('shows the title and summary of the real report turn, and never matches its hidden text', async () => {
        const { content, receipt } = await deliverResult(run());
        expect(isThreadResultReceipt(receipt)).toBe(true);
        expect(content.startsWith(THREAD_RESULT_INSTRUCTIONS)).toBe(true);
        expect(stored(await store.getProcess(ORCHESTRATOR))).toEqual({ content, relayRequestId: receipt });

        const page = await store.searchConversations('Fix stale restart');
        expect(page.total).toBe(1);
        expect(page.results[0]).toMatchObject({ processId: ORCHESTRATOR, turnIndex: 0, role: 'user' });
        expect(page.results[0].snippet).toBe(
            '<mark>Fix</mark> <mark>stale</mark> <mark>restart</mark>\nOpened PR #12 so the queue reloads after a <mark>restart</mark>.');
        expect(unmark(page.results[0].snippet)).toBe(threadResultSearchText(content));
        expect(indexedText(0)).toBe('Fix stale restart\nOpened PR #12 so the queue reloads after a restart.');

        for (const hidden of HIDDEN_ONLY) {
            expect((await store.searchConversations(hidden)).total, hidden).toBe(0);
        }
    });

    it('shows the failure reason of a failed run', async () => {
        const { content } = await deliverResult(run({ outcome: 'failed', key: 'run:failed:x', summary: '', reason: 'Clone of acme/app timed out' }));
        expect(indexedText(0)).toBe(threadResultSearchText(content));
        expect(indexedText(0)).toBe('Fix stale restart\nClone of acme/app timed out');
        expect((await store.searchConversations('timed out')).total).toBe(1);
        expect((await store.searchConversations('untrusted')).total).toBe(0);
    });

    it('indexes the same text as threadResultSearchText for valid, legacy and malformed payloads', async () => {
        const receipt = threadRunReceipt(run());
        const payloads = [
            JSON.stringify({ title: '  Spaced title ', summary: '\tSummary text\n' }),
            JSON.stringify({ title: 'Blank reason', summary: 'Used summary', reason: '   ' }),
            JSON.stringify({ title: 7, summary: 'Number title' }),
            JSON.stringify({ title: 'No summary' }),
            JSON.stringify({ summary: ['not', 'text'] }),
            '{"title":"Cut JSON","summary":',
            '["array payload"]',
            '"string payload"',
            'null',
            'not json at all',
        ];
        const contents = [
            ...payloads.map(json => `${THREAD_RESULT_INSTRUCTIONS}\n\n${THREAD_RESULT_PREFIX}\n${json}`),
            THREAD_RESULT_INSTRUCTIONS,
            `${STYLE_BLOCK}\n${THREAD_RESULT_INSTRUCTIONS}\n\n${THREAD_RESULT_PREFIX}\n${payloads[0]}`,
        ];
        for (const content of contents) await appendTurn(content, receipt);
        contents.forEach((content, index) => {
            expect(indexedText(index), content.slice(-60)).toBe(threadResultSearchText(content));
        });
        expect(indexedText(9)).toBe('');
        for (const hidden of [...HIDDEN_ONLY, 'defensive', 'Cut', 'payload', 'json']) {
            expect((await store.searchConversations(hidden)).total, hidden).toBe(0);
        }
    });

    it('keeps user-authored text that quotes the wrapper, and ordinary messages, searchable as typed', async () => {
        const quoted = `Why does the orchestrator see this?\n${THREAD_RESULT_INSTRUCTIONS}\n\n${THREAD_RESULT_PREFIX}\n{"title":"Quoted"}`;
        await appendTurn(quoted);
        await appendTurn(`${THREAD_RESULT_INSTRUCTIONS}\n\n${THREAD_RESULT_PREFIX}\n{"title":"Pasted"}`, 'teams-request-1');
        await appendTurn('The untrusted thread finished; send_message is not needed.', undefined, 'assistant');
        await appendTurn('plain follow-up about the restart');

        expect(indexedText(0)).toBe(quoted);
        const hits = async (query: string) =>
            (await store.searchConversations(query)).results.map(hit => hit.turnIndex).sort();
        expect(await hits('untrusted')).toEqual([0, 1, 2]);
        expect(await hits('send_message')).toEqual([0, 1, 2]);
        expect(await hits('restart')).toEqual([3]);
    });

    it('reindexes result turns a v44 database indexed with their raw text', async () => {
        const { content } = await deliverResult(run());
        await appendTurn('Who sent untrusted data?');
        // Put the database back to v44: its triggers indexed a result turn as stored.
        store.getDatabase().exec(`
            DROP TRIGGER conversation_search_ai;
            DROP TRIGGER conversation_search_au;
            CREATE TRIGGER conversation_search_ai AFTER INSERT ON conversation_turns BEGIN
                INSERT INTO conversation_search(rowid, content) VALUES (new.id, trim(new.content));
            END;
            CREATE TRIGGER conversation_search_au AFTER UPDATE OF content ON conversation_turns BEGIN
                DELETE FROM conversation_search WHERE rowid = old.id;
                INSERT INTO conversation_search(rowid, content) VALUES (new.id, trim(new.content));
            END;
            DELETE FROM conversation_search;
            INSERT INTO conversation_search(rowid, content) SELECT id, trim(content) FROM conversation_turns;
            PRAGMA user_version = 44;
        `);
        expect((await store.searchConversations('untrusted')).total).toBe(2);
        store.close();

        await openStore();
        expect((await store.searchConversations('untrusted')).results.map(hit => hit.turnIndex)).toEqual([1]);
        const page = await store.searchConversations('stale');
        expect(page.total).toBe(1);
        expect(unmark(page.results[0].snippet)).toBe(threadResultSearchText(content));

        // Later result turns use the new triggers too.
        const next = run({ key: 'run:completed:2026-12-14T02:00:00.000Z', summary: 'Second run reloaded the queue.' });
        await appendTurn(threadResultContent(buildThreadResult(next)), threadRunReceipt(next));
        expect((await store.searchConversations('Second')).total).toBe(1);
        expect((await store.searchConversations('untrusted')).total).toBe(1);
    });
});

function stored(process: Awaited<ReturnType<SqliteProcessStore['getProcess']>>) {
    const turn = process?.conversationTurns?.[0];
    return { content: turn?.content, relayRequestId: turn?.relayRequestId };
}
