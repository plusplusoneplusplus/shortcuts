import { describe, expect, it, vi } from 'vitest';
import type { SDKInvocationResult, SendMessageOptions } from '@plusplusoneplusplus/coc-agent-sdk';
import type { GoalCheckEvent } from '@plusplusoneplusplus/forge';
import {
    buildGoalCheckPrompt,
    buildGoalContinuation,
    buildGoalTranscript,
    describeRound,
    parseGoalCommand,
    parseGoalVerdict,
    rewriteGoalPrompt,
    runGoalRounds,
} from '../../../src/server/goal/goal-loop';

function usage(total: number) {
    return { inputTokens: total, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: total, turnCount: 1 };
}

function round(response: string, extra: Partial<SDKInvocationResult> = {}): SDKInvocationResult {
    return { success: true, response, sessionId: 'sess-1', tokenUsage: usage(100), ...extra } as SDKInvocationResult;
}

function verdict(v: string, reason: string) {
    return { success: true as const, response: JSON.stringify({ verdict: v, reason }) };
}

describe('parseGoalCommand', () => {
    it('reads the condition after /goal', () => {
        expect(parseGoalCommand('/goal all tests pass')).toBe('all tests pass');
        expect(parseGoalCommand('/GOAL  tests pass\nand lint is clean ')).toBe('tests pass\nand lint is clean');
    });

    it('ignores server-injected blocks before the command', () => {
        expect(parseGoalCommand('<coc-chat-mode>autopilot</coc-chat-mode>\n\n/goal ship it')).toBe('ship it');
    });

    it('is not a goal without a condition or when /goal is not first', () => {
        expect(parseGoalCommand('/goal')).toBeUndefined();
        expect(parseGoalCommand('/goal   ')).toBeUndefined();
        expect(parseGoalCommand('please /goal x')).toBeUndefined();
        expect(parseGoalCommand('/goals x')).toBeUndefined();
    });

    it('caps the condition at 4000 characters', () => {
        expect(parseGoalCommand(`/goal ${'a'.repeat(5000)}`)).toHaveLength(4000);
    });
});

describe('rewriteGoalPrompt', () => {
    it('replaces only the /goal token, keeping blocks and the condition', () => {
        const out = rewriteGoalPrompt('<coc-chat-mode>x</coc-chat-mode>\n\n/goal tests pass');
        expect(out.startsWith('<coc-chat-mode>x</coc-chat-mode>\n\nGoal mode:')).toBe(true);
        expect(out.endsWith('Condition: tests pass')).toBe(true);
        expect(out).not.toContain('/goal');
    });
});

describe('parseGoalVerdict', () => {
    it('parses plain, fenced and embedded JSON', () => {
        expect(parseGoalVerdict('{"verdict":"met","reason":"ok"}')).toEqual({ verdict: 'met', reason: 'ok' });
        expect(parseGoalVerdict('```json\n{"verdict":"not met","reason":"lint"}\n```')).toEqual({ verdict: 'not_met', reason: 'lint' });
        expect(parseGoalVerdict('Here: {"verdict":"Impossible","reason":"no runner"} done')).toEqual({ verdict: 'impossible', reason: 'no runner' });
    });

    it('rejects unknown verdicts and non-JSON', () => {
        expect(parseGoalVerdict('{"verdict":"maybe"}')).toBeUndefined();
        expect(parseGoalVerdict('met')).toBeUndefined();
    });

    it('fills a missing reason', () => {
        expect(parseGoalVerdict('{"verdict":"met"}')?.reason).toBe('No reason given.');
    });
});

describe('transcript', () => {
    it('describes tool calls and the reply', () => {
        const text = describeRound(2, {
            response: 'All green.',
            toolCalls: [
                { id: 't1', name: 'bash', status: 'completed', startTime: new Date(), args: { command: 'npm test' }, result: 'x'.repeat(1000) + 'Tests: 12 passed' },
                { id: 't2', name: 'edit', status: 'failed', startTime: new Date(), args: { path: 'a.ts' }, error: 'denied' },
            ],
        } as never);
        expect(text).toContain('### Round 2');
        expect(text).toContain('bash({"command":"npm test"}) → …');
        expect(text).toContain('Tests: 12 passed');
        expect(text).toContain('edit({"path":"a.ts"}) → failed: denied');
        expect(text).toContain('All green.');
    });

    it('keeps the newest rounds within the budget', () => {
        const rounds = ['r1'.repeat(10), 'r2'.repeat(10), 'r3'.repeat(10)];
        const out = buildGoalTranscript(rounds, 45);
        expect(out.startsWith('r3')).toBe(true);
        expect(out).toContain('r2');
        expect(out).not.toContain('r1');
        expect(buildGoalTranscript(['x'.repeat(100)], 10)).toHaveLength(10);
    });

    it('builds a prompt with the condition and previous reason', () => {
        const prompt = buildGoalCheckPrompt('tests pass', 'T', 'lint failed');
        expect(prompt).toContain('tests pass');
        expect(prompt).toContain('lint failed');
        expect(prompt).toContain('"verdict"');
        expect(buildGoalContinuation('tests pass', 'lint failed')).toContain('not met yet: lint failed');
    });
});

describe('runGoalRounds', () => {
    const baseOptions = { prompt: '/goal tests pass', attachments: [{ type: 'file', path: 'a.png' }], deliveryMode: 'immediate', strictSessionResume: true } as unknown as SendMessageOptions;

    function setup(rounds: SDKInvocationResult[], verdicts: Array<ReturnType<typeof verdict> | { success: false; error: string; unavailable: boolean }>) {
        const sendMessage = vi.fn(async () => rounds.shift()!);
        const check = vi.fn(async () => verdicts.shift()!);
        const events: GoalCheckEvent[] = [];
        return { sendMessage, check, events, onGoalCheck: (e: GoalCheckEvent) => events.push(e) };
    }

    it('stops after one round when the goal is met', async () => {
        const t = setup([round('done')], [verdict('met', 'tests pass')]);
        const result = await runGoalRounds({ condition: 'tests pass', sendOptions: baseOptions, aiService: { sendMessage: t.sendMessage } as never, check: t.check, onGoalCheck: t.onGoalCheck });
        expect(result.response).toBe('done');
        expect(t.sendMessage).toHaveBeenCalledTimes(1);
        expect((t.sendMessage.mock.calls[0] as unknown[])[0]).toMatchObject({ prompt: expect.stringContaining('Goal mode:') });
        expect(t.events.map(e => e.phase)).toEqual(['checking', 'met']);
        expect(t.events[1]).toEqual({ id: 'goal-1', round: 1, phase: 'met', reason: 'tests pass' });
    });

    it('continues in the same session until met and merges the rounds', async () => {
        const t = setup(
            [round('first', { toolCalls: [{ id: 'a' }] as never }), round('second', { toolCalls: [{ id: 'b' }] as never, sessionId: 'sess-2' }), round('third')],
            [verdict('not_met', 'lint fails'), verdict('not_met', 'still lint'), verdict('met', 'clean')],
        );
        const result = await runGoalRounds({ condition: 'tests pass', sendOptions: baseOptions, aiService: { sendMessage: t.sendMessage } as never, check: t.check, onGoalCheck: t.onGoalCheck });
        expect(t.sendMessage).toHaveBeenCalledTimes(3);
        const second = (t.sendMessage.mock.calls[1] as unknown[])[0] as Record<string, unknown>;
        expect(second.prompt).toContain('not met yet: lint fails');
        expect(second.sessionId).toBe('sess-1');
        expect(second).not.toHaveProperty('attachments');
        expect(second).not.toHaveProperty('deliveryMode');
        expect(second).not.toHaveProperty('strictSessionResume');
        expect(((t.sendMessage.mock.calls[2] as unknown[])[0] as Record<string, unknown>).sessionId).toBe('sess-2');
        expect(result.response).toBe('first\n\nsecond\n\nthird');
        expect(result.toolCalls?.map(c => c.id)).toEqual(['a', 'b']);
        expect(result.tokenUsage?.totalTokens).toBe(300);
        expect(t.check.mock.calls[1][0]).toContain('lint fails');
        expect(t.events.filter(e => e.phase !== 'checking').map(e => e.phase)).toEqual(['not_met', 'not_met', 'met']);
    });

    it('ends when the checker says impossible', async () => {
        const t = setup([round('x')], [verdict('impossible', 'needs Windows')]);
        await runGoalRounds({ condition: 'c', sendOptions: baseOptions, aiService: { sendMessage: t.sendMessage } as never, check: t.check, onGoalCheck: t.onGoalCheck });
        expect(t.sendMessage).toHaveBeenCalledTimes(1);
        expect(t.events.at(-1)).toMatchObject({ phase: 'impossible', reason: 'needs Windows' });
    });

    it('treats an unreadable verdict as not met', async () => {
        const t = setup([round('a'), round('b')], [{ success: true, response: 'yes' } as never, verdict('met', 'ok')]);
        await runGoalRounds({ condition: 'c', sendOptions: baseOptions, aiService: { sendMessage: t.sendMessage } as never, check: t.check, onGoalCheck: t.onGoalCheck });
        expect(t.sendMessage).toHaveBeenCalledTimes(2);
        expect(t.events[1]).toMatchObject({ phase: 'not_met', reason: expect.stringContaining('no verdict') });
    });

    it('stops after two checker failures in a row', async () => {
        const fail = { success: false as const, error: 'boom', unavailable: false };
        const t = setup([round('a'), round('b'), round('c')], [fail, fail]);
        const result = await runGoalRounds({ condition: 'c', sendOptions: baseOptions, aiService: { sendMessage: t.sendMessage } as never, check: t.check, onGoalCheck: t.onGoalCheck });
        expect(t.sendMessage).toHaveBeenCalledTimes(2);
        expect(result.success).toBe(true);
        expect(t.events.at(-1)).toMatchObject({ phase: 'error', reason: 'The goal check failed: boom' });
    });

    it('returns a failed round with the earlier rounds merged', async () => {
        const t = setup([round('a'), { success: false, error: 'rate limited' } as SDKInvocationResult], [verdict('not_met', 'more')]);
        const result = await runGoalRounds({ condition: 'c', sendOptions: baseOptions, aiService: { sendMessage: t.sendMessage } as never, check: t.check, onGoalCheck: t.onGoalCheck });
        expect(result.success).toBe(false);
        expect(result.error).toBe('rate limited');
        expect(result.response).toBe('a');
    });

    it('does not check or continue once the turn is stopped', async () => {
        const controller = new AbortController();
        const t = setup([round('a')], []);
        t.sendMessage.mockImplementationOnce(async () => { controller.abort(); return round('a'); });
        await runGoalRounds({ condition: 'c', sendOptions: baseOptions, aiService: { sendMessage: t.sendMessage } as never, check: t.check, onGoalCheck: t.onGoalCheck, signal: controller.signal });
        expect(t.check).not.toHaveBeenCalled();
        expect(t.events).toEqual([{ id: 'goal-1', round: 1, phase: 'error' }]);
    });

    it('writes a stopped row when a later round is stopped mid-reply', async () => {
        const controller = new AbortController();
        const t = setup([round('a'), { success: false, error: 'aborted' } as SDKInvocationResult], [verdict('not_met', 'more')]);
        t.sendMessage.mockImplementationOnce(async () => round('a'));
        t.sendMessage.mockImplementationOnce(async () => { controller.abort(); return { success: false, error: 'aborted' } as SDKInvocationResult; });
        await runGoalRounds({ condition: 'c', sendOptions: baseOptions, aiService: { sendMessage: t.sendMessage } as never, check: t.check, onGoalCheck: t.onGoalCheck, signal: controller.signal });
        expect(t.events.at(-1)).toEqual({ id: 'goal-2', round: 2, phase: 'error' });
    });

    it('writes the stopped row as soon as Stop lands, before the reply returns', async () => {
        const controller = new AbortController();
        const t = setup([], []);
        let release!: () => void;
        t.sendMessage.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ success: false, error: 'aborted' } as SDKInvocationResult); }));
        const run = runGoalRounds({ condition: 'c', sendOptions: baseOptions, aiService: { sendMessage: t.sendMessage } as never, check: t.check, onGoalCheck: t.onGoalCheck, signal: controller.signal });
        controller.abort();
        expect(t.events).toEqual([{ id: 'goal-1', round: 1, phase: 'error' }]);
        release();
        await run;
        expect(t.events).toHaveLength(1);
    });

    it('writes no stopped row once the goal has ended', async () => {
        const controller = new AbortController();
        const t = setup([round('a')], [verdict('met', 'ok')]);
        await runGoalRounds({ condition: 'c', sendOptions: baseOptions, aiService: { sendMessage: t.sendMessage } as never, check: t.check, onGoalCheck: t.onGoalCheck, signal: controller.signal });
        controller.abort();
        expect(t.events.map(e => e.phase)).toEqual(['checking', 'met']);
    });

    it('stops waiting for a check that never answers once the turn is stopped', async () => {
        const controller = new AbortController();
        const t = setup([round('a')], []);
        t.check.mockImplementationOnce(() => { setTimeout(() => controller.abort(), 0); return new Promise(() => {}); });
        await runGoalRounds({ condition: 'c', sendOptions: baseOptions, aiService: { sendMessage: t.sendMessage } as never, check: t.check, onGoalCheck: t.onGoalCheck, signal: controller.signal });
        expect(t.sendMessage).toHaveBeenCalledTimes(1);
        expect(t.events.at(-1)).toEqual({ id: 'goal-1', round: 1, phase: 'error' });
    });

    it('marks the check stopped when the turn is stopped while checking', async () => {
        const controller = new AbortController();
        const t = setup([round('a')], []);
        t.check.mockImplementationOnce(async () => { controller.abort(); return verdict('not_met', 'x'); });
        await runGoalRounds({ condition: 'c', sendOptions: baseOptions, aiService: { sendMessage: t.sendMessage } as never, check: t.check, onGoalCheck: t.onGoalCheck, signal: controller.signal });
        expect(t.sendMessage).toHaveBeenCalledTimes(1);
        expect(t.events.at(-1)).toEqual({ id: 'goal-1', round: 1, phase: 'error' });
    });
});
