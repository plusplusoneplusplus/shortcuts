/**
 * Verifies state transitions, event handling, timer behaviour, and the
 * full cancellation / settlement paths using a mock event emitter that
 * drives SDK events synchronously.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
    StreamingSession,
    StreamingState,
    IStreamableSession,
    ISessionEvent,
    StreamingSessionRunOptions,
} from '../../src/streaming-session';
import type { ToolEvent } from '../../src/types';
import type { ToolExecutionCompleteResult } from '@github/copilot-sdk';

// Suppress logger output during tests


// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Creates a mock streamable session whose events can be driven from tests. */
function makeMockSession(sessionId = 'test-session') {
    let handler: ((event: ISessionEvent) => void) | undefined;

    const session: IStreamableSession = {
        sessionId,
        on: vi.fn((h: (event: ISessionEvent) => void) => {
            handler = h;
            return () => { handler = undefined; };
        }),
        send: vi.fn(() => Promise.resolve()),
        disconnect: vi.fn(() => Promise.resolve()),
    };

    const emit = (event: ISessionEvent) => {
        if (handler) { handler(event); }
    };

    return { session, emit };
}

/** Minimal streaming run options for most tests. */
function baseOptions(overrides: Partial<StreamingSessionRunOptions> = {}): StreamingSessionRunOptions {
    return {
        prompt: 'Hello',
        timeoutMs: 5000,
        ...overrides,
    };
}

// ─────────────────────────────────────────────────────────────────────────────
// State-transition tests
// ─────────────────────────────────────────────────────────────────────────────

describe('StreamingSession — state transitions', () => {
    it.each(['binaryResultsForLlm', 'contents'] as const)('preserves real SDK screenshot %s in events and persisted results', async field => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const events: ToolEvent[] = [];
        const promise = ss.run(session, baseOptions({ onToolEvent: event => events.push(event) }));
        const image = { type: 'image' as const, data: 'aW1hZ2U=', mimeType: 'image/jpeg' };
        const sdkResult = (field === 'binaryResultsForLlm'
            ? { content: 'ok', binaryResultsForLlm: [image] }
            : { content: 'ok', contents: [image] }) satisfies ToolExecutionCompleteResult;
        emit({ type: 'tool.execution_start', data: { toolCallId: 'shot', toolName: 'browser', arguments: { action: 'screenshot' } } });
        emit({ type: 'tool.execution_complete', data: {
            toolCallId: 'shot', success: true, result: sdkResult,
        } });
        emit({ type: 'session.idle' });
        const result = await promise;
        expect(JSON.parse(result.toolCalls![0].result!)).toEqual({ content: [{ type: 'text', text: 'ok' }, image] });
        expect(events.find(event => event.type === 'tool-complete')?.result).toBe(result.toolCalls![0].result);
    });

    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('starts in Idle state and moves to Streaming on run()', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();

        // Start running (don't await — it never settles until we emit)
        const promise = ss.run(session, baseOptions());

        // settle it immediately so the test doesn't hang
        emit({ type: 'session.idle' });
        await promise;

        expect((ss as any).state).toBe(StreamingState.Settled);
    });

    it('Idle → Streaming → Settled on session.idle', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions());

        emit({ type: 'assistant.message', data: { content: 'hello' } });
        emit({ type: 'session.idle' });

        const result = await promise;
        expect(result.response).toBe('hello');
        expect((ss as any).state).toBe(StreamingState.Settled);
    });

    it('Idle → Streaming → Settled via delta chunks + session.idle', async () => {
        const { session, emit } = makeMockSession();
        const chunks: string[] = [];
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({
            onStreamingChunk: c => chunks.push(c),
        }));

        emit({ type: 'assistant.message_delta', data: { deltaContent: 'foo' } });
        emit({ type: 'assistant.message_delta', data: { deltaContent: 'bar' } });
        emit({ type: 'session.idle' });

        const result = await promise;
        expect(result.response).toBe('foobar');
        expect(chunks).toEqual(['foo', 'bar']);
        expect((ss as any).state).toBe(StreamingState.Settled);
    });

    it('separates the streamed text of consecutive messages without splitting a message', async () => {
        const { session, emit } = makeMockSession();
        const chunks: string[] = [];
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({ onStreamingChunk: c => chunks.push(c) }));

        emit({ type: 'assistant.message_delta', data: { deltaContent: "I'll start by looking at the" } });
        emit({ type: 'assistant.message_delta', data: { deltaContent: ' sandbox.' } });
        emit({ type: 'assistant.message', data: { content: "I'll start by looking at the sandbox." } });
        emit({ type: 'assistant.message_delta', data: { deltaContent: 'No install' } });
        emit({ type: 'assistant.message_delta', data: { deltaContent: ' is running.' } });
        emit({ type: 'assistant.message', data: { content: 'No install is running.' } });
        emit({ type: 'session.idle' });

        await promise;
        expect(chunks.join('')).toBe("I'll start by looking at the sandbox.\n\nNo install is running.");
    });

    it('separates whole messages streamed without deltas', async () => {
        const { session, emit } = makeMockSession();
        const chunks: string[] = [];
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({ onStreamingChunk: c => chunks.push(c) }));

        emit({ type: 'assistant.message', data: { content: 'First note.' } });
        emit({ type: 'assistant.message', data: { content: 'Second note.' } });
        emit({ type: 'session.idle' });

        await promise;
        expect(chunks.join('')).toBe('First note.\n\nSecond note.');
    });

    it('Idle → Streaming → Cancelled on session.error', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions());

        emit({ type: 'session.error', data: { message: 'boom' } });

        await expect(promise).rejects.toThrow('Copilot session error: boom');
        expect((ss as any).state).toBe(StreamingState.Cancelled);
    });

    describe('empty final answer', () => {
        const noResponse = { type: 'session.error', data: { errorType: 'query', message: 'No response was returned. Send your message again to retry.' } };

        it('settles as a silent turn when the model answers with nothing', async () => {
            const { session, emit } = makeMockSession();
            const ss = new StreamingSession();
            const promise = ss.run(session, baseOptions());
            emit({ type: 'assistant.turn_start', data: {} });
            emit({ type: 'assistant.message', data: { content: '', toolRequests: [] } });
            emit({ type: 'assistant.turn_end', data: {} });
            emit(noResponse);
            const result = await promise;
            expect(result.response).toBe('');
            expect(result.turnCount).toBe(1);
            expect((ss as any).state).toBe(StreamingState.Settled);
        });

        it('keeps earlier text when the last answer is empty', async () => {
            const { session, emit } = makeMockSession();
            const ss = new StreamingSession();
            const promise = ss.run(session, baseOptions());
            emit({ type: 'assistant.message', data: { content: 'Done.' } });
            emit({ type: 'assistant.message', data: { content: '' } });
            emit(noResponse);
            expect((await promise).response).toBe('Done.');
        });

        it('still fails when the last answer had text or tool calls', async () => {
            for (const data of [{ content: 'hi' }, { content: '', toolRequests: [{ toolCallId: 't', name: 'bash' }] }]) {
                const { session, emit } = makeMockSession();
                const promise = new StreamingSession().run(session, baseOptions());
                emit({ type: 'assistant.message', data });
                emit(noResponse);
                await expect(promise).rejects.toThrow('No response was returned');
            }
        });

        it('still fails when no answer arrived or a sub-agent answered empty', async () => {
            for (const events of [[], [{ type: 'assistant.message', agentId: 'sub', data: { content: '' } }]] as ISessionEvent[][]) {
                const { session, emit } = makeMockSession();
                const promise = new StreamingSession().run(session, baseOptions());
                events.forEach(emit);
                emit(noResponse);
                await expect(promise).rejects.toThrow('No response was returned');
            }
        });

        it('still fails on other errors after an empty answer', async () => {
            const { session, emit } = makeMockSession();
            const promise = new StreamingSession().run(session, baseOptions());
            emit({ type: 'assistant.message', data: { content: '' } });
            emit({ type: 'session.error', data: { errorType: 'query', message: 'rate limited' } });
            await expect(promise).rejects.toThrow('Copilot session error: rate limited');
        });
    });

    it('run() throws if called a second time', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions());
        emit({ type: 'session.idle' });
        await promise;

        expect(() => ss.run(session, baseOptions())).toThrow('can only be called once');
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Cancellation path
// ─────────────────────────────────────────────────────────────────────────────

describe('StreamingSession - answer left only in thinking before suggest_follow_ups', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    const answer = 'Verdict: APPROVE. All five edits are confirmed.';
    const followUps = { toolCallId: 'follow-ups', name: 'suggest_follow_ups', arguments: { suggestions: ['a', 'b', 'c'] } };

    it('recovers the empty-message event sequence and streams the answer at settle', async () => {
        const { session, emit } = makeMockSession();
        const timeline: string[] = [];
        const promise = new StreamingSession().run(session, baseOptions({
            onStreamingChunk: chunk => timeline.push(chunk),
            onToolEvent: event => timeline.push(event.type),
        }));
        const message = {
            content: '', reasoningText: answer, reasoningOpaque: 'opaque', toolRequests: [followUps], outputTokens: 1000,
        };
        emit({ type: 'assistant.message', data: message });
        emit({ type: 'tool.execution_start', data: { toolCallId: followUps.toolCallId, toolName: followUps.name } });
        emit({ type: 'tool.execution_complete', data: { toolCallId: followUps.toolCallId, success: true, result: { content: 'Suggestions sent.' } } });
        emit({ type: 'assistant.message', data: { content: '', outputTokens: 2 } });
        emit({ type: 'assistant.turn_end' });
        emit({ type: 'session.idle' });

        expect((await promise).response).toBe(answer);
        expect(timeline).toEqual(['tool-start', 'tool-complete', answer]);
    });

    it('does not stream recovery when the post-tool turn writes visible text', async () => {
        const { session, emit } = makeMockSession();
        const chunks: string[] = [];
        const promise = new StreamingSession().run(session, baseOptions({
            onStreamingChunk: chunk => chunks.push(chunk),
        }));
        emit({ type: 'assistant.message', data: {
            toolRequests: [{ toolCallId: 'bash', name: 'bash' }],
        } });
        emit({ type: 'assistant.message', data: {
            content: '', reasoningText: "I'm checking the commit hash...", toolRequests: [followUps],
        } });
        emit({ type: 'assistant.message_delta', data: { deltaContent: 'The latest commit is a469b5a89.' } });
        emit({ type: 'assistant.message', data: { content: 'The latest commit is a469b5a89.' } });
        emit({ type: 'session.idle' });

        expect((await promise).response).toBe('The latest commit is a469b5a89.');
        expect(chunks).toEqual(['The latest commit is a469b5a89.']);
        expect(chunks).not.toContain("I'm checking the commit hash...");
    });

    it('preserves pending recovery across whitespace-only post-tool output', async () => {
        const { session, emit } = makeMockSession();
        const chunks: string[] = [];
        const promise = new StreamingSession().run(session, baseOptions({
            onStreamingChunk: chunk => chunks.push(chunk),
        }));
        emit({ type: 'assistant.message', data: {
            content: '', reasoningText: answer, toolRequests: [followUps],
        } });
        emit({ type: 'assistant.message_delta', data: { deltaContent: ' \n ' } });
        emit({ type: 'assistant.message', data: { content: ' \n ' } });
        emit({ type: 'session.idle' });

        expect((await promise).response).toBe(answer);
        expect(chunks).toEqual([' \n ', answer]);
    });

    it('clears pending recovery when a later tool call has no visible text', async () => {
        const { session, emit } = makeMockSession();
        const onStreamingChunk = vi.fn();
        const promise = new StreamingSession().run(session, baseOptions({ onStreamingChunk }));
        emit({ type: 'assistant.message', data: {
            content: '', reasoningText: answer, toolRequests: [followUps],
        } });
        emit({ type: 'assistant.message', data: {
            toolRequests: [{ toolCallId: 'complete', name: 'task_complete' }],
        } });
        emit({ type: 'session.idle' });

        expect((await promise).response).toBe('');
        expect(onStreamingChunk).not.toHaveBeenCalled();
    });

    it('flushes pending recovery after turn_end grace without session.idle', async () => {
        const { session, emit } = makeMockSession();
        const chunks: string[] = [];
        const promise = new StreamingSession().run(session, baseOptions({
            onStreamingChunk: chunk => chunks.push(chunk),
        }));
        emit({ type: 'assistant.message', data: {
            content: '', reasoningText: answer, toolRequests: [followUps],
        } });
        emit({ type: 'assistant.turn_end' });
        await vi.advanceTimersByTimeAsync(2000);

        expect((await promise).response).toBe(answer);
        expect(chunks).toEqual([answer]);
    });

    it.each(['content', 'delta'] as const)('keeps reasoning hidden when visible %s was written', async source => {
        const { session, emit } = makeMockSession();
        const chunks: string[] = [];
        const promise = new StreamingSession().run(session, baseOptions({
            onStreamingChunk: chunk => chunks.push(chunk),
        }));
        if (source === 'delta') {
            emit({ type: 'assistant.message_delta', data: { deltaContent: 'Visible answer.' } });
        }
        emit({ type: 'assistant.message', data: {
            content: source === 'content' ? 'Visible answer.' : '',
            reasoningText: 'Private reasoning.', toolRequests: [followUps],
        } });
        emit({ type: 'session.idle' });

        expect((await promise).response).toBe('Visible answer.');
        expect(chunks).toEqual(['Visible answer.']);
    });

    it('discards thinking at other tool calls rather than recovering it later', async () => {
        const { session, emit } = makeMockSession();
        const onStreamingChunk = vi.fn();
        const promise = new StreamingSession().run(session, baseOptions({ onStreamingChunk }));
        emit({ type: 'assistant.message', data: {
            reasoningText: 'Need to inspect a file.',
            toolRequests: [{ toolCallId: 'read', name: 'view' }, followUps],
        } });
        emit({ type: 'assistant.message', data: { toolRequests: [followUps] } });
        emit({ type: 'session.idle' });

        expect((await promise).response).toBe('');
        expect(onStreamingChunk).not.toHaveBeenCalled();
    });

    it.each([undefined, '', ' \n '])('ignores absent or empty reasoningText (%j)', async reasoningText => {
        const { session, emit } = makeMockSession();
        const onStreamingChunk = vi.fn();
        const promise = new StreamingSession().run(session, baseOptions({ onStreamingChunk }));
        const message = { content: '', reasoningText, reasoningOpaque: 'opaque', toolRequests: [followUps] };
        emit({ type: 'assistant.message', data: message });
        emit({ type: 'session.idle' });

        expect((await promise).response).toBe('');
        expect(onStreamingChunk).not.toHaveBeenCalled();
    });

    it.each([
        { data: { parentToolCallId: 'task-1' } },
        { agentId: 'agent-1', data: {} },
    ])('does not recover subagent messages or reuse their thinking (%j)', async child => {
        const { session, emit } = makeMockSession();
        const onStreamingChunk = vi.fn();
        const promise = new StreamingSession().run(session, baseOptions({ onStreamingChunk }));
        emit({ ...child, type: 'assistant.message', data: {
            ...child.data, reasoningText: 'Subagent notes.', toolRequests: [followUps],
        } });
        emit({ type: 'assistant.message', data: { toolRequests: [followUps] } });
        emit({ type: 'session.idle' });

        expect((await promise).response).toBe('');
        expect(onStreamingChunk).not.toHaveBeenCalled();
    });

    it.each([
        { data: { parentToolCallId: 'task-1' } },
        { agentId: 'agent-1', data: {} },
    ])('does not let subagent deltas, text or tools alter main-agent recovery (%j)', async child => {
        const { session, emit } = makeMockSession();
        const chunks: string[] = [];
        const promise = new StreamingSession().run(session, baseOptions({
            onStreamingChunk: chunk => chunks.push(chunk),
        }));
        emit({ type: 'assistant.message', data: { reasoningText: answer } });
        emit({ ...child, type: 'assistant.message_delta', data: { ...child.data, deltaContent: 'Child text.' } });
        emit({ ...child, type: 'assistant.message', data: {
            ...child.data, content: 'Child text.', reasoningText: 'Child notes.',
            toolRequests: [{ toolCallId: 'child-read', name: 'view' }],
        } });
        emit({ type: 'assistant.message', data: { toolRequests: [followUps] } });
        emit({ type: 'session.idle' });

        expect((await promise).response).toBe(`Child text.\n\n${answer}`);
        expect(chunks).toEqual(['Child text.', answer]);
    });

    it('streams recovery even after earlier deltas and a completed tool call', async () => {
        const { session, emit } = makeMockSession();
        const chunks: string[] = [];
        const promise = new StreamingSession().run(session, baseOptions({
            onStreamingChunk: chunk => chunks.push(chunk),
        }));
        emit({ type: 'assistant.message_delta', data: { deltaContent: 'Inspecting.' } });
        emit({ type: 'assistant.message', data: {
            content: 'Inspecting.', toolRequests: [{ toolCallId: 'read', name: 'view' }],
        } });
        emit({ type: 'tool.execution_start', data: { toolCallId: 'read', toolName: 'view' } });
        emit({ type: 'tool.execution_complete', data: { toolCallId: 'read', success: true } });
        emit({ type: 'assistant.message', data: { content: '', reasoningText: answer, toolRequests: [followUps] } });
        emit({ type: 'session.idle' });

        expect((await promise).response).toBe(`Inspecting.\n\n${answer}`);
        expect(chunks).toEqual(['Inspecting.', answer]);
    });

    it('persists recovery and resets idle time without a streaming callback', async () => {
        const { session, emit } = makeMockSession();
        const promise = new StreamingSession().run(session, baseOptions({ idleTimeoutMs: 1000 }));
        await vi.advanceTimersByTimeAsync(900);
        emit({ type: 'assistant.message', data: { reasoningText: answer, toolRequests: [followUps] } });
        await vi.advanceTimersByTimeAsync(900);
        emit({ type: 'session.idle' });

        expect((await promise).response).toBe(answer);
    });
});

describe('StreamingSession — cancellation', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('wall-clock timeout: Streaming → Cancelled', async () => {
        const { session } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({ timeoutMs: 1000 }));

        vi.advanceTimersByTime(1001);

        await expect(promise).rejects.toThrow('timed out after 1000ms');
        expect((ss as any).state).toBe(StreamingState.Cancelled);
        expect(session.disconnect).toHaveBeenCalled();
    });

    it('idle timeout: Streaming → Cancelled when no activity arrives', async () => {
        const { session } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({
            timeoutMs: 60000,
            idleTimeoutMs: 500,
        }));

        vi.advanceTimersByTime(501);

        await expect(promise).rejects.toThrow('idle-timed out after 500ms');
        expect((ss as any).state).toBe(StreamingState.Cancelled);
        expect(session.disconnect).toHaveBeenCalled();
    });

    it('idle timeout is suppressed while a tool call is in flight (regression: ask_user widget)', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({
            timeoutMs: 60000,
            idleTimeoutMs: 500,
        }));

        // Tool starts (e.g. ask_user opens a user-input widget)
        emit({
            type: 'tool.execution_start',
            data: { toolCallId: 'tc1', toolName: 'ask_user', arguments: {} },
        });

        // Far longer than idleTimeoutMs elapses with no activity at all —
        // the agent is blocked on a human reply, not idle.
        vi.advanceTimersByTime(5000);
        expect((ss as any).state).toBe(StreamingState.Streaming);
        expect(session.disconnect).not.toHaveBeenCalled();

        // Tool completes; session then settles normally.
        emit({
            type: 'tool.execution_complete',
            data: { toolCallId: 'tc1', success: true, result: { content: 'ok' } },
        });
        emit({ type: 'assistant.message', data: { content: 'done' } });
        emit({ type: 'session.idle' });

        const result = await promise;
        expect(result.response).toBe('done');
        expect((ss as any).state).toBe(StreamingState.Settled);
    });

    it('wall-clock timeout still fires while a tool call is in flight', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({
            timeoutMs: 1000,
            idleTimeoutMs: 200,
        }));

        emit({
            type: 'tool.execution_start',
            data: { toolCallId: 'tc1', toolName: 'ask_user', arguments: {} },
        });

        vi.advanceTimersByTime(1001);

        await expect(promise).rejects.toThrow('timed out after 1000ms');
        expect((ss as any).state).toBe(StreamingState.Cancelled);
        expect(session.disconnect).toHaveBeenCalled();
    });

    it('idle timeout fires after the tool completes if then no activity arrives', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({
            timeoutMs: 60000,
            idleTimeoutMs: 500,
        }));

        emit({
            type: 'tool.execution_start',
            data: { toolCallId: 'tc1', toolName: 'ask_user', arguments: {} },
        });

        vi.advanceTimersByTime(2000); // would be idle, but suppressed
        expect((ss as any).state).toBe(StreamingState.Streaming);

        emit({
            type: 'tool.execution_complete',
            data: { toolCallId: 'tc1', success: true, result: { content: 'ok' } },
        });

        // Now no tools are active — idle window should resume from this point.
        vi.advanceTimersByTime(501);
        await expect(promise).rejects.toThrow('idle-timed out after 500ms');
        expect((ss as any).state).toBe(StreamingState.Cancelled);
    });

    it('idle timer resets on message_delta activity', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({
            timeoutMs: 60000,
            idleTimeoutMs: 500,
        }));

        // Activity before idle fires
        vi.advanceTimersByTime(400);
        emit({ type: 'assistant.message_delta', data: { deltaContent: 'ping' } });
        vi.advanceTimersByTime(400);
        // Still within the reset window — should not have timed out yet
        expect((ss as any).state).toBe(StreamingState.Streaming);

        // Now settle cleanly
        emit({ type: 'session.idle' });
        const result = await promise;
        expect(result.response).toBe('ping');
    });

    it('abort event: Streaming → Settled with partial result (soft abort)', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({ timeoutMs: 60000 }));

        emit({ type: 'assistant.message', data: { content: 'partial response' } });
        emit({ type: 'abort', data: { reason: 'user cancelled' } });

        const result = await promise;
        expect(result.response).toBe('partial response');
        expect((ss as any).state).toBe(StreamingState.Settled);
    });

    it('abort event with no content: Streaming → Settled with empty result', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({ timeoutMs: 60000 }));

        emit({ type: 'abort', data: { reason: 'user cancelled' } });

        const result = await promise;
        expect(result.response).toBe('');
        expect((ss as any).state).toBe(StreamingState.Settled);
    });

    it('abort followed by session.idle does not double-resolve', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({ timeoutMs: 60000 }));

        emit({ type: 'assistant.message', data: { content: 'data' } });
        emit({ type: 'abort', data: { reason: 'user cancelled' } });
        // session.idle fires right after abort — should be no-op
        emit({ type: 'session.idle' });

        const result = await promise;
        expect(result.response).toBe('data');
        expect((ss as any).state).toBe(StreamingState.Settled);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Turn-end grace period
// ─────────────────────────────────────────────────────────────────────────────

describe('StreamingSession — turn_end grace period', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('settles after grace period when no turn_start follows', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({ timeoutMs: 60000 }));

        emit({ type: 'assistant.message', data: { content: 'result' } });
        emit({ type: 'assistant.turn_end' });

        // Should not be settled yet
        expect((ss as any).state).toBe(StreamingState.Streaming);

        // Advance past grace period (2 s)
        vi.advanceTimersByTime(2001);

        const result = await promise;
        expect(result.response).toBe('result');
        expect((ss as any).state).toBe(StreamingState.Settled);
    });

    it('cancels grace timer when turn_start fires (multi-turn)', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({ timeoutMs: 60000 }));

        emit({ type: 'assistant.message', data: { content: 'turn 1' } });
        emit({ type: 'assistant.turn_end' });

        // Immediately fire turn_start — grace timer should be cancelled
        emit({ type: 'assistant.turn_start' });
        expect((ss as any).turnEndGraceTimer).toBeNull();

        // Now the second turn completes
        emit({ type: 'assistant.message', data: { content: 'turn 2' } });
        emit({ type: 'session.idle' });

        const result = await promise;
        expect(result.response).toContain('turn 1');
        expect(result.response).toContain('turn 2');
    });

    it('session.idle beats grace timer (race)', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({ timeoutMs: 60000 }));

        emit({ type: 'assistant.message', data: { content: 'answer' } });
        emit({ type: 'assistant.turn_end' });
        // session.idle fires before the 2s grace period expires
        emit({ type: 'session.idle' });

        const result = await promise;
        expect(result.response).toBe('answer');

        // Advance past grace period — should be a no-op (already Settled)
        vi.advanceTimersByTime(3000);
        expect((ss as any).state).toBe(StreamingState.Settled);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Token usage
// ─────────────────────────────────────────────────────────────────────────────

describe('StreamingSession — token usage', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('accumulates usage events across multiple turns', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions());

        emit({ type: 'assistant.usage', data: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 2 } });
        emit({ type: 'assistant.usage', data: { inputTokens: 8, outputTokens: 15 } });
        emit({ type: 'session.idle' });

        const result = await promise;
        expect(result.tokenUsage).toBeDefined();
        expect(result.tokenUsage!.inputTokens).toBe(18);
        expect(result.tokenUsage!.outputTokens).toBe(35);
        expect(result.tokenUsage!.cacheReadTokens).toBe(5);
        expect(result.tokenUsage!.cacheWriteTokens).toBe(2);
        expect(result.tokenUsage!.totalTokens).toBe(53);
        expect(result.tokenUsage!.turnCount).toBe(2);
    });

    it('returns undefined tokenUsage when no usage events received', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions());

        emit({ type: 'session.idle' });
        const result = await promise;
        expect(result.tokenUsage).toBeUndefined();
    });

    it('captures session.usage_info breakdown (system, tool, conversation tokens)', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions());

        emit({ type: 'assistant.usage', data: { inputTokens: 1, outputTokens: 1 } });
        emit({
            type: 'session.usage_info',
            data: {
                tokenLimit: 200000,
                currentTokens: 70000,
                systemTokens: 12400,
                toolDefinitionsTokens: 8100,
                conversationTokens: 47200,
            },
        });
        emit({ type: 'session.idle' });

        const result = await promise;
        expect(result.tokenUsage).toBeDefined();
        expect(result.tokenUsage!.tokenLimit).toBe(200000);
        expect(result.tokenUsage!.currentTokens).toBe(70000);
        expect(result.tokenUsage!.systemTokens).toBe(12400);
        expect(result.tokenUsage!.toolDefinitionsTokens).toBe(8100);
        expect(result.tokenUsage!.conversationTokens).toBe(47200);
    });

    it('forwards every mid-turn session.usage_info to onTokenUsage', async () => {
        const { session, emit } = makeMockSession();
        const onTokenUsage = vi.fn();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({ onTokenUsage }));

        emit({ type: 'session.usage_info', data: { tokenLimit: 200000, currentTokens: 10000 } });
        emit({
            type: 'session.usage_info',
            data: {
                tokenLimit: 200000,
                currentTokens: 42000,
                systemTokens: 1200,
                toolDefinitionsTokens: 800,
                conversationTokens: 40000,
            },
        });

        // Both fired before the turn settled — that is the whole point.
        expect(onTokenUsage).toHaveBeenCalledTimes(2);
        expect(onTokenUsage.mock.calls[0][0]).toEqual({ tokenLimit: 200000, currentTokens: 10000 });
        expect(onTokenUsage.mock.calls[1][0]).toEqual({
            tokenLimit: 200000,
            currentTokens: 42000,
            systemTokens: 1200,
            toolDefinitionsTokens: 800,
            conversationTokens: 40000,
        });

        emit({ type: 'session.idle' });
        await promise;
    });

    it('records usage_info into telemetry identically whether or not onTokenUsage is supplied', async () => {
        const usageInfo = {
            type: 'session.usage_info' as const,
            data: {
                tokenLimit: 200000,
                currentTokens: 70000,
                systemTokens: 12400,
                toolDefinitionsTokens: 8100,
                conversationTokens: 47200,
            },
        };

        const runOnce = async (onTokenUsage?: (u: unknown) => void) => {
            const { session, emit } = makeMockSession();
            const promise = new StreamingSession().run(session, baseOptions({ onTokenUsage }));
            emit({ type: 'assistant.usage', data: { inputTokens: 5, outputTokens: 7 } });
            emit(usageInfo);
            emit({ type: 'session.idle' });
            return (await promise).tokenUsage;
        };

        expect(await runOnce(vi.fn())).toEqual(await runOnce(undefined));
    });

    it('does not throw when the onTokenUsage callback throws', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({
            onTokenUsage: () => { throw new Error('consumer blew up'); },
        }));

        emit({ type: 'assistant.usage', data: { inputTokens: 1, outputTokens: 1 } });
        emit({ type: 'session.usage_info', data: { tokenLimit: 100, currentTokens: 10 } });
        emit({ type: 'session.idle' });

        const result = await promise;
        expect(result.tokenUsage!.currentTokens).toBe(10);
    });

    it('handles session.usage_info without breakdown fields', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions());

        emit({ type: 'assistant.usage', data: { inputTokens: 1, outputTokens: 1 } });
        emit({ type: 'session.usage_info', data: { tokenLimit: 100000, currentTokens: 5000 } });
        emit({ type: 'session.idle' });

        const result = await promise;
        expect(result.tokenUsage!.tokenLimit).toBe(100000);
        expect(result.tokenUsage!.currentTokens).toBe(5000);
        expect(result.tokenUsage!.systemTokens).toBeUndefined();
        expect(result.tokenUsage!.toolDefinitionsTokens).toBeUndefined();
        expect(result.tokenUsage!.conversationTokens).toBeUndefined();
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Tool call capture
// ─────────────────────────────────────────────────────────────────────────────

describe('StreamingSession — tool call capture', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('captures tool-start and tool-complete events', async () => {
        const { session, emit } = makeMockSession();
        const toolEvents: string[] = [];
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({
            onToolEvent: e => toolEvents.push(e.type),
        }));

        emit({ type: 'tool.execution_start', data: { toolCallId: 'tc1', toolName: 'view', arguments: { path: '/tmp/f' } } });
        emit({ type: 'tool.execution_complete', data: { toolCallId: 'tc1', toolName: 'view', success: true, result: { content: 'file content' } } });
        emit({ type: 'session.idle' });

        const result = await promise;
        expect(toolEvents).toEqual(['tool-start', 'tool-complete']);
        expect(result.toolCalls).toHaveLength(1);
        expect(result.toolCalls![0].status).toBe('completed');
        expect(result.toolCalls![0].name).toBe('view');
    });

    it('forwards tool.execution_progress as a tool-progress event between start and completion', async () => {
        const { session, emit } = makeMockSession();
        const toolEvents: ToolEvent[] = [];
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({
            onToolEvent: e => toolEvents.push(e),
        }));

        emit({ type: 'tool.execution_start', data: { toolCallId: 'tc1', toolName: 'read_batch', arguments: { paths: ['/a', '/b'] } } });
        emit({ type: 'tool.execution_progress', data: { toolCallId: 'tc1', progressMessage: 'Reading 2 files…' } });
        // A repeat of the same message is not a new update.
        emit({ type: 'tool.execution_progress', data: { toolCallId: 'tc1', progressMessage: 'Reading 2 files…' } });
        emit({ type: 'tool.execution_progress', data: { toolCallId: 'tc1', progressMessage: 'Reading 9 files…' } });
        emit({ type: 'tool.execution_complete', data: { toolCallId: 'tc1', toolName: 'read_batch', success: true, result: { content: 'files' } } });
        // Terminal state wins: a late progress event is dropped.
        emit({ type: 'tool.execution_progress', data: { toolCallId: 'tc1', progressMessage: 'Reading 12 files…' } });
        emit({ type: 'session.idle' });

        const result = await promise;
        expect(toolEvents.map(e => e.type)).toEqual(['tool-start', 'tool-progress', 'tool-progress', 'tool-complete']);
        expect(toolEvents.filter(e => e.type === 'tool-progress').map(e => e.progressMessage))
            .toEqual(['Reading 2 files…', 'Reading 9 files…']);
        expect(result.toolCalls![0].status).toBe('completed');
        expect(result.toolCalls![0].progressMessage).toBeUndefined();
    });

    it('ignores tool.execution_progress for a call that never started', async () => {
        const { session, emit } = makeMockSession();
        const toolEvents: ToolEvent[] = [];
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({
            onToolEvent: e => toolEvents.push(e),
        }));

        emit({ type: 'tool.execution_progress', data: { toolCallId: 'ghost', progressMessage: 'Reading 2 files…' } });
        emit({ type: 'session.idle' });

        const result = await promise;
        expect(toolEvents).toEqual([]);
        expect(result.toolCalls).toBeUndefined();
    });

    it('marks tool as failed on tool.execution_complete with success=false', async () => {
        const { session, emit } = makeMockSession();
        const toolEvents: string[] = [];
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({
            onToolEvent: e => toolEvents.push(e.type),
        }));

        emit({ type: 'tool.execution_start', data: { toolCallId: 'tc2', toolName: 'bash', arguments: {} } });
        emit({ type: 'tool.execution_complete', data: { toolCallId: 'tc2', toolName: 'bash', success: false, error: { message: 'permission denied' } } });
        emit({ type: 'session.idle' });

        const result = await promise;
        expect(toolEvents).toEqual(['tool-start', 'tool-failed']);
        expect(result.toolCalls![0].status).toBe('failed');
        expect(result.toolCalls![0].error).toBe('permission denied');
    });

    it('uses a shared toolCallsMap when provided by caller', async () => {
        const { session, emit } = makeMockSession();
        const shared = new Map();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({ toolCallsMap: shared }));

        emit({ type: 'tool.execution_start', data: { toolCallId: 'tc3', toolName: 'read_file', arguments: {} } });
        emit({ type: 'session.idle' });
        await promise;

        // The caller's map should have the tool call (id may differ for unknown toolCallIds)
        expect(shared.size).toBe(1);
    });

    it('reports each change to the session SQL todos as a completed update_todos call', async () => {
        const { session, emit } = makeMockSession();
        const rows = [
            [{ id: 'a', title: 'Find the cause', status: 'in_progress' }, { id: 'b', title: 'Fix it', status: 'pending' }],
            [{ id: 'a', title: 'Find the cause', status: 'in_progress' }, { id: 'b', title: 'Fix it', status: 'pending' }],
            [{ id: 'a', title: 'Find the cause', status: 'done' }, { id: 'b', title: 'Fix it', status: 'in_progress' }, { id: 'c', title: '', status: 'pending' }],
        ];
        const readSqlTodos = vi.fn(async () => ({ rows: rows.shift() ?? [] }));
        (session as IStreamableSession).rpc = { plan: { readSqlTodos } };
        const toolEvents: ToolEvent[] = [];
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({ onToolEvent: e => toolEvents.push(e) }));

        emit({ type: 'session.todos_changed', data: {} });
        // An unchanged list is not reported again.
        emit({ type: 'session.todos_changed', data: {} });
        emit({ type: 'session.todos_changed', data: {} });
        await vi.waitFor(() => expect(readSqlTodos).toHaveBeenCalledTimes(3));
        await Promise.resolve();
        emit({ type: 'session.idle' });

        const result = await promise;
        expect(toolEvents.map(e => `${e.type}:${e.toolName}`)).toEqual(['tool-start:update_todos', 'tool-complete:update_todos', 'tool-start:update_todos', 'tool-complete:update_todos']);
        const todoCalls = result.toolCalls!.filter(c => c.name === 'update_todos');
        expect(todoCalls.map(c => c.status)).toEqual(['completed', 'completed']);
        expect(todoCalls[1].args).toEqual({ todos: [{ id: 'a', title: 'Find the cause', status: 'done' }, { id: 'b', title: 'Fix it', status: 'in_progress' }] });
    });

    it('ignores session.todos_changed when the session has no plan RPC', async () => {
        const { session, emit } = makeMockSession();
        const toolEvents: ToolEvent[] = [];
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({ onToolEvent: e => toolEvents.push(e) }));
        emit({ type: 'session.todos_changed', data: {} });
        emit({ type: 'session.idle' });
        await promise;
        expect(toolEvents).toEqual([]);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// user.message event-id capture (rewind anchor — AC-01)
// ─────────────────────────────────────────────────────────────────────────────

describe('StreamingSession — user.message event id capture', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('captures the user.message event id and returns it on the result', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions());

        emit({ type: 'user.message', id: 'evt-user-1', data: { content: 'Hello' } });
        emit({ type: 'assistant.message', data: { content: 'hi' } });
        emit({ type: 'session.idle' });

        const result = await promise;
        expect(result.userMessageEventId).toBe('evt-user-1');
    });

    it('keeps the FIRST user.message id when several arrive in one run (steering/queued)', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions());

        // Earliest event begins the turn; truncating there drops the whole turn.
        emit({ type: 'user.message', id: 'evt-first', data: { content: 'first' } });
        emit({ type: 'user.message', id: 'evt-second', data: { content: 'queued' } });
        emit({ type: 'session.idle' });

        const result = await promise;
        expect(result.userMessageEventId).toBe('evt-first');
    });

    it('leaves userMessageEventId undefined when no user.message event is observed', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions());

        emit({ type: 'assistant.message', data: { content: 'hi' } });
        emit({ type: 'session.idle' });

        const result = await promise;
        expect(result.userMessageEventId).toBeUndefined();
    });

    it('ignores a user.message event that carries no id (non-rewindable)', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions());

        emit({ type: 'user.message', data: { content: 'Hello' } });
        emit({ type: 'session.idle' });

        const result = await promise;
        expect(result.userMessageEventId).toBeUndefined();
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Multiple-timer race condition
// ─────────────────────────────────────────────────────────────────────────────

describe('StreamingSession — race condition guard', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('wall-clock timeout and session.idle do not double-resolve', async () => {
        const { session, emit } = makeMockSession();
        const resolveCount = { count: 0 };
        const rejectCount  = { count: 0 };

        const ss = new StreamingSession();
        ss.run(session, baseOptions({ timeoutMs: 100 }))
            .then(() => { resolveCount.count++; })
            .catch(() => { rejectCount.count++; });

        // Both happen "simultaneously"
        emit({ type: 'session.idle' });
        vi.advanceTimersByTime(200);

        // Let microtasks flush
        await Promise.resolve();
        await Promise.resolve();

        // Exactly one of them should have fired
        expect(resolveCount.count + rejectCount.count).toBe(1);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Background task gating (session.background_tasks_changed + session.idle)
// ─────────────────────────────────────────────────────────────────────────────

describe('StreamingSession — background task gating', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('session.idle settles immediately when no background tasks active', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions());

        emit({ type: 'assistant.message', data: { content: 'done' } });
        emit({ type: 'session.idle' });

        const result = await promise;
        expect(result.response).toBe('done');
        expect((ss as any).state).toBe(StreamingState.Settled);
    });

    it('session.idle with undefined data settles immediately', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions());

        emit({ type: 'session.idle' });

        const result = await promise;
        expect((ss as any).state).toBe(StreamingState.Settled);
        expect(result.response).toBe('');
    });

    it('session.background_tasks_changed sets waiting flag and defers to session.idle', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({ timeoutMs: 60000 }));

        emit({ type: 'assistant.turn_start' });
        emit({ type: 'assistant.message', data: { content: 'working on it' } });
        emit({ type: 'assistant.turn_end' });

        emit({ type: 'session.background_tasks_changed', data: {} });

        expect((ss as any).waitingForBackgroundTasks).toBe(true);
        expect((ss as any).state).toBe(StreamingState.Streaming);

        // Grace timer should NOT settle (it was cancelled)
        vi.advanceTimersByTime(3000);
        expect((ss as any).state).toBe(StreamingState.Streaming);

        // session.idle fires when all background tasks are done
        emit({ type: 'session.idle' });

        const result = await promise;
        expect(result.response).toBe('working on it');
        expect((ss as any).state).toBe(StreamingState.Settled);
    });

    describe('agent idle with background tasks', () => {
        const withTasks = (session: IStreamableSession, tasks: () => Promise<{ tasks?: unknown[] }>) => {
            (session as { rpc?: unknown }).rpc = { tasks: { list: vi.fn(tasks) } };
            return session;
        };
        const start = (emit: (event: ISessionEvent) => void) => {
            emit({ type: 'assistant.turn_start' });
            emit({ type: 'assistant.message', data: { content: 'started' } });
            emit({ type: 'session.background_tasks_changed', data: {} });
            emit({ type: 'assistant.turn_end' });
        };

        it('settles when only detached shells still run', async () => {
            const { session, emit } = makeMockSession();
            withTasks(session, async () => ({ tasks: [
                { type: 'shell', id: 's', status: 'running', attachmentMode: 'detached', pid: 42 },
                { type: 'agent', id: 'a', status: 'completed' },
            ] }));
            const ss = new StreamingSession();
            const promise = ss.run(session, baseOptions({ timeoutMs: 60000 }));
            start(emit);
            emit({ type: 'assistant.idle', data: {} } as ISessionEvent);
            const result = await promise;
            expect(result.response).toBe('started');
            expect((ss as any).state).toBe(StreamingState.Settled);
        });

        it.each([
            ['a background agent', { type: 'agent', id: 'a', status: 'running' }],
            ['an attached shell', { type: 'shell', id: 's', status: 'running', attachmentMode: 'attached' }],
        ])('keeps waiting for session.idle while %s runs', async (_label, task) => {
            const { session, emit } = makeMockSession();
            withTasks(session, async () => ({ tasks: [task] }));
            const ss = new StreamingSession();
            const promise = ss.run(session, baseOptions({ timeoutMs: 60000 }));
            start(emit);
            emit({ type: 'assistant.idle', data: {} } as ISessionEvent);
            await vi.advanceTimersByTimeAsync(3000);
            expect((ss as any).state).toBe(StreamingState.Streaming);
            emit({ type: 'session.idle' });
            expect((await promise).response).toBe('started');
        });

        it('keeps waiting when the task list fails or the agent resumed meanwhile', async () => {
            const { session, emit } = makeMockSession();
            let answer!: (value: { tasks: unknown[] }) => void;
            const list = vi.fn()
                .mockRejectedValueOnce(new Error('unsupported'))
                .mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
            (session as { rpc?: unknown }).rpc = { tasks: { list } };
            const ss = new StreamingSession();
            const promise = ss.run(session, baseOptions({ timeoutMs: 60000 }));
            start(emit);
            emit({ type: 'assistant.idle', data: {} } as ISessionEvent);
            await vi.advanceTimersByTimeAsync(10);
            expect((ss as any).state).toBe(StreamingState.Streaming);
            emit({ type: 'assistant.idle', data: {} } as ISessionEvent);
            emit({ type: 'assistant.turn_start' });
            answer({ tasks: [] });
            await vi.advanceTimersByTimeAsync(10);
            expect((ss as any).state).toBe(StreamingState.Streaming);
            emit({ type: 'assistant.message', data: { content: 'more' } });
            emit({ type: 'session.idle' });
            expect((await promise).response).toBe('started\n\nmore');
        });
    });

    it('session.background_tasks_changed cancels pending turn_end grace timer', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({ timeoutMs: 60000 }));

        emit({ type: 'assistant.turn_start' });
        emit({ type: 'assistant.message', data: { content: 'hello' } });
        emit({ type: 'assistant.turn_end' });

        expect((ss as any).timers.hasTurnEndGraceTimer).toBe(true);

        emit({ type: 'session.background_tasks_changed', data: {} });

        expect((ss as any).timers.hasTurnEndGraceTimer).toBe(false);
        expect((ss as any).waitingForBackgroundTasks).toBe(true);

        emit({ type: 'session.idle' });
        await promise;
    });

    it('multiple session.background_tasks_changed events are idempotent', async () => {
        const { session, emit } = makeMockSession();
        const callback = vi.fn();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({
            timeoutMs: 60000,
            onBackgroundTasksChanged: callback,
        }));

        emit({ type: 'assistant.message', data: { content: 'multi' } });

        emit({ type: 'session.background_tasks_changed', data: {} });
        emit({ type: 'session.background_tasks_changed', data: {} });
        emit({ type: 'session.background_tasks_changed', data: {} });

        expect(callback).toHaveBeenCalledTimes(1);
        expect((ss as any).waitingForBackgroundTasks).toBe(true);

        emit({ type: 'session.idle' });
        await promise;
    });

    it('session.idle clears waiting flag and settles after background tasks', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({ timeoutMs: 60000 }));

        emit({ type: 'assistant.message', data: { content: 'result from agent' } });

        emit({ type: 'session.background_tasks_changed', data: {} });
        expect((ss as any).waitingForBackgroundTasks).toBe(true);

        emit({ type: 'session.idle' });

        const result = await promise;
        expect(result.response).toBe('result from agent');
        expect((ss as any).state).toBe(StreamingState.Settled);
        expect((ss as any).waitingForBackgroundTasks).toBe(false);
    });

    it('wall-clock timeout wins over background task waiting', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({ timeoutMs: 1000 }));

        emit({ type: 'assistant.message', data: { content: 'slow task' } });
        emit({ type: 'session.background_tasks_changed', data: {} });

        vi.advanceTimersByTime(1001);

        await expect(promise).rejects.toThrow('timed out after 1000ms');
        expect((ss as any).state).toBe(StreamingState.Cancelled);
    });

    it('turn count is preserved across background task waiting', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({ timeoutMs: 60000 }));

        emit({ type: 'assistant.turn_start' });
        emit({ type: 'assistant.message', data: { content: 'turn 1' } });
        emit({ type: 'assistant.turn_end' });

        emit({ type: 'assistant.turn_start' });
        emit({ type: 'assistant.message', data: { content: 'turn 2' } });
        emit({ type: 'assistant.turn_end' });

        emit({ type: 'session.background_tasks_changed', data: {} });
        emit({ type: 'session.idle' });

        const result = await promise;
        expect(result.turnCount).toBe(2);
        expect(result.response).toContain('turn 1');
        expect(result.response).toContain('turn 2');
    });

    it('turn_end grace timer does NOT settle while waiting for background tasks', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({ timeoutMs: 60000 }));

        emit({ type: 'assistant.turn_start' });
        emit({ type: 'assistant.message', data: { content: 'partial result' } });
        emit({ type: 'assistant.turn_end' });

        emit({ type: 'session.background_tasks_changed', data: {} });
        expect((ss as any).waitingForBackgroundTasks).toBe(true);
        expect((ss as any).state).toBe(StreamingState.Streaming);

        vi.advanceTimersByTime(3000);
        expect((ss as any).state).toBe(StreamingState.Streaming);

        emit({ type: 'session.idle' });

        const result = await promise;
        expect(result.response).toBe('partial result');
        expect((ss as any).state).toBe(StreamingState.Settled);
    });

    it('turn_end grace timer works normally when no background tasks', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({ timeoutMs: 60000 }));

        emit({ type: 'assistant.turn_start' });
        emit({ type: 'assistant.message', data: { content: 'quick answer' } });
        emit({ type: 'assistant.turn_end' });

        vi.advanceTimersByTime(3000);

        const result = await promise;
        expect(result.response).toBe('quick answer');
        expect((ss as any).state).toBe(StreamingState.Settled);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// onBackgroundTasksChanged callback
// ─────────────────────────────────────────────────────────────────────────────

describe('StreamingSession — onBackgroundTasksChanged callback', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('fires callback with waitingForDrain=true on session.background_tasks_changed', async () => {
        const { session, emit } = makeMockSession();
        const callback = vi.fn();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({
            timeoutMs: 60000,
            onBackgroundTasksChanged: callback,
        }));

        emit({ type: 'assistant.message', data: { content: 'hi' } });
        emit({ type: 'session.background_tasks_changed', data: {} });

        expect(callback).toHaveBeenCalledTimes(1);
        expect(callback).toHaveBeenCalledWith({
            backgroundAgents: [],
            backgroundShells: [],
            backgroundTotalActive: 0,
            backgroundWaitingForDrain: true,
        });

        emit({ type: 'session.idle' });
        await promise;
    });

    it('does not fire callback when session.idle settles without background tasks', async () => {
        const { session, emit } = makeMockSession();
        const callback = vi.fn();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({
            onBackgroundTasksChanged: callback,
        }));

        emit({ type: 'assistant.message', data: { content: 'hello' } });
        emit({ type: 'session.idle' });

        const result = await promise;
        expect(result.response).toBe('hello');
        expect(callback).not.toHaveBeenCalled();
    });

    it('handles callback errors gracefully (non-fatal)', async () => {
        const { session, emit } = makeMockSession();
        const callback = vi.fn(() => { throw new Error('callback crash'); });
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({
            timeoutMs: 60000,
            onBackgroundTasksChanged: callback,
        }));

        emit({ type: 'assistant.message', data: { content: 'hi' } });
        emit({ type: 'session.background_tasks_changed', data: {} });

        expect(callback).toHaveBeenCalled();
        expect((ss as any).state).toBe(StreamingState.Streaming);

        emit({ type: 'session.idle' });
        await promise;
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Steering
// ─────────────────────────────────────────────────────────────────────────────

describe('StreamingSession — steer', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('sends an accepted steer with mode immediate', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions());
        await expect(ss.steer('also do this')).resolves.toBe(true);
        expect(session.send).toHaveBeenLastCalledWith({ prompt: 'also do this', mode: 'immediate' });
        emit({ type: 'user.message', id: 'u1' });
        emit({ type: 'user.message', id: 'u2' });
        emit({ type: 'session.idle' });
        await promise;
    });

    it('does not settle on an idle that arrives before the steered user.message', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions());
        emit({ type: 'user.message', id: 'u1' });
        emit({ type: 'assistant.message', data: { content: 'part one' } });
        await ss.steer('steered');
        emit({ type: 'session.idle' });
        expect((ss as any).state).toBe(StreamingState.Streaming);

        emit({ type: 'user.message', id: 'u2' });
        await vi.advanceTimersByTimeAsync(3000);
        expect((ss as any).state).toBe(StreamingState.Streaming);
        emit({ type: 'assistant.message', data: { content: 'steered reply' } });
        emit({ type: 'session.idle' });

        const result = await promise;
        expect(result.response).toBe('part one\n\nsteered reply');
        expect(result.userMessageEventId).toBe('u1');
    });

    it('settles on the first idle when nothing was steered', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions());
        emit({ type: 'user.message', id: 'u1' });
        emit({ type: 'assistant.message', data: { content: 'done' } });
        emit({ type: 'session.idle' });
        expect((await promise).response).toBe('done');
    });

    it('settles after the grace period when the steered user.message never arrives', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions());
        emit({ type: 'user.message', id: 'u1' });
        emit({ type: 'assistant.message', data: { content: 'answer' } });
        await ss.steer('late');
        emit({ type: 'session.idle' });
        await vi.advanceTimersByTimeAsync(2000);
        expect((await promise).response).toBe('answer');
    });

    it('turn-end grace does not settle while a steer is outstanding', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions());
        emit({ type: 'user.message', id: 'u1' });
        emit({ type: 'assistant.message', data: { content: 'one' } });
        await ss.steer('steered');
        emit({ type: 'assistant.turn_end' });
        await vi.advanceTimersByTimeAsync(2000);
        expect((ss as any).state).toBe(StreamingState.Streaming);
        emit({ type: 'user.message', id: 'u2' });
        emit({ type: 'session.idle' });
        await promise;
    });

    it('wall-clock timeout still settles with a steer outstanding', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions({ timeoutMs: 1000 }));
        const rejection = expect(promise).rejects.toThrow('timed out');
        emit({ type: 'user.message', id: 'u1' });
        await ss.steer('steered');
        await vi.advanceTimersByTimeAsync(1000);
        await rejection;
    });

    it('refuses a steer once the run has settled', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions());
        emit({ type: 'session.idle' });
        await promise;
        (session.send as any).mockClear();
        await expect(ss.steer('too late')).resolves.toBe(false);
        expect(session.send).not.toHaveBeenCalled();
    });

    it('returns false and settles a deferred idle when the steer send fails', async () => {
        const { session, emit } = makeMockSession();
        const ss = new StreamingSession();
        const promise = ss.run(session, baseOptions());
        emit({ type: 'user.message', id: 'u1' });
        emit({ type: 'assistant.message', data: { content: 'answer' } });
        let rejectSend!: (err: Error) => void;
        (session.send as any).mockImplementationOnce(() => new Promise((_, reject) => { rejectSend = reject; }));
        const steered = ss.steer('fails');
        emit({ type: 'session.idle' });
        expect((ss as any).state).toBe(StreamingState.Streaming);
        rejectSend(new Error('send failed'));
        await expect(steered).resolves.toBe(false);
        expect((await promise).response).toBe('answer');
    });
});
