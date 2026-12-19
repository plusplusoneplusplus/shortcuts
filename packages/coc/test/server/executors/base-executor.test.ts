/**
 * Verifies the streaming lifecycle, throttled flushing, tool event handling,
 * output persistence, and cancellation token management provided by BaseExecutor.
 *
 * Uses a concrete TestExecutor subclass to exercise the protected methods.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ProcessStore, AIProcess } from '@plusplusoneplusplus/forge';
import { BaseExecutor, type StreamingTurnState } from '../../../src/server/executors/base-executor';
import { createMockProcessStore } from '../helpers/mock-process-store';
import { BackgroundTasksRegistry } from '../../../src/server/streaming/background-tasks-registry';

// ============================================================================
// Concrete test subclass
// ============================================================================

/** Minimal concrete executor that exposes all protected members for testing. */
class TestExecutor extends BaseExecutor {
    // Expose protected members for white-box testing
    public getStreamingStatePublic(processId: string): StreamingTurnState {
        return this.getOrCreateStreamingState(processId);
    }
    public cleanupSessionPublic(processId: string): void {
        return this.cleanupSession(processId);
    }
    public getTurnWriteChainPublic(processId: string): Promise<void> {
        return this.sessions.getTurnWrite(processId).chain;
    }
    public setTurnWriteChainPublic(processId: string, chain: Promise<void>): void {
        this.sessions.getTurnWrite(processId).chain = chain;
    }
    public getPendingSuggestionsPublic(processId: string): string[] | undefined {
        return this.getPendingSuggestions(processId);
    }
    public appendTimelineItemPublic(processId: string, item: any): void {
        return this.appendTimelineItem(processId, item);
    }
    public checkThrottleAndFlushPublic(processId: string): void {
        return this.checkThrottleAndFlush(processId);
    }
    public async flushConversationTurnPublic(processId: string, streaming: boolean): Promise<void> {
        return this.flushConversationTurn(processId, streaming);
    }
    public async persistOutputPublic(processId: string, content: string, workspaceId?: string): Promise<void> {
        return this.persistOutput(processId, content, workspaceId);
    }
    public clearLiveStatusPublic(processId: string, force = false) { this.clearLiveStatus(processId, force); }
    public buildToolEventHandlerPublic(processId: string, computeTurnIndex: () => number) {
        return this.buildToolEventHandler(processId, computeTurnIndex);
    }
    public buildNestedToolEventHandlerPublic(processId: string) {
        return this.buildNestedToolEventHandler(processId);
    }
    public get cancelledTasksPublic(): Set<string> {
        return this.cancelledTasks;
    }
    public static get THROTTLE_TIME_MS_PUBLIC(): number {
        return BaseExecutor.THROTTLE_TIME_MS;
    }
    public static get THROTTLE_CHUNK_COUNT_PUBLIC(): number {
        return BaseExecutor.THROTTLE_CHUNK_COUNT;
    }
    public buildBackgroundTaskHandlerPublic(processId: string) {
        return this.buildBackgroundTaskHandler(processId);
    }
    public get backgroundTasksPublic() {
        return this.backgroundTasks;
    }
    public recordLlmToolApprovalPublic(processId: string, record: any): void {
        this.recordLlmToolApproval(processId, record);
    }
    public buildMidTurnTokenUsageHandlerPublic(processId: string) {
        return this.buildMidTurnTokenUsageHandler(processId);
    }
    public buildCompactionHandlerPublic(processId: string) {
        return this.buildCompactionHandler(processId);
    }
}

// ============================================================================
// Test helpers
// ============================================================================

function createTestProcess(id: string, turns: any[] = []): AIProcess {
    return {
        id,
        type: 'clarification',
        promptPreview: 'test',
        fullPrompt: 'test',
        status: 'running',
        startTime: new Date(),
        conversationTurns: turns,
    };
}

// ============================================================================
// Tests
// ============================================================================

describe('BaseExecutor', () => {
    let store: ReturnType<typeof createMockProcessStore>;
    let executor: TestExecutor;

    beforeEach(() => {
        store = createMockProcessStore();
        executor = new TestExecutor(store);
    });

    // ========================================================================
    // Session lifecycle
    // ========================================================================

    describe('session lifecycle', () => {
        it('creates a fresh session with empty state on first access', () => {
            const session = executor.getStreamingStatePublic('proc-1');
            expect(session.outputBuffer).toBe('');
            expect(session.timelineBuffer).toEqual([]);
            expect(session.throttleState.chunksSinceLastFlush).toBe(0);
            expect(executor.getPendingSuggestionsPublic('proc-1')).toBeUndefined();
        });

        it('returns the same streaming state object on subsequent calls', () => {
            const a = executor.getStreamingStatePublic('proc-1');
            const b = executor.getStreamingStatePublic('proc-1');
            expect(a).toBe(b);
        });

        it('creates independent sessions for different process IDs', () => {
            const a = executor.getStreamingStatePublic('proc-a');
            const b = executor.getStreamingStatePublic('proc-b');
            a.outputBuffer = 'hello';
            expect(b.outputBuffer).toBe('');
        });

        it('cleanupSession removes the session', () => {
            executor.getStreamingStatePublic('proc-del');
            executor.cleanupSessionPublic('proc-del');
            // After cleanup a new fresh session is created
            const fresh = executor.getStreamingStatePublic('proc-del');
            expect(fresh.outputBuffer).toBe('');
        });

        it('cleanupSession on unknown ID is a no-op', () => {
            expect(() => executor.cleanupSessionPublic('does-not-exist')).not.toThrow();
        });

    });

    // ========================================================================
    // Timeline buffering
    // ========================================================================

    describe('appendTimelineItem', () => {
        it('appends a non-content item to the buffer', () => {
            executor.appendTimelineItemPublic('proc-1', { type: 'tool-start', timestamp: new Date(), toolCall: { id: 't1', name: 'read_file', status: 'running', startTime: new Date(), args: {} } });
            const session = executor.getStreamingStatePublic('proc-1');
            expect(session.timelineBuffer).toHaveLength(1);
            expect(session.timelineBuffer[0].type).toBe('tool-start');
        });

        it('merges consecutive content items', () => {
            executor.appendTimelineItemPublic('proc-1', { type: 'content', timestamp: new Date(), content: 'Hello ' });
            executor.appendTimelineItemPublic('proc-1', { type: 'content', timestamp: new Date(), content: 'World' });
            const session = executor.getStreamingStatePublic('proc-1');
            expect(session.timelineBuffer).toHaveLength(1);
            expect(session.timelineBuffer[0].content).toBe('Hello World');
        });

        it('does not merge content items separated by a tool event', () => {
            executor.appendTimelineItemPublic('proc-1', { type: 'content', timestamp: new Date(), content: 'A' });
            executor.appendTimelineItemPublic('proc-1', { type: 'tool-start', timestamp: new Date(), toolCall: { id: 't1', name: 'tool', status: 'running', startTime: new Date(), args: {} } });
            executor.appendTimelineItemPublic('proc-1', { type: 'content', timestamp: new Date(), content: 'B' });
            const session = executor.getStreamingStatePublic('proc-1');
            expect(session.timelineBuffer).toHaveLength(3);
        });
    });

    // ========================================================================
    // Throttled flushing
    // ========================================================================

    describe('checkThrottleAndFlush', () => {
        it('increments chunksSinceLastFlush on each call', () => {
            // Initialize lastFlushTime to now so time-based flush doesn't fire
            const session = executor.getStreamingStatePublic('proc-t');
            session.throttleState.lastFlushTime = Date.now();
            executor.checkThrottleAndFlushPublic('proc-t');
            executor.checkThrottleAndFlushPublic('proc-t');
            // No flush yet (below threshold)
            expect(session.throttleState.chunksSinceLastFlush).toBe(2);
        });

        it('resets counter and triggers flush after THROTTLE_CHUNK_COUNT chunks', async () => {
            const processId = 'proc-throttle';
            const proc = createTestProcess(processId);
            await store.addProcess(proc);
            const session = executor.getStreamingStatePublic(processId);
            session.outputBuffer = 'data';
            // Prevent time-based flush from firing during count-based test
            session.throttleState.lastFlushTime = Date.now();

            const count = TestExecutor.THROTTLE_CHUNK_COUNT_PUBLIC;
            // Send count - 1 chunks (no flush yet)
            for (let i = 0; i < count - 1; i++) {
                executor.checkThrottleAndFlushPublic(processId);
            }
            const beforeFlush = executor.getStreamingStatePublic(processId).throttleState.chunksSinceLastFlush;
            expect(beforeFlush).toBe(count - 1);

            // One more chunk triggers flush
            executor.checkThrottleAndFlushPublic(processId);
            const afterFlush = executor.getStreamingStatePublic(processId).throttleState.chunksSinceLastFlush;
            expect(afterFlush).toBe(0);
        });

        it('resets counter and triggers flush when time threshold is exceeded', () => {
            const processId = 'proc-time';
            const session = executor.getStreamingStatePublic(processId);
            // Set lastFlushTime far in the past
            session.throttleState.lastFlushTime = Date.now() - TestExecutor.THROTTLE_TIME_MS_PUBLIC - 1000;
            session.throttleState.chunksSinceLastFlush = 1;

            executor.checkThrottleAndFlushPublic(processId);

            expect(session.throttleState.chunksSinceLastFlush).toBe(0);
        });
    });

    // ========================================================================
    // flushConversationTurn
    // ========================================================================

    describe('flushConversationTurn', () => {
        it('does nothing when session has no buffer and no timeline', async () => {
            // No session created — flush should be a no-op
            await executor.flushConversationTurnPublic('proc-empty', true);
            expect(store.updateProcess).not.toHaveBeenCalled();
        });

        it('appends a streaming assistant turn to existing turns', async () => {
            const processId = 'proc-flush-1';
            const proc = createTestProcess(processId, [
                { role: 'user', content: 'hi', timestamp: new Date(), turnIndex: 0, timeline: [] },
            ]);
            await store.addProcess(proc);

            const session = executor.getStreamingStatePublic(processId);
            session.outputBuffer = 'partial response';

            await executor.flushConversationTurnPublic(processId, true);

            const updated = store.processes.get(processId);
            expect(updated?.conversationTurns).toHaveLength(2);
            const last = updated!.conversationTurns![1];
            expect(last.role).toBe('assistant');
            expect(last.content).toBe('partial response');
            expect(last.streaming).toBe(true);
        });

        it('updates existing streaming turn in-place rather than appending', async () => {
            const processId = 'proc-flush-2';
            const proc = createTestProcess(processId, [
                { role: 'user', content: 'hi', timestamp: new Date(), turnIndex: 0, timeline: [] },
                { role: 'assistant', content: 'partial', timestamp: new Date(), turnIndex: 1, timeline: [], streaming: true },
            ]);
            await store.addProcess(proc);

            const session = executor.getStreamingStatePublic(processId);
            session.outputBuffer = 'updated partial';

            await executor.flushConversationTurnPublic(processId, true);

            const updated = store.processes.get(processId);
            expect(updated?.conversationTurns).toHaveLength(2);
            expect(updated!.conversationTurns![1].content).toBe('updated partial');
        });

        it('finds streaming assistant turn even when user message was appended after it (race regression)', async () => {
            const processId = 'proc-flush-race';
            // Simulate: AI streaming at index 3, then user sends follow-up at index 4
            const proc = createTestProcess(processId, [
                { role: 'user', content: 'q1', timestamp: new Date(), turnIndex: 0, timeline: [] },
                { role: 'assistant', content: 'a1', timestamp: new Date(), turnIndex: 1, timeline: [] },
                { role: 'user', content: 'q2', timestamp: new Date(), turnIndex: 2, timeline: [] },
                { role: 'assistant', content: 'partial...', timestamp: new Date(), turnIndex: 3, timeline: [], streaming: true },
                { role: 'user', content: 'q3', timestamp: new Date(), turnIndex: 4, timeline: [] },
            ]);
            await store.addProcess(proc);

            const session = executor.getStreamingStatePublic(processId);
            session.outputBuffer = 'updated streaming content';

            await executor.flushConversationTurnPublic(processId, true);

            const updated = store.processes.get(processId);
            // Must still be 5 turns — no duplicate appended
            expect(updated?.conversationTurns).toHaveLength(5);
            // The streaming turn at index 3 should be updated in-place
            expect(updated!.conversationTurns![3].content).toBe('updated streaming content');
            expect(updated!.conversationTurns![3].streaming).toBe(true);
            // User turn at index 4 is untouched
            expect(updated!.conversationTurns![4].content).toBe('q3');
            expect(updated!.conversationTurns![4].role).toBe('user');
        });

        it('is a no-op when process does not exist in store', async () => {
            const session = executor.getStreamingStatePublic('proc-missing');
            session.outputBuffer = 'data';

            await executor.flushConversationTurnPublic('proc-missing', true);
            expect(store.updateProcess).not.toHaveBeenCalled();
        });
    });

    // ========================================================================
    // persistOutput
    // ========================================================================

    describe('persistOutput', () => {
        it('is a no-op when dataDir is not set', async () => {
            const executorNoDir = new TestExecutor(store); // dataDir = undefined
            await executorNoDir.persistOutputPublic('proc-1', 'some content');
            expect(store.updateProcess).not.toHaveBeenCalled();
        });

        it('is a no-op when content is empty', async () => {
            const executorWithDir = new TestExecutor(store, '/tmp/test-data');
            await executorWithDir.persistOutputPublic('proc-1', '');
            expect(store.updateProcess).not.toHaveBeenCalled();
        });
    });

    // ========================================================================
    // Tool event handling
    // ========================================================================

    describe('buildToolEventHandler', () => {
        it('appends tool-start event to timeline buffer', () => {
            const handler = executor.buildToolEventHandlerPublic('proc-tool', () => 0);
            handler({
                type: 'tool-start',
                toolCallId: 'tc1',
                toolName: 'read_file',
                parameters: { path: '/foo' },
            } as any);

            const session = executor.getStreamingStatePublic('proc-tool');
            expect(session.timelineBuffer).toHaveLength(1);
            expect(session.timelineBuffer[0].type).toBe('tool-start');
        });

        it('appends tool-complete event to timeline buffer', () => {
            const handler = executor.buildToolEventHandlerPublic('proc-tool-c', () => 0);
            handler({
                type: 'tool-complete',
                toolCallId: 'tc2',
                toolName: 'write_file',
                parameters: {},
                result: 'ok',
            } as any);

            const session = executor.getStreamingStatePublic('proc-tool-c');
            expect(session.timelineBuffer[0].type).toBe('tool-complete');
        });

        it('emits process event via store for tool-start', () => {
            const handler = executor.buildToolEventHandlerPublic('proc-emit', () => 0);
            handler({
                type: 'tool-start',
                toolCallId: 'tc3',
                toolName: 'some_tool',
                parameters: {},
            } as any);

            expect(store.emitProcessEvent).toHaveBeenCalledWith('proc-emit', expect.objectContaining({
                type: 'tool-start',
                toolName: 'some_tool',
            }));
        });

        it('captures suggest_follow_ups result as pendingSuggestions', () => {
            const handler = executor.buildToolEventHandlerPublic('proc-sugg', () => 2);
            handler({
                type: 'tool-complete',
                toolCallId: 'tc4',
                toolName: 'suggest_follow_ups',
                result: JSON.stringify({ suggestions: ['Do X', 'Do Y', 'Do Z'] }),
            } as any);

            expect(executor.getPendingSuggestionsPublic('proc-sugg')).toEqual(['Do X', 'Do Y', 'Do Z']);
            expect(store.emitProcessEvent).toHaveBeenCalledWith('proc-sugg', expect.objectContaining({
                type: 'suggestions',
                suggestions: ['Do X', 'Do Y', 'Do Z'],
                turnIndex: 2,
            }));
        });

        it('updates the running tool snapshot in place on tool-progress', () => {
            const handler = executor.buildToolEventHandlerPublic('proc-progress', () => 0);
            handler({ type: 'tool-start', toolCallId: 'tc-p', toolName: 'read_batch', parameters: { paths: ['/a'] } } as any);
            handler({ type: 'tool-progress', toolCallId: 'tc-p', toolName: 'read_batch', progressMessage: 'Reading 28 files…' } as any);

            const session = executor.getStreamingStatePublic('proc-progress');
            // No extra timeline row — the existing running snapshot is mutated.
            expect(session.timelineBuffer).toHaveLength(1);
            expect(session.timelineBuffer[0].toolCall?.progressMessage).toBe('Reading 28 files…');
            expect(store.emitProcessEvent).toHaveBeenCalledWith('proc-progress', expect.objectContaining({
                type: 'tool-progress',
                toolCallId: 'tc-p',
                toolName: 'read_batch',
                progressMessage: 'Reading 28 files…',
            }));
        });

        it('keeps only the latest progress message on the snapshot', () => {
            const handler = executor.buildToolEventHandlerPublic('proc-progress-2', () => 0);
            handler({ type: 'tool-start', toolCallId: 'tc-p', toolName: 'read_batch', parameters: {} } as any);
            handler({ type: 'tool-progress', toolCallId: 'tc-p', progressMessage: 'Reading 2 files…' } as any);
            handler({ type: 'tool-progress', toolCallId: 'tc-p', progressMessage: 'Reading 28 files…' } as any);

            const session = executor.getStreamingStatePublic('proc-progress-2');
            expect(session.timelineBuffer).toHaveLength(1);
            expect(session.timelineBuffer[0].toolCall?.progressMessage).toBe('Reading 28 files…');
        });

        it('persists the latest progress message on a forced streaming flush', async () => {
            const processId = 'proc-progress-flush';
            await store.addProcess(createTestProcess(processId, [
                { role: 'user', content: 'hi', timestamp: new Date(), turnIndex: 0, timeline: [] },
            ]));
            const handler = executor.buildToolEventHandlerPublic(processId, () => 0);
            handler({ type: 'tool-start', toolCallId: 'tc-p', toolName: 'read_batch', parameters: {} } as any);
            handler({ type: 'tool-progress', toolCallId: 'tc-p', progressMessage: 'Reading 28 files…' } as any);

            await executor.flushConversationTurnPublic(processId, true);

            const turn = store.processes.get(processId)!.conversationTurns!.at(-1)!;
            expect(turn.timeline![0].toolCall!.progressMessage).toBe('Reading 28 files…');
        });

        it('drops progress for an unknown call and for a settled one', () => {
            const handler = executor.buildToolEventHandlerPublic('proc-progress-late', () => 0);
            handler({ type: 'tool-start', toolCallId: 'tc-p', toolName: 'read_batch', parameters: {} } as any);
            handler({ type: 'tool-complete', toolCallId: 'tc-p', toolName: 'read_batch', result: 'done' } as any);
            handler({ type: 'tool-progress', toolCallId: 'tc-p', progressMessage: 'Reading 28 files…' } as any);
            handler({ type: 'tool-progress', toolCallId: 'ghost', progressMessage: 'Reading 28 files…' } as any);
            handler({ type: 'tool-progress', toolCallId: 'tc-p', progressMessage: '   ' } as any);

            const session = executor.getStreamingStatePublic('proc-progress-late');
            expect(session.timelineBuffer).toHaveLength(2);
            expect(session.timelineBuffer.some(i => i.toolCall?.progressMessage)).toBe(false);
            expect(store.emitProcessEvent).not.toHaveBeenCalledWith('proc-progress-late', expect.objectContaining({
                type: 'tool-progress',
            }));
        });

        it('tracks two concurrent calls independently by id', () => {
            const handler = executor.buildToolEventHandlerPublic('proc-progress-multi', () => 0);
            handler({ type: 'tool-start', toolCallId: 'a', toolName: 'read_batch', parameters: {} } as any);
            handler({ type: 'tool-start', toolCallId: 'b', toolName: 'bash', parameters: {} } as any);
            handler({ type: 'tool-progress', toolCallId: 'a', progressMessage: 'Reading 4 files…' } as any);
            handler({ type: 'tool-progress', toolCallId: 'b', progressMessage: 'Compiling…' } as any);

            const buffer = executor.getStreamingStatePublic('proc-progress-multi').timelineBuffer;
            expect(buffer).toHaveLength(2);
            expect(buffer[0].toolCall?.progressMessage).toBe('Reading 4 files…');
            expect(buffer[1].toolCall?.progressMessage).toBe('Compiling…');
        });

        describe('run_tool_script nested events', () => {
            const parents = (processId: string) => executor.getStreamingStatePublic(processId).timelineBuffer
                .map(i => [i.toolCall?.id, i.toolCall?.parentToolCallId]);

            it('keeps a parent id that is already on the timeline (Copilot)', () => {
                const outer = executor.buildToolEventHandlerPublic('proc-nest', () => 0);
                const nested = executor.buildNestedToolEventHandlerPublic('proc-nest');
                outer({ type: 'tool-start', toolCallId: 'script', toolName: 'run_tool_script', parameters: {} } as any);
                nested({ type: 'tool-start', toolCallId: 'inner', toolName: 'read_canvas', parentToolCallId: 'script', parameters: {} } as any);
                expect(parents('proc-nest')).toEqual([['script', undefined], ['inner', 'script']]);
            });

            it('maps a bridge-minted parent id to the running script row, once per script', () => {
                const outer = executor.buildToolEventHandlerPublic('proc-nest-mcp', () => 0);
                const nested = executor.buildNestedToolEventHandlerPublic('proc-nest-mcp');
                outer({ type: 'tool-start', toolCallId: 'done-script', toolName: 'mcp__coc_llm_tools__run_tool_script', parameters: {} } as any);
                outer({ type: 'tool-complete', toolCallId: 'done-script', toolName: 'mcp__coc_llm_tools__run_tool_script', result: '{}' } as any);
                outer({ type: 'tool-start', toolCallId: 'provider-id', toolName: 'mcp__coc_llm_tools__run_tool_script', parameters: {} } as any);
                nested({ type: 'tool-start', toolCallId: 'inner', toolName: 'read_canvas', parentToolCallId: 'bridge-uuid', parameters: {} } as any);
                // A nested script's own id is on the timeline and is kept as-is.
                nested({ type: 'tool-start', toolCallId: 'deep', toolName: 'read_canvas', parentToolCallId: 'inner', parameters: {} } as any);
                nested({ type: 'tool-complete', toolCallId: 'inner', toolName: 'read_canvas', parentToolCallId: 'bridge-uuid', result: 'ok' } as any);
                expect(parents('proc-nest-mcp').slice(3)).toEqual([
                    ['inner', 'provider-id'], ['deep', 'inner'], ['inner', 'provider-id'],
                ]);
                expect(store.emitProcessEvent).toHaveBeenCalledWith('proc-nest-mcp', expect.objectContaining({
                    type: 'tool-complete', toolCallId: 'inner', parentToolCallId: 'provider-id',
                }));
            });
        });

        describe('LLM tool approval outcome', () => {
            it('stamps the outcome on the running row, the terminal row, and its event', () => {
                const handler = executor.buildToolEventHandlerPublic('proc-appr', () => 0);
                handler({ type: 'tool-start', toolCallId: 'tc-a', toolName: 'send_to_conversation', parameters: {} } as any);
                executor.recordLlmToolApprovalPublic('proc-appr', { toolName: 'send_to_conversation', toolCallId: 'tc-a', outcome: 'deny' });
                handler({ type: 'tool-failed', toolCallId: 'tc-a', toolName: 'send_to_conversation', error: 'User denied this tool call.' } as any);

                const buffer = executor.getStreamingStatePublic('proc-appr').timelineBuffer;
                expect(buffer.map(i => i.toolCall?.approvalOutcome)).toEqual(['deny', 'deny']);
                expect(store.emitProcessEvent).toHaveBeenCalledWith('proc-appr', expect.objectContaining({
                    type: 'tool-failed',
                    toolCallId: 'tc-a',
                    approvalOutcome: 'deny',
                }));
            });

            it('falls back to the running row by tool name when the bridge mints its own id', () => {
                const handler = executor.buildToolEventHandlerPublic('proc-appr-mcp', () => 0);
                handler({ type: 'tool-start', toolCallId: 'old', toolName: 'mcp__coc_llm_tools__send_to_conversation', parameters: {} } as any);
                handler({ type: 'tool-complete', toolCallId: 'old', toolName: 'mcp__coc_llm_tools__send_to_conversation', result: 'ok' } as any);
                handler({ type: 'tool-start', toolCallId: 'other', toolName: 'bash', parameters: {} } as any);
                handler({ type: 'tool-start', toolCallId: 'provider-id', toolName: 'mcp__coc_llm_tools__send_to_conversation', parameters: {} } as any);
                executor.recordLlmToolApprovalPublic('proc-appr-mcp', { toolName: 'send_to_conversation', toolCallId: 'bridge-uuid', outcome: 'approve-session' });
                handler({ type: 'tool-complete', toolCallId: 'provider-id', toolName: 'mcp__coc_llm_tools__send_to_conversation', result: 'ok' } as any);

                const buffer = executor.getStreamingStatePublic('proc-appr-mcp').timelineBuffer;
                const outcomes = buffer.map(i => [i.toolCall?.id, i.type, i.toolCall?.approvalOutcome]);
                expect(outcomes).toEqual([
                    ['old', 'tool-start', undefined],
                    ['old', 'tool-complete', undefined],
                    ['other', 'tool-start', undefined],
                    ['provider-id', 'tool-start', 'approve-session'],
                    ['provider-id', 'tool-complete', 'approve-session'],
                ]);
            });

            it('adds no approval field when the gate did not run', () => {
                const handler = executor.buildToolEventHandlerPublic('proc-appr-none', () => 0);
                handler({ type: 'tool-start', toolCallId: 'tc-n', toolName: 'send_to_conversation', parameters: {} } as any);
                handler({ type: 'tool-complete', toolCallId: 'tc-n', toolName: 'send_to_conversation', result: 'ok' } as any);

                const buffer = executor.getStreamingStatePublic('proc-appr-none').timelineBuffer;
                expect(buffer.every(i => !('approvalOutcome' in (i.toolCall ?? {})))).toBe(true);
                const completeEvent = (store.emitProcessEvent as any).mock.calls
                    .find(([id, e]: [string, any]) => id === 'proc-appr-none' && e.type === 'tool-complete')[1];
                expect('approvalOutcome' in completeEvent).toBe(false);
            });

            it('persists the outcome through a streaming flush', async () => {
                const processId = 'proc-appr-flush';
                await store.addProcess(createTestProcess(processId, [
                    { role: 'user', content: 'hi', timestamp: new Date(), turnIndex: 0, timeline: [] },
                ]));
                const handler = executor.buildToolEventHandlerPublic(processId, () => 0);
                handler({ type: 'tool-start', toolCallId: 'tc-f', toolName: 'send_to_conversation', parameters: {} } as any);
                executor.recordLlmToolApprovalPublic(processId, { toolName: 'send_to_conversation', toolCallId: 'tc-f', outcome: 'auto-allowed' });

                await executor.flushConversationTurnPublic(processId, true);

                const turn = store.processes.get(processId)!.conversationTurns!.at(-1)!;
                expect(turn.timeline![0].toolCall!.approvalOutcome).toBe('auto-allowed');
            });
        });

        describe('live status', () => {
            const liveStatus = (id: string) => (store.processes.get(id)!.metadata as any)?.liveStatus?.text;

            it('sets the live status from report_intent', async () => {
                store.processes.set('proc-intent', createTestProcess('proc-intent'));
                const handler = executor.buildToolEventHandlerPublic('proc-intent', () => 0);
                handler({ type: 'tool-start', toolCallId: 'i1', toolName: 'report_intent', parameters: { intent: ' Reading the logs ' } });
                await vi.waitFor(() => expect(liveStatus('proc-intent')).toBe('Reading the logs'));
            });

            it('sets the live status to the current step of the latest todo list', async () => {
                store.processes.set('proc-todo', createTestProcess('proc-todo', [{
                    role: 'assistant', content: '', timestamp: new Date(), turnIndex: 0,
                    timeline: [{ type: 'tool-complete', timestamp: new Date(), toolCall: { id: 'c1', name: 'TaskCreate', status: 'completed', startTime: new Date(), args: { subject: 'Fix it', activeForm: 'Fixing it' }, result: 'Task #1 created successfully: Fix it' } }],
                }]));
                const handler = executor.buildToolEventHandlerPublic('proc-todo', () => 1);
                handler({ type: 'tool-start', toolCallId: 'u1', toolName: 'TaskUpdate', parameters: { taskId: '1', status: 'in_progress' } });
                handler({ type: 'tool-complete', toolCallId: 'u1', toolName: 'TaskUpdate', parameters: { taskId: '1', status: 'in_progress' }, result: 'Updated' });
                await vi.waitFor(() => expect(liveStatus('proc-todo')).toBe('Fixing it'));
                expect((store.processes.get('proc-todo')!.metadata as any).liveStatus.at).toEqual(expect.any(String));
            });

            it('keeps a call\'s start arguments when its completion carries none (Copilot)', async () => {
                store.processes.set('proc-copilot', createTestProcess('proc-copilot'));
                const handler = executor.buildToolEventHandlerPublic('proc-copilot', () => 0);
                const todos = [{ id: 'a', title: 'Choose a theme', status: 'done' }, { id: 'b', title: 'Draft the lines', status: 'in_progress' }];
                handler({ type: 'tool-start', toolCallId: 's1', toolName: 'update_todos', parameters: { todos } });
                handler({ type: 'tool-complete', toolCallId: 's1', toolName: 'update_todos', result: '' });
                const buffer = executor.getStreamingStatePublic('proc-copilot').timelineBuffer;
                expect(buffer.map(i => [i.type, i.toolCall?.args])).toEqual([['tool-start', { todos }], ['tool-complete', { todos }]]);
                await vi.waitFor(() => expect(liveStatus('proc-copilot')).toBe('Draft the lines'));
            });

            it('shows the latest tool activity when the provider reports no intent (Copilot GPT regression)', async () => {
                store.processes.set('proc-act', createTestProcess('proc-act'));
                const handler = executor.buildToolEventHandlerPublic('proc-act', () => 0);
                handler({ type: 'tool-start', toolCallId: 'b1', toolName: 'bash', parameters: { command: 'npm run build', description: 'Run the native build (debug) in the background; heavy.' } });
                await vi.waitFor(() => expect(liveStatus('proc-act')).toBe('Running: Run the native build (debug) in the background; heavy'));
                expect((store.processes.get('proc-act')!.metadata as any).liveStatus.source).toBe('activity');
                handler({ type: 'tool-start', toolCallId: 'v1', toolName: 'view', parameters: { path: 'src/a.ts' } });
                await vi.waitFor(() => expect(liveStatus('proc-act')).toBe('Reading a.ts'));
                // A subagent's inner calls do not move the parent's line.
                handler({ type: 'tool-start', toolCallId: 'n1', toolName: 'view', parentToolCallId: 'v1', parameters: { path: 'src/b.ts' } });
                await new Promise(resolve => setTimeout(resolve, 10));
                expect(liveStatus('proc-act')).toBe('Reading a.ts');
            });

            it('never lets tool activity replace an intent, while an intent replaces tool activity', async () => {
                store.processes.set('proc-mix', createTestProcess('proc-mix'));
                const handler = executor.buildToolEventHandlerPublic('proc-mix', () => 0);
                handler({ type: 'tool-start', toolCallId: 'g1', toolName: 'grep', parameters: { pattern: 'x' } });
                await vi.waitFor(() => expect(liveStatus('proc-mix')).toBe('Searching: x'));
                handler({ type: 'tool-start', toolCallId: 'i1', toolName: 'report_intent', parameters: { intent: 'Fixing the store' } });
                await vi.waitFor(() => expect(liveStatus('proc-mix')).toBe('Fixing the store'));
                expect((store.processes.get('proc-mix')!.metadata as any).liveStatus.source).toBeUndefined();
                handler({ type: 'tool-start', toolCallId: 'b1', toolName: 'bash', parameters: { command: 'npm test' } });
                await new Promise(resolve => setTimeout(resolve, 10));
                expect(liveStatus('proc-mix')).toBe('Fixing the store');
            });

            it('coalesces a burst of tool calls into writes of the newest one', async () => {
                store.processes.set('proc-burst', createTestProcess('proc-burst'));
                const update = vi.spyOn(store, 'updateProcess');
                const handler = executor.buildToolEventHandlerPublic('proc-burst', () => 0);
                for (let i = 0; i < 20; i++) handler({ type: 'tool-start', toolCallId: `r${i}`, toolName: 'view', parameters: { path: `f${i}.ts` } });
                await vi.waitFor(() => expect(liveStatus('proc-burst')).toBe('Reading f19.ts'));
                const writes = update.mock.calls.filter(([id, u]) => id === 'proc-burst' && (u as any).metadata?.liveStatus);
                expect(writes.length).toBeLessThanOrEqual(2);
                update.mockRestore();
            });

            it('clears any status line at turn end and, forced, at turn start', async () => {
                store.processes.set('proc-clear', createTestProcess('proc-clear'));
                const handler = executor.buildToolEventHandlerPublic('proc-clear', () => 0);
                handler({ type: 'tool-start', toolCallId: 'i1', toolName: 'report_intent', parameters: { intent: 'Reading the logs' } });
                await vi.waitFor(() => expect(liveStatus('proc-clear')).toBe('Reading the logs'));
                executor.clearLiveStatusPublic('proc-clear');
                await vi.waitFor(() => expect(liveStatus('proc-clear')).toBeUndefined());
                expect((store.processes.get('proc-clear')!.metadata as any).type).toBeDefined();

                // A line left by a server restart is only cleared by a forced clear (turn start).
                const stale = createTestProcess('proc-stale');
                stale.metadata = { ...(stale.metadata ?? {}), type: 'chat', liveStatus: { text: 'Old intent', at: new Date().toISOString() } } as any;
                store.processes.set('proc-stale', stale);
                executor.clearLiveStatusPublic('proc-stale');
                await new Promise(resolve => setTimeout(resolve, 10));
                expect(liveStatus('proc-stale')).toBe('Old intent');
                executor.clearLiveStatusPublic('proc-stale', true);
                await vi.waitFor(() => expect(liveStatus('proc-stale')).toBeUndefined());
            });

            it('leaves the live status alone for other tools', async () => {
                store.processes.set('proc-other', createTestProcess('proc-other'));
                const handler = executor.buildToolEventHandlerPublic('proc-other', () => 0);
                handler({ type: 'tool-complete', toolCallId: 'v1', toolName: 'view', parameters: { path: 'a' }, result: 'x' });
                await new Promise(resolve => setTimeout(resolve, 10));
                expect(liveStatus('proc-other')).toBeUndefined();
            });
        });

        it('ignores malformed suggest_follow_ups result without throwing', () => {
            const handler = executor.buildToolEventHandlerPublic('proc-malform', () => 0);
            expect(() => handler({
                type: 'tool-complete',
                toolCallId: 'tc5',
                toolName: 'suggest_follow_ups',
                result: 'not-valid-json{{{',
            } as any)).not.toThrow();
        });
    });

    // ========================================================================
    // Cancellation tokens
    // ========================================================================

    describe('cancelledTasks', () => {
        it('starts empty', () => {
            expect(executor.cancelledTasksPublic.size).toBe(0);
        });

        it('is an isolated Set per executor instance', () => {
            const other = new TestExecutor(store);
            executor.cancelledTasksPublic.add('task-1');
            expect(other.cancelledTasksPublic.size).toBe(0);
        });
    });

    // ========================================================================
    // Static constants
    // ========================================================================

    describe('static constants', () => {
        it('THROTTLE_TIME_MS is a positive number', () => {
            expect(TestExecutor.THROTTLE_TIME_MS_PUBLIC).toBeGreaterThan(0);
        });

        it('THROTTLE_CHUNK_COUNT is a positive number', () => {
            expect(TestExecutor.THROTTLE_CHUNK_COUNT_PUBLIC).toBeGreaterThan(0);
        });
    });

    // ========================================================================
    // Background task handler
    // ========================================================================

    describe('buildCompactionHandler', () => {
        it('keeps one timeline item per compaction, updated in place, and relays each change', () => {
            const handler = executor.buildCompactionHandlerPublic('proc-c');
            executor.appendTimelineItemPublic('proc-c', { type: 'content', timestamp: new Date(), content: 'working' });
            handler({ id: 'a1', phase: 'started', trigger: 'threshold', execution: 'background', tokensBefore: 160000 });
            handler({ id: 'a1', phase: 'completed', trigger: 'threshold', tokensAfter: 40000 });

            const timeline = executor.getStreamingStatePublic('proc-c').timelineBuffer;
            expect(timeline.map(item => item.type)).toEqual(['content', 'compaction']);
            expect(timeline[1].compaction).toEqual({
                id: 'a1', phase: 'completed', trigger: 'threshold', execution: 'background', tokensBefore: 160000, tokensAfter: 40000,
            });
            expect(store.emitProcessEvent).toHaveBeenLastCalledWith('proc-c', {
                type: 'compaction',
                compaction: timeline[1].compaction,
            });
        });

        it('adds a separate item for a second compaction', () => {
            const handler = executor.buildCompactionHandlerPublic('proc-c2');
            handler({ id: 'a1', phase: 'completed', trigger: 'threshold' });
            handler({ id: 'a2', phase: 'failed', trigger: 'overflow', error: 'nope' });
            const timeline = executor.getStreamingStatePublic('proc-c2').timelineBuffer;
            expect(timeline.map(item => item.compaction?.id)).toEqual(['a1', 'a2']);
        });
    });

    describe('buildBackgroundTaskHandler', () => {
        it('emits background-tasks ProcessOutputEvent with correct fields', () => {
            const handler = executor.buildBackgroundTaskHandlerPublic('proc-bg');
            handler({
                backgroundAgents: [{ id: 'a1', description: 'research' }],
                backgroundShells: [{ id: 's1', description: 'npm test' }],
                backgroundTotalActive: 2,
                backgroundWaitingForDrain: true,
            });

            expect(store.emitProcessEvent).toHaveBeenCalledWith('proc-bg', {
                type: 'background-tasks',
                backgroundAgents: [{ id: 'a1', description: 'research' }],
                backgroundShells: [{ id: 's1', description: 'npm test' }],
                backgroundTotalActive: 2,
                backgroundWaitingForDrain: true,
            });
        });

        it('emits background-tasks with zero active when tasks drain', () => {
            const handler = executor.buildBackgroundTaskHandlerPublic('proc-bg2');
            handler({
                backgroundAgents: [],
                backgroundShells: [],
                backgroundTotalActive: 0,
                backgroundWaitingForDrain: false,
            });

            expect(store.emitProcessEvent).toHaveBeenCalledWith('proc-bg2', {
                type: 'background-tasks',
                backgroundAgents: [],
                backgroundShells: [],
                backgroundTotalActive: 0,
                backgroundWaitingForDrain: false,
            });
        });

        it('does not throw when store.emitProcessEvent throws', () => {
            store.emitProcessEvent = vi.fn(() => { throw new Error('store crash'); });
            const handler = executor.buildBackgroundTaskHandlerPublic('proc-bg3');
            expect(() => handler({
                backgroundAgents: [],
                backgroundShells: [],
                backgroundTotalActive: 0,
                backgroundWaitingForDrain: false,
            })).not.toThrow();
        });

        // Regression: the snapshot must also be recorded, or a stream that
        // connects after the task registered never learns the turn is parked.
        it('records the snapshot into the registry as well as emitting', () => {
            const registry = new BackgroundTasksRegistry();
            const injected = new TestExecutor(store, undefined, registry);
            const info = {
                backgroundAgents: [],
                backgroundShells: [{ id: 's1', description: 'npm test' }],
                backgroundTotalActive: 1,
                backgroundWaitingForDrain: true,
            };

            injected.buildBackgroundTaskHandlerPublic('proc-bg4')(info);

            expect(registry.get('proc-bg4')).toEqual(info);
            expect(store.emitProcessEvent).toHaveBeenCalledWith('proc-bg4', {
                type: 'background-tasks',
                ...info,
            });
        });

        it('leaves no registry entry once the tasks drain', () => {
            const registry = new BackgroundTasksRegistry();
            const injected = new TestExecutor(store, undefined, registry);
            const handler = injected.buildBackgroundTaskHandlerPublic('proc-bg5');

            handler({
                backgroundAgents: [],
                backgroundShells: [{ id: 's1' }],
                backgroundTotalActive: 1,
                backgroundWaitingForDrain: true,
            });
            handler({
                backgroundAgents: [],
                backgroundShells: [],
                backgroundTotalActive: 0,
                backgroundWaitingForDrain: false,
            });

            expect(registry.get('proc-bg5')).toBeUndefined();
        });

        it('does not propagate a registry failure into the SDK callback', () => {
            const registry = new BackgroundTasksRegistry();
            registry.record = vi.fn(() => { throw new Error('registry crash'); });
            const injected = new TestExecutor(store, undefined, registry);

            expect(() => injected.buildBackgroundTaskHandlerPublic('proc-bg6')({
                backgroundAgents: [],
                backgroundShells: [],
                backgroundTotalActive: 1,
                backgroundWaitingForDrain: true,
            })).not.toThrow();
        });

        it('defaults to the shared registry when none is injected', () => {
            expect(executor.backgroundTasksPublic).toBeInstanceOf(BackgroundTasksRegistry);
        });
    });

    // ========================================================================
    // Mid-turn token usage handler (AC-05)
    // ========================================================================

    describe('buildMidTurnTokenUsageHandler', () => {
        it('emits the existing token-usage event with the session-level fields', () => {
            const handler = executor.buildMidTurnTokenUsageHandlerPublic('proc-tu');
            handler({
                tokenLimit: 200_000,
                currentTokens: 41_000,
                systemTokens: 3_000,
                toolDefinitionsTokens: 8_000,
                conversationTokens: 30_000,
            });

            expect(store.emitProcessEvent).toHaveBeenCalledWith('proc-tu', {
                type: 'token-usage',
                sessionTokenLimit: 200_000,
                sessionCurrentTokens: 41_000,
                sessionSystemTokens: 3_000,
                sessionToolTokens: 8_000,
                sessionConversationTokens: 30_000,
            });
        });

        it('omits breakdown fields the provider did not supply', () => {
            const handler = executor.buildMidTurnTokenUsageHandlerPublic('proc-tu2');
            handler({ tokenLimit: 128_000, currentTokens: 5_000 });

            expect(store.emitProcessEvent).toHaveBeenCalledWith('proc-tu2', {
                type: 'token-usage',
                sessionTokenLimit: 128_000,
                sessionCurrentTokens: 5_000,
            });
        });

        it('does not emit when neither tokenLimit nor currentTokens is present', () => {
            const handler = executor.buildMidTurnTokenUsageHandlerPublic('proc-tu3');
            handler({ inputTokens: 10, outputTokens: 20 } as any);
            handler({} as any);

            expect(store.emitProcessEvent).not.toHaveBeenCalled();
        });

        it('emits when only currentTokens is known', () => {
            const handler = executor.buildMidTurnTokenUsageHandlerPublic('proc-tu4');
            handler({ currentTokens: 777 });

            expect(store.emitProcessEvent).toHaveBeenCalledWith('proc-tu4', {
                type: 'token-usage',
                sessionCurrentTokens: 777,
            });
        });

        it('does not write mid-turn usage to the process store', () => {
            const handler = executor.buildMidTurnTokenUsageHandlerPublic('proc-tu5');
            handler({ tokenLimit: 200_000, currentTokens: 1_234 });

            expect(store.updateProcess).not.toHaveBeenCalled();
        });

        it('does not throw when store.emitProcessEvent throws', () => {
            store.emitProcessEvent = vi.fn(() => { throw new Error('store crash'); });
            const handler = executor.buildMidTurnTokenUsageHandlerPublic('proc-tu6');
            expect(() => handler({ tokenLimit: 1, currentTokens: 1 })).not.toThrow();
        });
    });
});
