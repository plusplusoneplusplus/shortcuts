import { describe, expect, it, vi } from 'vitest';

const { sendMessage } = vi.hoisted(() => ({ sendMessage: vi.fn() }));
vi.mock('../../../src/react/repos/cloneRegistry', async original => ({
    ...await original<typeof import('../../../src/react/repos/cloneRegistry')>(),
    getCocClientForWorkspace: () => ({ chatRpc: { sendMessage } }),
}));

import { quickAskAnswer, sideNoteFromMessage } from '../../../src/react/features/chat/quick-ask/sideNoteRpc';
import { sideNoteMessage } from '../../helpers/side-note-message';

describe('sideNoteRpc', () => {
    it('reads a ROLE_SIDE_NOTE message as the UI side note', () => {
        const note = sideNoteFromMessage(sideNoteMessage({
            id: 's1', processId: 'p1', turnIndex: 2, answer: 'A',
            anchor: { selectedText: 'x', fingerprint: 'f' }, label: 'x', question: 'q',
            turns: [{ question: 'q', answer: 'A' }, { question: 'why?', answer: 'B' }],
        }));
        expect(note).toEqual({
            id: 's1', processId: 'p1', turnIndex: 2,
            anchor: { selectedText: 'x', contextBefore: '', contextAfter: '', fingerprint: 'f' },
            question: 'q', answer: 'A', label: 'x',
            turns: [{ question: 'q', answer: 'A' }, { question: 'why?', answer: 'B' }],
            createdAt: '',
        });
    });

    it('asks Quick Ask as SendMessage side_note with no chat and reads the answer', async () => {
        sendMessage.mockResolvedValueOnce({ message: sideNoteMessage({ answer: 'It plots throughput.', model: 'm1' }) });
        const signal = new AbortController().signal;
        const res = await quickAskAnswer('ws-1', { image: 'data:image/png;base64,AA', question: 'what?', history: [{ answer: 'prev' }] }, { signal });
        expect(res).toEqual({ answer: 'It plots throughput.', model: 'm1' });
        expect(sendMessage).toHaveBeenCalledWith({
            workspaceId: 'ws-1',
            text: 'what?',
            sideNote: { anchor: { selectedText: '', contextBefore: '', contextAfter: '' }, history: [{ answer: 'prev' }], image: 'data:image/png;base64,AA' },
        }, { signal });
    });
});
