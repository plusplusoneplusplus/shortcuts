import { describe, expect, it } from 'vitest';
import { createCopilotTurn } from '../src';

const push = (turn: ReturnType<typeof createCopilotTurn>, event: unknown) => turn.push(JSON.stringify(event), 1234);

describe('Copilot turn capability', () => {
    it('streams text, records tools and settles with the result', () => {
        const turn = createCopilotTurn(true);
        expect(turn.state).toBe('Streaming');
        push(turn, { type: 'user.message', id: 'u1' });
        expect(push(turn, { type: 'assistant.message_delta', data: { deltaContent: 'Hi' } }))
            .toMatchObject([{ kind: 'activity' }, { kind: 'chunk', text: 'Hi' }]);
        const start = push(turn, {
            type: 'tool.execution_start',
            data: { toolCallId: 't', toolName: 'x', mcpServerName: 'coc_llm_tools', mcpToolName: 'ask_user', arguments: { q: 1 } },
        });
        expect(start[1]).toMatchObject({ kind: 'toolStart', id: 't', name: 'ask_user', json: '{"q":1}' });
        expect(push(turn, { type: 'tool.execution_complete', data: { toolCallId: 't', success: true, result: { content: 'ok' } } })[1])
            .toMatchObject({ kind: 'toolComplete', id: 't', success: true, json: '{"content":"ok"}' });
        push(turn, { type: 'assistant.usage', data: { inputTokens: 3, outputTokens: 1 } });
        push(turn, { type: 'assistant.message', data: { content: 'Hi' } });
        expect(push(turn, { type: 'assistant.turn_end' })).toEqual([expect.objectContaining({ kind: 'startGrace' })]);
        const [settle] = push(turn, { type: 'session.idle' });
        expect(settle).toMatchObject({ kind: 'settle', text: 'Hi', turnCount: 1, id: 'u1' });
        expect(JSON.parse(settle.json!)).toEqual({
            inputTokens: 3, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 4, turnCount: 1,
        });
        expect(turn.state).toBe('Settled');
        expect(turn.fail('late')).toEqual([]);
    });

    it('drains a running compaction and names one without an id', () => {
        const turn = createCopilotTurn(false);
        const started = push(turn, { type: 'session.compaction_start', data: { trigger: 'threshold' } });
        expect(JSON.parse(started[1].json!)).toEqual({
            id: 'copilot-compaction-1234', phase: 'started', trigger: 'threshold', execution: 'background',
        });
        expect(turn.compactionPending).toBe(true);
        const failed = turn.fail('Request timed out after 5ms');
        expect(failed.map(o => o.kind)).toEqual(['compaction', 'fail']);
        expect(JSON.parse(failed[0].json!)).toMatchObject({ phase: 'failed', error: 'Request timed out after 5ms' });
        expect(turn.state).toBe('Cancelled');
    });

    it('waits for an outstanding steer and background tasks', () => {
        const turn = createCopilotTurn(true);
        push(turn, { type: 'user.message', id: 'u1' });
        push(turn, { type: 'assistant.message', data: { content: 'A' } });
        expect(push(turn, { type: 'session.background_tasks_changed' }).map(o => o.kind)).toEqual(['cancelGrace', 'backgroundTasks']);
        expect(turn.waitingForBackgroundTasks).toBe(true);
        expect(turn.graceFired()).toEqual([]);
        expect(turn.steerStarted()).toBe(true);
        expect(push(turn, { type: 'session.idle' }).map(o => o.kind)).toEqual(['startGrace']);
        expect(turn.waitingForBackgroundTasks).toBe(false);
        expect(turn.steerFailed().map(o => o.kind)).toEqual(['settle']);
    });

    it('rejects an event that is not JSON', () => {
        expect(() => createCopilotTurn(false).push('{', 0)).toThrow(/not JSON/);
    });
});
