import { describe, it, expect } from 'vitest';
import { keepLongerTurns } from '../../../../src/react/features/chat/conversation/chatConversationUtils';
import type { ClientConversationTurn } from '../../../../src/react/types/dashboard';

const assistant = (content: string, extra: Partial<ClientConversationTurn> = {}): ClientConversationTurn =>
    ({ role: 'assistant', content, turnIndex: 1, timeline: [{ type: 'content', content } as any], ...extra });

describe('keepLongerTurns', () => {
    it('keeps the longer reply on screen when the stored copy is only its first chunk', () => {
        const shown = assistant('The last leaf fell.');
        const { turns, stale } = keepLongerTurns([shown], [assistant('The last', { streaming: true })]);
        expect(turns[0].content).toBe('The last leaf fell.');
        expect(turns[0].timeline).toBe(shown.timeline);
        expect(turns[0].streaming).toBeUndefined();
        expect(stale).toEqual([1]);
    });

    it('takes the stored copy when it is as long or longer', () => {
        const stored = assistant('The last leaf fell. Then snow.');
        expect(keepLongerTurns([assistant('The last leaf fell.')], [stored])).toEqual({ turns: [stored], stale: [] });
    });

    it('takes a shorter stored copy that is a real rewrite', () => {
        const stored = assistant('Rewritten');
        expect(keepLongerTurns([assistant('The last leaf fell.')], [stored])).toEqual({ turns: [stored], stale: [] });
    });
});
