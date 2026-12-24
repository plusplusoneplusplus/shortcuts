import { describe, expect, it, vi } from 'vitest';
import { chatMessagesFrontRegistration, type FrontChatMessageDeps } from '../../../src/server/processes/front-chat-messages';

function setup(over: Partial<FrontChatMessageDeps['chatMessages']> = {}) {
    const chatMessages = { messageSettings: vi.fn(), steerOnce: vi.fn(async () => true), prepareWorkspace: vi.fn(async () => {}), deliverPrepared: vi.fn(), ...over };
    return { chatMessages, queries: chatMessagesFrontRegistration({ chatMessages, queueLink: undefined }).queries! };
}

describe('what coc-server asks before it gives a chat a message', () => {
    it('is told why the sandbox of the chat cannot come back', async () => {
        const ready = setup();
        expect(await ready.queries['message-prepare']({ workspaceId: 'sandbox-1' })).toEqual({});
        expect(ready.chatMessages.prepareWorkspace).toHaveBeenCalledWith('sandbox-1');
        const gone = setup({ prepareWorkspace: async () => { throw new Error('The sandbox is gone'); } });
        expect(await gone.queries['message-prepare']({ workspaceId: 'sandbox-1' })).toEqual({ refused: 'The sandbox is gone' });
    });

    it('steers a message with the chat that sent it', async () => {
        const { chatMessages, queries } = setup();
        const message = { chatId: 'queue_b', workspaceId: 'ws', receipt: 'r', content: 'go on' };
        const relayFrom = { processId: 'queue_a' };
        expect(await queries['message-steer']({ ...message, relayFrom })).toBe(true);
        expect(await queries['message-steer']({ ...message, relayFrom: null })).toBe(true);
        expect(chatMessages.steerOnce.mock.calls).toEqual([['queue_b', 'ws', 'r', 'go on', relayFrom], ['queue_b', 'ws', 'r', 'go on', undefined]]);
        expect(await queries['message-steer']({ ...message, content: '' })).toBeUndefined();
    });
});
