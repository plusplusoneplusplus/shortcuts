/**
 * StopChat hands back the user's queued text (`restored_messages`; the
 * dashboard reads it straight from the ChatService answer), and the
 * generated chat schema keeps it next to fields main added alongside it
 * (decision cards, DeleteMessage for queued messages, side-note messages):
 * both sides of the generated chat_pb.ts must survive regeneration.
 */
import { describe, it, expect } from 'vitest';
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import { ChatDecisionSchema, ChatListDetailSchema, DeleteMessageResponseSchema, MessageSchema, Role, StopChatResponseSchema, ChatSchema, ChatState } from '../src/gen/coc/v1/chat_pb';
import { SideNoteSchema } from '../src/gen/coc/v1/side_note_pb';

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
});
