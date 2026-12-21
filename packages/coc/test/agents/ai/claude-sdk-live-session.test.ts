/**
 * ClaudeSDKService — live sessions for pinned chats (project orchestrators).
 *
 * A turn with `keepWarm` + `pinWarm` + `warmKey` keeps its `query()` open after
 * the `result`; the next matching turn pushes into the same input stream, so the
 * `claude` process is spawned once. Settings changes, aborts, errors, eviction,
 * a lost process and the cap all fall back to a fresh `query()` with `resume`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/agents/claude-cli/runtime', async importOriginal => ({
    ...await importOriginal<typeof import('../../../src/agents/claude-cli/runtime')>(),
    loadClaudeRuntime: vi.fn(),
}));

import { ClaudeSDKService } from '../../../src/agents/claude-sdk-service';
import { loadClaudeRuntime } from '../../../src/agents/claude-cli/runtime';
import { PINNED_WARM_MAX_ENV } from '../../../src/agents/warm-client-config';
import { cocToolBridgeServer } from '../../../src/agents/llm-tools/bridge-server';
import type { Tool } from '../../../src/agents/types';

function tool(name: string): Tool<any> {
    return { name, description: name, parameters: { type: 'object', properties: {} }, handler: async () => 'ok' } as Tool<any>;
}

const mockDynamicImport = vi.mocked(loadClaudeRuntime);

interface FakeQuery {
    options: any;
    received: string[];
    /** Set when the input stream ended (gate closed). */
    inputEnded: boolean;
}

/**
 * Fake `query()`: for every user message read from the streaming input it
 * replies with an end_turn assistant frame, a `result`, and a trailing idle
 * frame, like the real CLI. `turnsBeforeExit` makes the process exit early.
 */
function installFakeQuery(opts: { turnsBeforeExit?: number; failOnPrompt?: string } = {}) {
    const queries: FakeQuery[] = [];
    const queryFn = vi.fn((options: any) => {
        const record: FakeQuery = { options, received: [], inputEnded: false };
        queries.push(record);
        const sessionId = options.options.resume ?? options.options.sessionId ?? 'sess';
        const signal: AbortSignal = options.abortController.signal;
        async function* run() {
            let turns = 0;
            for await (const message of options.prompt as AsyncIterable<any>) {
                if (signal.aborted) return;
                const text = String(message.message.content);
                record.received.push(text);
                if (opts.failOnPrompt === text) {
                    yield { type: 'result', subtype: 'error_during_execution', is_error: true, result: 'boom', session_id: sessionId };
                    continue;
                }
                yield {
                    type: 'assistant', session_id: sessionId, parent_tool_use_id: null,
                    message: { content: [{ type: 'text', text: `reply:${text}` }], stop_reason: 'end_turn' },
                };
                yield { type: 'result', subtype: 'success', result: '', session_id: sessionId };
                yield { type: 'system', subtype: 'session_state_changed', state: 'idle', session_id: sessionId };
                turns++;
                if (opts.turnsBeforeExit !== undefined && turns >= opts.turnsBeforeExit) return;
            }
            record.inputEnded = true;
        }
        const iterator = run();
        return {
            [Symbol.asyncIterator]: () => iterator,
            accountInfo: vi.fn(async () => ({})),
        };
    });
    mockDynamicImport.mockResolvedValue({ query: queryFn });
    return { queryFn, queries };
}

const pinned = (prompt: string, extra: Record<string, unknown> = {}) => ({
    prompt, keepWarm: true, pinWarm: true, warmKey: 'orch-1', ...extra,
});

describe('ClaudeSDKService — live sessions for pinned chats', () => {
    let svc: ClaudeSDKService;

    beforeEach(() => {
        mockDynamicImport.mockReset();
    });

    afterEach(() => {
        svc?.dispose();
        delete process.env[PINNED_WARM_MAX_ENV];
        cocToolBridgeServer.closeAll();
    });

    it('keeps one CoC tool bridge registration across live turns and releases it on close', async () => {
        installFakeQuery();
        svc = new ClaudeSDKService();

        const r1 = await svc.sendMessage(pinned('one', { tools: [tool('ask_user')] }));
        expect(cocToolBridgeServer.activeCount).toBe(1);
        await svc.sendMessage(pinned('two', { tools: [tool('ask_user')], sessionId: r1.sessionId }));
        expect(cocToolBridgeServer.activeCount).toBe(1);

        await svc.evictWarm({ warmKey: 'orch-1' });
        expect(cocToolBridgeServer.activeCount).toBe(0);
    });

    it('reopens when the tool set changes', async () => {
        const { queryFn } = installFakeQuery();
        svc = new ClaudeSDKService();

        const r1 = await svc.sendMessage(pinned('one', { tools: [tool('ask_user')] }));
        await svc.sendMessage(pinned('two', { tools: [tool('ask_user'), tool('extra')], sessionId: r1.sessionId }));
        expect(queryFn).toHaveBeenCalledTimes(2);
        expect(cocToolBridgeServer.activeCount).toBe(1);
    });

    it('reuses one query() across pinned turns and keeps it open', async () => {
        const { queryFn, queries } = installFakeQuery();
        svc = new ClaudeSDKService();

        const r1 = await svc.sendMessage(pinned('one'));
        const r2 = await svc.sendMessage(pinned('two', { sessionId: r1.sessionId }));
        const r3 = await svc.sendMessage(pinned('three', { sessionId: r2.sessionId }));

        expect([r1, r2, r3].map(r => r.success)).toEqual([true, true, true]);
        expect([r1, r2, r3].map(r => r.response)).toEqual(['reply:one', 'reply:two', 'reply:three']);
        expect(queryFn).toHaveBeenCalledTimes(1);
        expect(queries[0].received).toEqual(['one', 'two', 'three']);
        expect(queries[0].inputEnded).toBe(false);
        expect(svc.liveSessionCount).toBe(1);
    });

    it('keeps one-shot behavior for turns that are not pinned', async () => {
        const { queryFn, queries } = installFakeQuery();
        svc = new ClaudeSDKService();

        await svc.sendMessage({ prompt: 'a', keepWarm: true, warmKey: 'chat' });
        await svc.sendMessage({ prompt: 'b', keepWarm: true, warmKey: 'chat' });

        expect(queryFn).toHaveBeenCalledTimes(2);
        expect(queries.every(q => q.inputEnded)).toBe(true);
        expect(svc.liveSessionCount).toBe(0);
    });

    it('reopens with resume when a fixed setting (model) changes', async () => {
        const { queryFn, queries } = installFakeQuery();
        svc = new ClaudeSDKService();

        const r1 = await svc.sendMessage(pinned('one', { model: 'sonnet' }));
        const r2 = await svc.sendMessage(pinned('two', { model: 'opus', sessionId: r1.sessionId }));

        expect(r2.success).toBe(true);
        expect(queryFn).toHaveBeenCalledTimes(2);
        expect(queries[0].options.abortController.signal.aborted).toBe(true);
        expect(queries[1].options.options.resume).toBe(r1.sessionId);
        expect(svc.liveSessionCount).toBe(1);
    });

    it('reopens when the turn resumes a different session id', async () => {
        const { queryFn } = installFakeQuery();
        svc = new ClaudeSDKService();

        await svc.sendMessage(pinned('one'));
        await svc.sendMessage(pinned('two', { sessionId: 'some-other-session' }));

        expect(queryFn).toHaveBeenCalledTimes(2);
    });

    it('closes the live session when a turn is aborted', async () => {
        const { queryFn, queries } = installFakeQuery();
        svc = new ClaudeSDKService();

        const r1 = await svc.sendMessage(pinned('one'));
        const controller = new AbortController();
        controller.abort();
        const aborted = await svc.sendMessage(pinned('two', { sessionId: r1.sessionId, signal: controller.signal }));
        expect(aborted.success).toBe(false);

        // An abort mid-turn: the process is torn down.
        const mid = new AbortController();
        const pending = svc.sendMessage(pinned('three', { sessionId: r1.sessionId, signal: mid.signal }));
        mid.abort();
        await pending;
        expect(queries[0].options.abortController.signal.aborted).toBe(true);
        expect(svc.liveSessionCount).toBe(0);

        await svc.sendMessage(pinned('four', { sessionId: r1.sessionId }));
        expect(queryFn).toHaveBeenCalledTimes(2);
    });

    it('closes the live session after an error result', async () => {
        const { queryFn } = installFakeQuery({ failOnPrompt: 'bad' });
        svc = new ClaudeSDKService();

        const r1 = await svc.sendMessage(pinned('one'));
        const failed = await svc.sendMessage(pinned('bad', { sessionId: r1.sessionId }));
        expect(failed.success).toBe(false);
        expect(svc.liveSessionCount).toBe(0);

        await svc.sendMessage(pinned('again', { sessionId: r1.sessionId }));
        expect(queryFn).toHaveBeenCalledTimes(2);
    });

    it('evictWarm closes the live session; the next turn reopens it', async () => {
        const { queryFn, queries } = installFakeQuery();
        svc = new ClaudeSDKService();

        const r1 = await svc.sendMessage(pinned('one'));
        await svc.evictWarm({ warmKey: 'orch-1' });
        expect(svc.liveSessionCount).toBe(0);
        expect(queries[0].options.abortController.signal.aborted).toBe(true);

        await svc.sendMessage(pinned('two', { sessionId: r1.sessionId }));
        expect(queryFn).toHaveBeenCalledTimes(2);
    });

    it('retries on a fresh session when the live process exited between turns', async () => {
        const { queryFn } = installFakeQuery({ turnsBeforeExit: 1 });
        svc = new ClaudeSDKService();

        const r1 = await svc.sendMessage(pinned('one'));
        const r2 = await svc.sendMessage(pinned('two', { sessionId: r1.sessionId }));

        expect(r2.success).toBe(true);
        expect(r2.response).toBe('reply:two');
        expect(queryFn).toHaveBeenCalledTimes(2);
    });

    it('closes the least recently used live session past the cap', async () => {
        process.env[PINNED_WARM_MAX_ENV] = '1';
        const { queries } = installFakeQuery();
        svc = new ClaudeSDKService();

        await svc.sendMessage(pinned('a', { warmKey: 'orch-a' }));
        await svc.sendMessage(pinned('b', { warmKey: 'orch-b' }));

        expect(svc.liveSessionCount).toBe(1);
        expect(queries[0].options.abortController.signal.aborted).toBe(true);
        expect(queries[1].options.abortController.signal.aborted).toBe(false);
    });

    it('treats a pin cap of 0 as live sessions disabled', async () => {
        process.env[PINNED_WARM_MAX_ENV] = '0';
        const { queryFn } = installFakeQuery();
        svc = new ClaudeSDKService();

        await svc.sendMessage(pinned('a'));
        await svc.sendMessage(pinned('b'));
        expect(queryFn).toHaveBeenCalledTimes(2);
        expect(svc.liveSessionCount).toBe(0);
    });

    it('closes live sessions on dispose', async () => {
        const { queries } = installFakeQuery();
        svc = new ClaudeSDKService();
        await svc.sendMessage(pinned('one'));
        svc.dispose();
        expect(queries[0].options.abortController.signal.aborted).toBe(true);
    });
});
