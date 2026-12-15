/**
 * StopChat hands back the user's queued text (`restored_messages`), and the
 * generated chat schema keeps it next to fields main added alongside it
 * (decision cards, DeleteMessage for queued messages, side-note messages): both sides of the
 * generated chat_pb.ts must survive regeneration.
 */
import { describe, it, expect, vi } from 'vitest';
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import { ChatDecisionSchema, ChatListDetailSchema, DeleteMessageResponseSchema, MessageSchema, Role, StopChatResponseSchema, ChatSchema, ChatState } from '../src/gen/coc/v1/chat_pb';
import { SideNoteSchema } from '../src/gen/coc/v1/side_note_pb';
import { createChatSettingsFacade } from '../src/chat-settings-compat';

describe('StopChat restored messages', () => {
    it('round-trips restored_messages and decision cards on the wire', () => {
        const stop = create(StopChatResponseSchema, { chat: create(ChatSchema, { id: 'c1', state: ChatState.IDLE }), restoredMessages: ['fix the docs', 'run lint'] });
        expect(fromBinary(StopChatResponseSchema, toBinary(StopChatResponseSchema, stop)).restoredMessages).toEqual(['fix the docs', 'run lint']);
        const detail = create(ChatListDetailSchema, { decisions: [create(ChatDecisionSchema, { id: 'dec_1', question: 'Ship?', state: 'open' })] });
        expect(fromBinary(ChatListDetailSchema, toBinary(ChatListDetailSchema, detail)).decisions.map(d => d.id)).toEqual(['dec_1']);
        // DeleteMessage now also drops one queued message and returns its text
        // (main folded DeleteQueuedMessage into it); Stop's field sits beside it.
        const dropped = create(DeleteMessageResponseSchema, { text: 'Later', messagesRemoved: 0 });
        expect(fromBinary(DeleteMessageResponseSchema, toBinary(DeleteMessageResponseSchema, dropped))).toMatchObject({ text: 'Later', messagesRemoved: 0 });
        // Quick Ask side notes are ROLE_SIDE_NOTE messages now.
        const note = create(MessageSchema, { id: 'sn_1', chatId: 'c1', role: Role.SIDE_NOTE, sideNote: create(SideNoteSchema, { turnIndex: 2, label: 'the cache' }) });
        expect(fromBinary(MessageSchema, toBinary(MessageSchema, note))).toMatchObject({ role: Role.SIDE_NOTE, sideNote: { turnIndex: 2, label: 'the cache' } });
    });

    it('returns the restored text from cancel, and none when Stop dropped nothing', async () => {
        const stopChat = vi.fn()
            .mockResolvedValueOnce(create(StopChatResponseSchema, { chat: create(ChatSchema, { id: 'c1', state: ChatState.IDLE }), restoredMessages: ['typed while running'] }))
            .mockResolvedValueOnce(create(StopChatResponseSchema, { chat: create(ChatSchema, { id: 'c2', state: ChatState.IDLE }) }));
        const facade = createChatSettingsFacade({ stopChat } as never);
        expect((await facade.cancel('c1')).restoredMessages).toEqual(['typed while running']);
        expect((await facade.cancel('c2')).restoredMessages).toEqual([]);
        expect(stopChat).toHaveBeenCalledWith({ id: 'c1' });
    });
});
