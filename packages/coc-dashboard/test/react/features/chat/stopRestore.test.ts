import { describe, it, expect, vi } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { ChatSchema, ChatState, StopChatResponseSchema } from '@plusplusoneplusplus/coc-api';
import { composerTextAfterStop, stopChatAndCollectRestored, stopRestoreNotice } from '../../../../src/react/features/chat/stopRestore';

describe('Stop restores queued messages to the composer', () => {
    it('puts queued text after the current draft, oldest first', () => {
        expect(composerTextAfterStop('  half typed ', ['fix the docs', ' run lint '])).toBe('half typed\n\nfix the docs\n\nrun lint');
    });

    it('keeps one copy when Stop restores a send that is still awaiting confirmation', () => {
        expect(composerTextAfterStop('draft', ['draft', 'next'], 'draft')).toBe('draft\n\nnext');
        expect(composerTextAfterStop('new draft', ['sent'], 'sent')).toBe('new draft\n\nsent');
        expect(composerTextAfterStop('same', ['same', 'same'], 'same')).toBe('same\n\nsame');
    });

    it('uses only the queued text when the composer is empty, skipping blanks', () => {
        expect(composerTextAfterStop('', ['one', '  ', 'two'])).toBe('one\n\ntwo');
    });

    it('says how many messages came back', () => {
        expect(stopRestoreNotice(1)).toBe('Stopped. Your queued message is back in the message box.');
        expect(stopRestoreNotice(2)).toBe('Stopped. Your 2 queued messages are back in the message box.');
    });

    it('stops over ChatService and returns the queued text StopChat dropped', async () => {
        const stopChat = vi.fn()
            .mockResolvedValueOnce(create(StopChatResponseSchema, { chat: create(ChatSchema, { id: 'c1', state: ChatState.IDLE }), restoredMessages: ['fix the docs', 'run lint'] }))
            .mockResolvedValueOnce(create(StopChatResponseSchema, { chat: create(ChatSchema, { id: 'c2', state: ChatState.IDLE }) }));
        expect(await stopChatAndCollectRestored({ stopChat } as never, 'c1')).toEqual(['fix the docs', 'run lint']);
        expect(stopChat).toHaveBeenCalledWith({ id: 'c1' });
        // Nothing the user typed was queued (or only CoC's own messages were): nothing comes back.
        expect(await stopChatAndCollectRestored({ stopChat } as never, 'c2')).toEqual([]);
    });
});
