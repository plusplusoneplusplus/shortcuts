/**
 * Provider-run compaction reporting (`SendMessageOptions.onCompaction`) for
 * every provider: Copilot infinite-session events, Claude Code status and
 * boundary frames, Codex rollout `compacted` records and Freehand journal
 * `compaction` records.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { StreamingSession, type ISessionEvent, type IStreamableSession } from '../../../src/agents/streaming-session';
import { createClaudeTurn, scanCodexRolloutCompactions } from '@plusplusoneplusplus/coc-native';
import { createCodexCompactionWatcher } from '../../../src/agents/codex-rollout-usage';
import { createFreehandUsageReader, parseFreehandJournalCompactions } from '../../../src/agents/acp/freehand-usage';
import type { ProviderCompactionEvent } from '../../../src/agents/types';

const tempDirs: string[] = [];
async function tempDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'coc-compaction-'));
    tempDirs.push(dir);
    return dir;
}
afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(tempDirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

// ── Copilot ─────────────────────────────────────────────────────────────────

function mockSession() {
    let handler: ((event: ISessionEvent) => void) | undefined;
    const session: IStreamableSession = {
        sessionId: 's1',
        on: vi.fn((h: (event: ISessionEvent) => void) => { handler = h; return () => { handler = undefined; }; }),
        send: vi.fn(() => Promise.resolve()),
        disconnect: vi.fn(() => Promise.resolve()),
    };
    return { session, emit: (event: Record<string, unknown>) => handler?.(event as unknown as ISessionEvent) };
}

describe('Copilot infinite-session compaction', () => {
    it.each(['session.idle', 'grace'])('drains compaction before disconnecting after %s', async boundary => {
        vi.useFakeTimers();
        const { session, emit } = mockSession();
        const events: ProviderCompactionEvent[] = [];
        const chunks: string[] = [];
        const onTokenUsage = vi.fn();
        const run = new StreamingSession().run(session, {
            prompt: 'hi', timeoutMs: 30_000, idleTimeoutMs: 1000,
            onStreamingChunk: chunk => chunks.push(chunk), onCompaction: e => events.push(e), onTokenUsage,
        });
        const disconnect = run.then(() => session.disconnect());
        emit({ type: 'session.usage_info', data: { currentTokens: 190_000, tokenLimit: 922_000 } });
        emit({ type: 'assistant.usage', data: { inputTokens: 190_000, outputTokens: 10 } });
        emit({ type: 'session.compaction_start', data: { compactionAttemptId: 'a1', trigger: 'threshold' } });
        emit({ type: 'assistant.message', data: { content: 'done' } });
        emit({ type: 'assistant.turn_end' });
        if (boundary === 'session.idle') emit({ type: boundary });
        await vi.advanceTimersByTimeAsync(5000);
        expect(chunks).toEqual(['done']);
        expect(session.disconnect).not.toHaveBeenCalled();
        emit({ type: 'session.compaction_complete', data: {
            compactionAttemptId: 'a1', trigger: 'threshold', success: true, preCompactionTokens: 190_000, postCompactionTokens: 40_000,
            tokenLimit: 922_000, systemTokens: 1000, toolDefinitionsTokens: 2000, conversationTokens: 37_000,
        } });
        await disconnect;
        expect((await run).tokenUsage).toMatchObject({ currentTokens: 40_000, inputTokens: 190_000 });
        expect(onTokenUsage).toHaveBeenLastCalledWith({
            currentTokens: 40_000, tokenLimit: 922_000, systemTokens: 1000, toolDefinitionsTokens: 2000, conversationTokens: 37_000,
        });
        expect(events.map(e => e.phase)).toEqual(['started', 'completed']);
        expect(events[1].tokensAfter).toBe(40_000);
        expect(session.disconnect).toHaveBeenCalledOnce();
    });

    it('records a failed compaction after idle without losing the answer', async () => {
        const { session, emit } = mockSession();
        const events: ProviderCompactionEvent[] = [];
        const run = new StreamingSession().run(session, { prompt: 'hi', timeoutMs: 5000, onCompaction: e => events.push(e) });
        emit({ type: 'session.compaction_start', data: { compactionAttemptId: 'a1', trigger: 'threshold' } });
        emit({ type: 'assistant.message', data: { content: 'done' } });
        emit({ type: 'session.idle' });
        emit({ type: 'session.compaction_complete', data: {
            compactionAttemptId: 'a1', trigger: 'threshold', success: false, error: 'summarizer failed',
        } });
        await expect(run).resolves.toMatchObject({ response: 'done' });
        expect(events.at(-1)).toMatchObject({ id: 'a1', phase: 'failed', error: 'summarizer failed' });
    });

    it('does not settle a new steered turn when the earlier compaction completes', async () => {
        const { session, emit } = mockSession();
        const stream = new StreamingSession();
        const run = stream.run(session, { prompt: 'hi', timeoutMs: 5000 });
        const settled = vi.fn();
        void run.then(settled);
        emit({ type: 'user.message' });
        emit({ type: 'session.compaction_start', data: { compactionAttemptId: 'a1', trigger: 'threshold' } });
        emit({ type: 'assistant.message', data: { content: 'first' } });
        emit({ type: 'session.idle' });
        expect(await stream.steer('continue')).toBe(true);
        emit({ type: 'user.message' });
        emit({ type: 'assistant.turn_start' });
        emit({ type: 'session.compaction_complete', data: { compactionAttemptId: 'a1', trigger: 'threshold', success: true } });
        await Promise.resolve();
        expect(settled).not.toHaveBeenCalled();
        emit({ type: 'assistant.message', data: { content: 'second' } });
        emit({ type: 'session.idle' });
        await expect(run).resolves.toMatchObject({ response: 'first\n\nsecond' });
    });

    it('records an interrupted compaction before abort releases the subscription', async () => {
        const { session, emit } = mockSession();
        const events: ProviderCompactionEvent[] = [];
        const run = new StreamingSession().run(session, { prompt: 'hi', timeoutMs: 5000, onCompaction: e => events.push(e) });
        emit({ type: 'session.compaction_start', data: { compactionAttemptId: 'a1', trigger: 'threshold', currentTokens: 190_000 } });
        emit({ type: 'assistant.message', data: { content: 'partial' } });
        emit({ type: 'abort' });
        await expect(run).resolves.toMatchObject({ response: 'partial' });
        expect(events.at(-1)).toMatchObject({
            id: 'a1', phase: 'failed', trigger: 'threshold', execution: 'background', tokensBefore: 190_000,
            error: expect.stringContaining('ended before'),
        });
    });

    it('settles when a steer fails after the deferred compaction completes', async () => {
        const { session, emit } = mockSession();
        const stream = new StreamingSession();
        const run = stream.run(session, { prompt: 'hi', timeoutMs: 5000 });
        emit({ type: 'user.message' });
        emit({ type: 'session.compaction_start', data: { compactionAttemptId: 'a1', trigger: 'threshold' } });
        emit({ type: 'assistant.message', data: { content: 'done' } });
        emit({ type: 'session.idle' });
        vi.mocked(session.send!).mockImplementationOnce(async () => {
            emit({ type: 'session.compaction_complete', data: { compactionAttemptId: 'a1', trigger: 'threshold', success: true } });
            throw new Error('steer rejected');
        });
        expect(await stream.steer('continue')).toBe(false);
        await expect(run).resolves.toMatchObject({ response: 'done' });
    });

    it('keeps the request deadline and records its compaction failure', async () => {
        vi.useFakeTimers();
        const { session, emit } = mockSession();
        const events: ProviderCompactionEvent[] = [];
        const run = new StreamingSession().run(session, { prompt: 'hi', timeoutMs: 5000, onCompaction: e => events.push(e) });
        const rejected = expect(run).rejects.toThrow('Request timed out after 5000ms');
        emit({ type: 'session.compaction_start', data: { compactionAttemptId: 'a1', trigger: 'threshold' } });
        emit({ type: 'session.idle' });
        await vi.advanceTimersByTimeAsync(5000);
        await rejected;
        expect(events.at(-1)).toMatchObject({ id: 'a1', phase: 'failed', error: 'Request timed out after 5000ms' });
        expect(session.disconnect).toHaveBeenCalledOnce();
    });

    it('reports a background compaction from start to completion', async () => {
        const { session, emit } = mockSession();
        const events: ProviderCompactionEvent[] = [];
        const run = new StreamingSession().run(session, { prompt: 'hi', timeoutMs: 5000, onCompaction: e => events.push(e) });
        emit({ type: 'session.compaction_start', id: 'e1', data: { compactionAttemptId: 'a1', trigger: 'threshold', currentTokens: 160_000 } });
        emit({ type: 'session.compaction_complete', id: 'e2', data: {
            compactionAttemptId: 'a1', trigger: 'threshold', success: true, preCompactionTokens: 160_000, postCompactionTokens: 40_000,
        } });
        emit({ type: 'session.idle' });
        await run;
        expect(events).toEqual([
            { id: 'a1', phase: 'started', trigger: 'threshold', execution: 'background', tokensBefore: 160_000 },
            { id: 'a1', phase: 'completed', trigger: 'threshold', execution: 'background', tokensBefore: 160_000, tokensAfter: 40_000 },
        ]);
    });

    it('reports a failed overflow compaction and pairs it with its start without an attempt id', async () => {
        const { session, emit } = mockSession();
        const events: ProviderCompactionEvent[] = [];
        const run = new StreamingSession().run(session, { prompt: 'hi', timeoutMs: 5000, onCompaction: e => events.push(e) });
        emit({ type: 'session.compaction_start', id: 'e1', data: { trigger: 'context_limit_retry' } });
        emit({ type: 'session.compaction_complete', id: 'e2', data: { trigger: 'context_limit_retry', success: false, error: 'summarizer timed out' } });
        emit({ type: 'session.idle' });
        await run;
        expect(events.map(e => [e.id, e.phase, e.trigger, e.execution, e.error])).toEqual([
            ['e1', 'started', 'overflow', 'blocking', undefined],
            ['e1', 'failed', 'overflow', 'blocking', 'summarizer timed out'],
        ]);
    });

    it('ignores manual and sub-agent compactions, and a throwing callback never fails the turn', async () => {
        const { session, emit } = mockSession();
        const onCompaction = vi.fn(() => { throw new Error('boom'); });
        const run = new StreamingSession().run(session, { prompt: 'hi', timeoutMs: 5000, onCompaction });
        emit({ type: 'session.compaction_start', data: { trigger: 'manual' } });
        emit({ type: 'session.compaction_complete', agentId: 'sub', data: { trigger: 'threshold', success: true } });
        expect(onCompaction).not.toHaveBeenCalled();
        emit({ type: 'session.compaction_complete', data: { compactionAttemptId: 'a2', trigger: 'threshold', success: true } });
        expect(onCompaction).toHaveBeenCalledTimes(1);
        emit({ type: 'assistant.message', data: { content: 'done' } });
        emit({ type: 'session.idle' });
        await expect(run).resolves.toMatchObject({ response: 'done' });
    });
});

// ── Claude Code ─────────────────────────────────────────────────────────────

/** The compaction events a Claude turn reports for these `system` frames. */
function claudeCompactions(frames: Array<Record<string, unknown>>): ProviderCompactionEvent[] {
    const turn = createClaudeTurn('prompt', 'session', false);
    const events: ProviderCompactionEvent[] = [];
    for (const frame of frames) {
        const outputs = [...turn.push(JSON.stringify({ type: 'system', ...frame })), ...turn.process()];
        for (const output of outputs) {
            if (output.kind === 'compaction') events.push(JSON.parse(output.json!) as ProviderCompactionEvent);
        }
    }
    return events;
}

describe('Claude Code auto-compaction', () => {
    it('reports status → boundary → result once, with boundary token counts', () => {
        expect(claudeCompactions([
            { subtype: 'status', status: 'compacting' },
            { subtype: 'status', status: 'compacting' },
            { subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 180_000, post_tokens: 30_000 } },
            { subtype: 'status', status: null, compact_result: 'success' },
        ])).toEqual([
            { id: 'claude-compaction-1', phase: 'started', trigger: 'threshold' },
            { id: 'claude-compaction-1', phase: 'completed', trigger: 'threshold', tokensBefore: 180_000, tokensAfter: 30_000 },
        ]);
    });

    it('reports a failure and starts a new id for the next compaction', () => {
        const events = claudeCompactions([
            { subtype: 'status', status: 'compacting' },
            { subtype: 'status', status: null, compact_result: 'failed', compact_error: 'prompt too long' },
            { subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 1 } },
        ]);
        expect(events.map(e => [e.id, e.phase, e.error])).toEqual([
            ['claude-compaction-1', 'started', undefined],
            ['claude-compaction-1', 'failed', 'prompt too long'],
            ['claude-compaction-2', 'completed', undefined],
        ]);
    });

    it('ignores manual boundaries and status frames without a compaction', () => {
        expect(claudeCompactions([
            { subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 5 } },
            { subtype: 'status', status: 'requesting' },
            { subtype: 'status', status: null },
        ])).toEqual([]);
    });
});

// ── Codex ───────────────────────────────────────────────────────────────────

function tokenCount(total: number): string {
    return JSON.stringify({
        timestamp: '2026-12-12T00:00:00.000Z', type: 'event_msg',
        payload: { type: 'token_count', info: { last_token_usage: { total_tokens: total }, model_context_window: 200_000 } },
    });
}
function compacted(historySize = 10): string {
    return JSON.stringify({
        timestamp: '2026-12-12T00:00:01.000Z', type: 'compacted',
        payload: { message: '', replacement_history: [{ type: 'message', content: 'x'.repeat(historySize) }] },
    });
}

describe('Codex rollout compaction', () => {
    it('finds compacted records after an offset, with surrounding token counts, including very long lines', async () => {
        const dir = await tempDir();
        const file = path.join(dir, 'rollout.jsonl');
        const before = tokenCount(1) + '\n' + compacted() + '\n';
        await fs.writeFile(file, before);
        const offset = Buffer.byteLength(before);
        await fs.appendFile(file, [tokenCount(150_000), compacted(1_000_000), tokenCount(20_000), 'not json', ''].join('\n'));

        const scan = await scanCodexRolloutCompactions(file, offset);
        expect(scan.compactions).toEqual([
            { offset: offset + Buffer.byteLength(tokenCount(150_000)) + 1, tokensBefore: 150_000, tokensAfter: 20_000 },
        ]);
        expect(scan.firstTokens).toBe(150_000);
        expect(scan.lastTokens).toBe(20_000);
        expect(scan.endOffset).toBe((await fs.stat(file)).size);
    });

    it('leaves a partly written line for the next scan', async () => {
        const dir = await tempDir();
        const file = path.join(dir, 'rollout.jsonl');
        const line = compacted();
        await fs.writeFile(file, line.slice(0, 40));
        expect((await scanCodexRolloutCompactions(file, 0)).compactions).toEqual([]);
        await fs.appendFile(file, line.slice(40) + '\n');
        expect((await scanCodexRolloutCompactions(file, 0)).compactions).toHaveLength(1);
        expect(await scanCodexRolloutCompactions(path.join(dir, 'missing.jsonl'), 7)).toEqual({ compactions: [], endOffset: 7 });
    });

    it('watcher reports only this turn\'s compactions and fills tokens after on a later scan', async () => {
        const dir = await tempDir();
        const file = path.join(dir, 'rollout.jsonl');
        await fs.writeFile(file, compacted() + '\n' + tokenCount(90_000) + '\n');
        const events: ProviderCompactionEvent[] = [];
        const watcher = createCodexCompactionWatcher({ locate: async () => file, emit: e => events.push(e) });
        await watcher.begin(true);
        await fs.appendFile(file, compacted() + '\n');
        await watcher.scan();
        await fs.appendFile(file, tokenCount(12_000) + '\n');
        await watcher.scan();
        await watcher.scan();
        expect(events).toHaveLength(2);
        expect(events[0]).toMatchObject({ phase: 'completed', trigger: 'threshold', execution: 'blocking' });
        expect(events[0].tokensAfter).toBeUndefined();
        expect(events[1]).toMatchObject({ id: events[0].id, tokensAfter: 12_000 });
    });

    it('watcher reads a new thread\'s rollout from the start but skips a resumed thread it cannot find', async () => {
        const dir = await tempDir();
        const file = path.join(dir, 'rollout.jsonl');
        let found: string | undefined;
        const events: ProviderCompactionEvent[] = [];
        const fresh = createCodexCompactionWatcher({ locate: async () => found, emit: e => events.push(e) });
        await fresh.begin(false);
        await fs.writeFile(file, compacted() + '\n');
        found = file;
        await fresh.scan();
        expect(events).toHaveLength(1);

        const resumed = createCodexCompactionWatcher({ locate: async () => (events.length > 1 ? file : undefined), emit: e => events.push(e) });
        await resumed.begin(true);
        await resumed.scan();
        expect(events).toHaveLength(1);
    });
});

// ── Freehand ────────────────────────────────────────────────────────────────

describe('Freehand journal compaction', () => {
    const line = (fields: Record<string, unknown>) => JSON.stringify({ ts: 1, turn: 2, ...fields }) + '\n';

    it('parses compaction and compaction_failed records with stable ids', () => {
        const text = line({ kind: 'model_call', purpose: 'compaction', input_tokens: 5 })
            + line({ kind: 'compaction', tokens_before: 120_000, estimated_tokens_after: 9_000, reason: 'threshold' })
            + line({ kind: 'compaction_failed', error: 'the summary would not reduce the context' })
            + line({ kind: 'compaction', reason: 'overflow' }).slice(0, 10);
        const events = parseFreehandJournalCompactions(text);
        const firstOffset = Buffer.byteLength(line({ kind: 'model_call', purpose: 'compaction', input_tokens: 5 }));
        expect(events).toEqual([
            { id: `freehand-compaction-${firstOffset}`, phase: 'completed', trigger: 'threshold', execution: 'blocking', tokensBefore: 120_000, tokensAfter: 9_000 },
            expect.objectContaining({ phase: 'failed', trigger: 'other', error: 'the summary would not reduce the context' }),
        ]);
        expect(parseFreehandJournalCompactions(text + 'x')).toEqual(events);
    });

    it('reader returns only compactions journaled after the turn started', async () => {
        const home = await tempDir();
        const logDir = path.join(home, 'sessions', 'sess1', 'log');
        await fs.mkdir(logDir, { recursive: true });
        const journal = path.join(logDir, 'journal.jsonl');
        await fs.writeFile(journal, line({ kind: 'compaction', tokens_before: 1, reason: 'threshold' }));
        const reader = await createFreehandUsageReader('sess1', { home });
        expect(await reader!.compactions!()).toEqual([]);
        await fs.appendFile(journal, line({ kind: 'compaction', tokens_before: 2, estimated_tokens_after: 1, reason: 'overflow' }));
        expect(await reader!.compactions!()).toEqual([
            { id: 'freehand-compaction-0', phase: 'completed', trigger: 'overflow', execution: 'blocking', tokensBefore: 2, tokensAfter: 1 },
        ]);
    });
});
