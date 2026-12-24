import { describe, expect, it, vi } from 'vitest';
import { chatEventsFrontRegistration } from '../../../src/server/processes/front-chat-events';

function setup(process?: object) {
    const onProcessChange = vi.fn();
    const updateTaskDisplayName = vi.fn();
    const broadcastProcessEvent = vi.fn();
    const { events: registered } = chatEventsFrontRegistration({
        store: { onProcessChange, getProcess: async () => process } as never,
        bridge: { updateTaskDisplayName }, getWsServer: () => ({ broadcastProcessEvent }) as never,
    });
    const events = Object.fromEntries(Object.entries(registered!).map(([name, event]) => [name, event.handle])) as Record<string, (event: Record<string, string>) => void | Promise<void>>;
    return { events, onProcessChange, updateTaskDisplayName, broadcastProcessEvent };
}

describe('changes the Rust front made to a chat', () => {
    it('announces the stored chat, and renames its queue task', async () => {
        const chat = { id: 'queue_a', customTitle: 'Mine', title: 'Generated' };
        const { events, onProcessChange, updateTaskDisplayName } = setup(chat);
        await events['chat-changed']({ chatId: 'queue_a', change: 'updated' });
        expect(onProcessChange).toHaveBeenCalledWith({ type: 'process-updated', process: chat });
        expect(updateTaskDisplayName).not.toHaveBeenCalled();
        await events['chat-changed']({ chatId: 'queue_a', change: 'renamed' });
        expect(updateTaskDisplayName).toHaveBeenCalledWith('queue_a', 'Mine', { customTitle: 'Mine' });
    });

    it('falls back to the generated title once the name is cleared', async () => {
        const { events, updateTaskDisplayName } = setup({ id: 'queue_a', title: 'Generated' });
        await events['chat-changed']({ chatId: 'queue_a', change: 'renamed' });
        expect(updateTaskDisplayName).toHaveBeenCalledWith('queue_a', 'Generated', { customTitle: '' });
    });

    it('says nothing of a chat that is gone', async () => {
        const { events, onProcessChange } = setup();
        await events['chat-changed']({ chatId: 'gone', change: 'renamed' });
        expect(onProcessChange).not.toHaveBeenCalled();
    });

    it('announces a deleted batch without per-chat events', async () => {
        const { events, onProcessChange, broadcastProcessEvent } = setup();
        const ids = Array.from({ length: 50 }, (_, i) => `chat-${i}`);
        await events['chats-deleted']({ ids: JSON.stringify(ids) });
        expect(onProcessChange).toHaveBeenCalledOnce();
        expect(onProcessChange).toHaveBeenCalledWith({ type: 'processes-removed', processIds: ids });
        expect(broadcastProcessEvent).not.toHaveBeenCalled();
    });

    it.each([
        ['pinned', { type: 'turn-pinned', pinnedAt: 'T' }], ['unpinned', { type: 'turn-pinned', pinnedAt: null }],
        ['archived', { type: 'turn-archived', archived: true }], ['unarchived', { type: 'turn-archived', archived: false }],
    ])('tells the pages a message was %s', (mark, event) => {
        const { events, broadcastProcessEvent } = setup();
        void events['message-marked']({ chatId: 'c', turnIndex: '3', mark, at: 'T' });
        expect(broadcastProcessEvent).toHaveBeenCalledWith({ ...event, processId: 'c', turnIndex: 3 });
    });
});
