/**
 * ClaudeSDKService — a turn counts only if the CLI took its prompt.
 *
 * Each prompt carries a client uuid. The CLI reports it (`command_lifecycle`)
 * and stamps the answering frames (`user_message_uuid(s)`). A stream that
 * ends without either, such as a resumed session right after Stop that exits
 * or returns an old `result`, is sent once more; a second miss is an error,
 * never a silent success. A prompt the CLI took is never sent twice.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { PROMPT_NOT_DELIVERED_REASON } from '@plusplusoneplusplus/coc-shared/coc';

vi.mock('../../../src/agents/claude-cli/runtime', async importOriginal => ({
    ...await importOriginal<typeof import('../../../src/agents/claude-cli/runtime')>(),
    loadClaudeRuntime: vi.fn(),
}));

import { ClaudeSDKService } from '../../../src/agents/claude-sdk-service';
import { createClaudeTurn } from '@plusplusoneplusplus/coc-native';
import { loadClaudeRuntime } from '../../../src/agents/claude-cli/runtime';
import { resetSDKLogger } from '../../../src/agents/logger';

const mockDynamicImport = vi.mocked(loadClaudeRuntime);

const SESSION = 'sess-after-stop';
type Frame = Record<string, unknown>;

const taken = (uuid: string): Frame[] => [
    { type: 'command_lifecycle', command_uuid: uuid, state: 'queued', session_id: SESSION },
    { type: 'command_lifecycle', command_uuid: uuid, state: 'started', session_id: SESSION },
];
const reply = (uuid: string, text: string): Frame[] => [
    ...taken(uuid),
    { type: 'assistant', session_id: SESSION, user_message_uuid: uuid, user_message_uuids: [uuid], message: { content: [{ type: 'text', text }] } },
    { type: 'result', subtype: 'success', session_id: SESSION, result: text, user_message_uuid: uuid, user_message_uuids: [uuid] },
];

/**
 * Fake `query()`: one attempt per call. Each attempt reads the prompt it was
 * sent, then yields the frames its script builds from that prompt's uuid.
 */
function makeFake(attempts: Array<(uuid: string) => Frame[]>) {
    const prompts: Array<Record<string, unknown>> = [];
    const queryFn = vi.fn((callOptions: { prompt: AsyncIterable<Record<string, unknown>> }) => {
        const script = attempts[queryFn.mock.calls.length - 1] ?? (() => []);
        const iterator = callOptions.prompt[Symbol.asyncIterator]();
        return {
            [Symbol.asyncIterator]() {
                return (async function* () {
                    const first = await iterator.next();
                    if (first.done) return;
                    prompts.push(first.value);
                    for (const frame of script(String(first.value.uuid))) yield frame;
                })();
            },
            return: async (v?: unknown) => ({ done: true as const, value: v }),
        };
    });
    return { queryFn, prompts };
}

describe('ClaudeSDKService prompt delivery', () => {
    let svc: ClaudeSDKService;

    beforeEach(() => {
        svc = new ClaudeSDKService();
        mockDynamicImport.mockReset();
    });

    afterEach(() => {
        resetSDKLogger();
        svc.dispose();
    });

    it('resends once when a session resumed right after Stop ends before taking the prompt', async () => {
        const fake = makeFake([() => [], uuid => reply(uuid, 'picked it up')]);
        mockDynamicImport.mockResolvedValue({ query: fake.queryFn });

        const result = await svc.sendMessage({ prompt: 'message after Stop', sessionId: SESSION });

        expect(result).toMatchObject({ success: true, response: 'picked it up', sessionId: SESSION });
        expect(fake.queryFn).toHaveBeenCalledTimes(2);
        expect(fake.queryFn.mock.calls.map(call => (call[0] as any).options.resume)).toEqual([SESSION, SESSION]);
        // The same prompt, alone, on each attempt.
        expect(fake.prompts.map(p => (p.message as any).content)).toEqual(['message after Stop', 'message after Stop']);
        expect(fake.prompts[0].uuid).not.toBe(fake.prompts[1].uuid);
    });

    it('reports an error, not success, when both attempts end with an empty result', async () => {
        const emptyResult = () => [{ type: 'result', subtype: 'success', session_id: SESSION }];
        const fake = makeFake([emptyResult, emptyResult, uuid => reply(uuid, 'never asked for')]);
        mockDynamicImport.mockResolvedValue({ query: fake.queryFn });

        const result = await svc.sendMessage({ prompt: 'message after Stop', sessionId: SESSION });

        expect(result.success).toBe(false);
        expect(result.error).toBe(PROMPT_NOT_DELIVERED_REASON);
        expect(result.response).toBeUndefined();
        expect(fake.queryFn).toHaveBeenCalledTimes(2);
    });

    it('does not count an old result stamped for another prompt', async () => {
        const oldResult = () => [{
            type: 'result', subtype: 'success', session_id: SESSION, result: 'answer to an earlier message',
            user_message_uuid: 'earlier', user_message_uuids: ['earlier'],
        }];
        const fake = makeFake([oldResult, uuid => reply(uuid, 'fresh answer')]);
        mockDynamicImport.mockResolvedValue({ query: fake.queryFn });

        const result = await svc.sendMessage({ prompt: 'new message', sessionId: SESSION });

        expect(result).toMatchObject({ success: true, response: 'fresh answer' });
        expect(fake.queryFn).toHaveBeenCalledTimes(2);
    });

    it('never resends a prompt the CLI took, even when the reply is empty', async () => {
        const fake = makeFake([uuid => [
            ...taken(uuid),
            { type: 'result', subtype: 'success', session_id: SESSION, user_message_uuid: uuid, user_message_uuids: [uuid] },
        ]]);
        mockDynamicImport.mockResolvedValue({ query: fake.queryFn });

        const result = await svc.sendMessage({ prompt: 'just do it quietly', sessionId: SESSION });

        expect(result).toMatchObject({ success: true, response: '' });
        expect(fake.queryFn).toHaveBeenCalledTimes(1);
    });

    it('does not resend after Stop', async () => {
        const controller = new AbortController();
        const fake = makeFake([() => { controller.abort(); return []; }]);
        mockDynamicImport.mockResolvedValue({ query: fake.queryFn });

        await svc.sendMessage({ prompt: 'stopped', sessionId: SESSION, signal: controller.signal });

        expect(fake.queryFn).toHaveBeenCalledTimes(1);
    });
});

/** Feeds frames to a native Claude turn for prompt `p1`. */
function deliveryOf(...frames: Frame[]) {
    const turn = createClaudeTurn('p1', SESSION, false);
    for (const frame of frames) {
        turn.push(JSON.stringify(frame));
        turn.process();
    }
    return turn;
}

describe('Claude prompt delivery', () => {
    it('takes the CLI lifecycle "started" for this prompt as delivery', () => {
        expect(deliveryOf({ type: 'command_lifecycle', command_uuid: 'p1', state: 'queued' }).accepted).toBe(false);
        const turn = deliveryOf(
            { type: 'command_lifecycle', command_uuid: 'p1', state: 'queued' },
            { type: 'command_lifecycle', command_uuid: 'p1', state: 'started' },
        );
        expect(turn.accepted).toBe(true);
        // stamped: the transcript holds the prompt under its uuid
        expect(turn.userMessageEventId).toBe('p1');
    });

    it('ignores a cancelled lifecycle and unstamped content once the CLI stamps frames', () => {
        const turn = deliveryOf(
            { type: 'command_lifecycle', command_uuid: 'p1', state: 'cancelled' },
            { type: 'assistant', message: { content: [{ type: 'text', text: 'old' }] } },
            { type: 'result', subtype: 'success', result: 'old' },
        );
        expect(turn.accepted).toBe(false);
    });

    it('judges a CLI that stamps nothing by its reply, not by a synthetic message', () => {
        const synthetic = deliveryOf(
            { type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }] } },
            { type: 'result', subtype: 'success', result: '' },
        );
        expect(synthetic.accepted).toBe(false);

        const real = deliveryOf({ type: 'assistant', message: { model: 'claude', content: [{ type: 'text', text: 'hi' }] } });
        expect(real.accepted).toBe(true);
        // taken on reply content alone: no proof the transcript holds this uuid
        expect(real.userMessageEventId).toBeNull();
    });
});
