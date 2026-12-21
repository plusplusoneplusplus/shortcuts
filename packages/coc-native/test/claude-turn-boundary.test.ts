import { describe, expect, it } from 'vitest';
import { createClaudeTurn, type ClaudeTurnOutput } from '../src';

function feed(turn: ReturnType<typeof createClaudeTurn>, frame: Record<string, unknown>): ClaudeTurnOutput[] {
    return [...turn.push(JSON.stringify(frame)), ...turn.process()];
}

describe('NativeClaudeTurn boundary', () => {
    it('streams a reply, records a tool and settles on the result', () => {
        const turn = createClaudeTurn('p1', 'sess-0', false);
        const init = feed(turn, { type: 'system', subtype: 'init', session_id: 'sess-1' });
        expect(init.map(o => o.kind)).toEqual(['sessionId', 'inventory']);
        expect(init[0].text).toBe('sess-1');
        expect(JSON.parse(init[1].json!)).toMatchObject({ subtype: 'init' });

        feed(turn, { type: 'command_lifecycle', command_uuid: 'p1', state: 'started' });
        const tool = feed(turn, { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'mcp__coc_llm_tools__ask_user', input: { q: 1 } }] } });
        expect(tool).toHaveLength(1);
        expect(tool[0].kind).toBe('tool');
        expect(JSON.parse(tool[0].json!)).toEqual({ type: 'tool-start', toolCallId: 't1', toolName: 'ask_user', parameters: { q: 1 } });
        expect(JSON.parse(tool[0].args!)).toEqual({ q: 1 });
        expect(turn.activeToolCount).toBe(1);

        feed(turn, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'yes' }] } });
        expect(turn.activeToolCount).toBe(0);
        const text = feed(turn, { type: 'assistant', message: { content: [{ type: 'text', text: 'Done.' }] } });
        expect(text).toEqual([{ kind: 'chunk', text: 'Done.' }]);

        const result = feed(turn, { type: 'result', subtype: 'success', result: 'Done.', usage: { input_tokens: 4, output_tokens: 2 } });
        expect(result.map(o => o.kind)).toEqual(['settle']);
        expect(turn.response).toBe('Done.');
        expect(turn.accepted).toBe(true);
        expect(turn.userMessageEventId).toBe('p1');
        expect(turn.sessionId).toBe('sess-1');
        expect(JSON.parse(turn.tokenUsage!)).toEqual({
            inputTokens: 4, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 6, turnCount: 1,
        });
        expect(turn.startedToolCount).toBe(1);
        expect(turn.steerAllowed()).toBe(false);
    });

    it('fails on an unsuccessful result and rejects bad JSON', () => {
        const turn = createClaudeTurn('p1', 's', false);
        expect(feed(turn, { type: 'result', subtype: 'error_during_execution', is_error: true })).toEqual([
            { kind: 'inventory' },
            { kind: 'fail', text: 'Claude returned error_during_execution' },
        ]);
        expect(() => turn.push('{nope')).toThrow(/frame is not JSON/);
        expect(() => turn.addContextUsage('[')).toThrow(/context usage is not JSON/);
    });

    it('holds a result open for background work until the post-drain window', () => {
        const turn = createClaudeTurn('p1', 's', true);
        const started = feed(turn, { type: 'system', subtype: 'task_started', task_id: 'a1', subagent_type: 'explore', description: 'look' });
        expect(started.map(o => o.kind)).toEqual(['retireLive', 'backgroundTasks']);
        expect(JSON.parse(started[1].json!)).toMatchObject({ backgroundTotalActive: 1, backgroundAgents: [{ id: 'a1', type: 'explore', description: 'look' }] });
        const result = feed(turn, { type: 'result', subtype: 'success', result: 'r' });
        expect(result.map(o => o.kind)).toEqual(['inventory', 'chunk', 'armDrainCap', 'backgroundTasks']);
        expect(turn.stopBackgroundTasks()?.map(o => o.kind)).toEqual(['backgroundTasks', 'settle']);
        expect(turn.stopBackgroundTasks()).toBeNull();
        expect(turn.postDrainFired()).toEqual([]);
        expect(turn.teardown()).toEqual([]);
    });
});
