import { describe, expect, it, vi } from 'vitest';
import { createProcessEventBus, type ConversationTurn } from '@plusplusoneplusplus/forge';
import { SessionEventBridge, type CopilotSessionEvent } from '../../../src/server/canvas-extensions/session-events';

function conversation() {
    const bus = createProcessEventBus();
    const turns: ConversationTurn[] = [];
    let status: 'running' | 'completed' = 'completed';
    const events: CopilotSessionEvent[] = [];
    const bridge = new SessionEventBridge({
        subscribe: listener => bus.onProcessOutput('p', listener),
        read: async () => ({ status, model: 'model-a', turns: structuredClone(turns) }),
    }, event => events.push(event));
    const add = (role: 'user' | 'assistant', content: string) => {
        turns.push({ role, content, turnIndex: turns.length, timestamp: new Date(), timeline: [] } as ConversationTurn);
        return turns.length - 1;
    };
    /** One CoC turn answering `prompt`, ending with `complete`. */
    const turn = async (prompt: string, answer: string, finalStatus: 'completed' | 'failed' | 'cancelled' = 'completed') => {
        const user = add('user', prompt);
        status = 'running';
        bus.emitProcessEvent('p', { type: 'message-queued', turnIndex: user, deliveryMode: 'enqueue', delivered: 'queued', queuePosition: 0 });
        bus.emitProcessOutput('p', answer);
        add('assistant', answer);
        status = 'completed';
        bus.emitProcessComplete('p', finalStatus, '1ms');
        await vi.waitFor(() => expect(events.at(-1)?.type).toBe('session.idle'));
        await new Promise(resolve => setTimeout(resolve, 0));
        return user;
    };
    return { bus, bridge, events, turn, add };
}

describe('SessionEventBridge', () => {
    it('chains non-ephemeral events by parentId and keeps following later turns', async () => {
        const { events, turn, bridge } = conversation();
        await turn('one', 'first');
        await turn('two', 'second');
        bridge.dispose();
        expect(events.filter(event => event.type === 'assistant.message').map(event => event.data.content)).toEqual(['first', 'second']);
        expect(events.filter(event => event.type === 'user.message').map(event => event.data.content)).toEqual(['one', 'two']);
        const persisted = events.filter(event => !event.ephemeral);
        persisted.slice(1).forEach((event, index) => expect(event.parentId).toBe(persisted[index].id));
        expect(events.find(event => event.type === 'assistant.message_delta')).toMatchObject({
            ephemeral: true, data: { deltaContent: 'first' },
        });
    });

    it('answers sendAndWait with the turn that follows the delivered message, not an earlier one', async () => {
        const { bridge, turn, events } = conversation();
        let deliver!: (value: { turnIndex: number; content: string }) => void;
        const reply = bridge.waitForReply(new Promise(resolve => { deliver = resolve; }));
        let settled = false;
        void reply.then(() => { settled = true; });
        // A turn already running when the message arrives is buffered (-1) and must not answer it.
        await turn('someone else', 'not yours');
        deliver({ turnIndex: -1, content: 'mine' });
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(settled).toBe(false);
        await turn('mine', 'yours');
        const result = await reply;
        expect(result.response).toMatchObject({ type: 'assistant.message', data: { content: 'yours' } });
        expect(result.completionEventId).toBe(events.at(-1)!.id);
    });

    it('reports a cancelled turn as aborted and a failed turn as session.error', async () => {
        const { bridge, turn, events } = conversation();
        const cancelled = bridge.waitForReply(Promise.resolve({ turnIndex: 0, content: 'stop' }));
        await turn('stop', '', 'cancelled');
        expect((await cancelled).aborted).toBe(true);
        await turn('fail', 'partial', 'failed');
        expect(events.map(event => event.type)).toContain('session.error');
        expect(events.at(-1)).toMatchObject({ type: 'session.idle', ephemeral: true });
    });

    it('rejects a waiter whose send fails, or that is cancelled, and settles the rest on dispose', async () => {
        const { bridge } = conversation();
        await expect(bridge.waitForReply(Promise.reject(new Error('rejected')))).rejects.toThrow('rejected');
        const controller = new AbortController();
        const cancelled = bridge.waitForReply(new Promise(() => {}), controller.signal);
        controller.abort(new Error('cancelled'));
        await expect(cancelled).rejects.toThrow('cancelled');
        const pending = bridge.waitForReply(new Promise(() => {}));
        bridge.dispose();
        expect(await pending).toEqual({ aborted: true, completionEventId: '' });
        await expect(bridge.waitForReply(Promise.resolve({ turnIndex: 0, content: '' }))).rejects.toThrow('stopped');
    });

    it('splits model output around tool calls into CLI turns', async () => {
        const { bus, events, bridge } = conversation();
        bus.emitProcessEvent('p', { type: 'tool-start', toolCallId: 'a', toolName: 'view', parameters: {} });
        bus.emitProcessEvent('p', { type: 'tool-start', toolCallId: 'b', toolName: 'grep', parameters: {} });
        bus.emitProcessEvent('p', { type: 'tool-complete', toolCallId: 'a', toolName: 'view', result: 'ok' });
        bus.emitProcessEvent('p', { type: 'tool-complete', toolCallId: 'b', toolName: 'grep', result: 'ok' });
        bus.emitProcessOutput('p', 'done');
        bus.emitProcessComplete('p', 'completed', '1ms');
        await vi.waitFor(() => expect(events.at(-1)?.type).toBe('session.idle'));
        bridge.dispose();
        expect(events.filter(event => !event.ephemeral).map(event => event.type)).toEqual([
            'assistant.turn_start', 'assistant.message', 'tool.execution_start', 'tool.execution_start',
            'tool.execution_complete', 'tool.execution_complete', 'assistant.turn_end',
            'assistant.turn_start', 'assistant.message', 'assistant.turn_end',
        ]);
        expect(events.find(event => event.type === 'assistant.message')!.data.toolRequests).toEqual([
            { toolCallId: 'a', name: 'view', arguments: {} },
        ]);
    });
});
