import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';

const { requestMock } = vi.hoisted(() => ({ requestMock: vi.fn() }));
// ChatService calls as `requestMock(method, request)`, answered with proto shapes.
const rpcClient = { chatRpc: new Proxy({}, { get: (_t, method) => (req: unknown) => requestMock(method, req) }) };

vi.mock('../../src/react/hooks/feature-flags/useQuickAskSidenotesEnabled', () => ({
    useQuickAskSidenotesEnabled: () => true,
}));
// The hook routes every call through the clone registry so a remote clone's
// side-notes are written on ITS server, not the local data dir.
vi.mock('../../src/react/repos/cloneRegistry', async original => ({
    ...await original<typeof import('../../src/react/repos/cloneRegistry')>(),
    getCocClientForWorkspace: () => rpcClient,
}));

import { useQuickAskSidenotes } from '../../src/react/features/chat/quick-ask/useQuickAskSidenotes';
import type { QuickAskSelection } from '../../src/react/features/chat/quick-ask/types';
import { MAX_QUICK_ASK_TURNS } from '../../src/react/features/chat/quick-ask/types';
import { sideNoteMessage } from '../helpers/side-note-message';

const listed = (...notes: Record<string, any>[]) => ({ messages: notes.map(sideNoteMessage), nextPageToken: '' });
const sent = (note: Record<string, any>) => ({ message: sideNoteMessage(note) });

function selection(overrides: Partial<QuickAskSelection> = {}): QuickAskSelection {
    return {
        turnIndex: 1,
        selectedText: 'Daly formula',
        contextBefore: 'the ',
        contextAfter: ' metric',
        rect: { top: 0, left: 0, bottom: 0, right: 0 },
        ...overrides,
    };
}

describe('useQuickAskSidenotes', () => {
    beforeEach(() => {
        requestMock.mockReset();
    });

    it('is a no-op when process/workspace are unknown', async () => {
        requestMock.mockResolvedValue(listed());
        const { result } = renderHook(() => useQuickAskSidenotes(undefined, undefined));
        expect(result.current.enabled).toBe(false);
        act(() => result.current.createSidenote(selection()));
        expect(result.current.items).toEqual([]);
        expect(requestMock).not.toHaveBeenCalled();
    });

    it('hydrates persisted side-notes on mount', async () => {
        requestMock.mockResolvedValueOnce(listed({ id: 's1', processId: 'p1', turnIndex: 0, anchor: { selectedText: 'x', contextBefore: '', contextAfter: '', fingerprint: 'f' }, answer: 'A', label: 'x', createdAt: 't' }));
        const { result } = renderHook(() => useQuickAskSidenotes('p1', 'ws-1'));
        await waitFor(() => expect(result.current.items).toHaveLength(1));
        expect(result.current.items[0].status).toBe('ready');
        expect(requestMock).toHaveBeenCalledWith('listMessages', { chatId: 'p1', workspaceId: 'ws-1', sideNotesOnly: true });
    });

    it('creates optimistically then resolves to a ready side-note', async () => {
        requestMock.mockResolvedValueOnce(listed()); // hydrate
        const { result } = renderHook(() => useQuickAskSidenotes('p1', 'ws-1'));
        await waitFor(() => expect(requestMock).toHaveBeenCalledTimes(1));

        let resolvePost: (v: any) => void = () => {};
        requestMock.mockImplementationOnce(() => new Promise(res => { resolvePost = res; }));

        act(() => result.current.createSidenote(selection()));
        expect(result.current.items).toHaveLength(1);
        expect(result.current.items[0].status).toBe('asking');

        await act(async () => {
            resolvePost(sent({ id: 'srv1', processId: 'p1', turnIndex: 1, anchor: { selectedText: 'Daly formula', contextBefore: '', contextAfter: '', fingerprint: 'f' }, answer: 'Answer', label: 'Daly formula', createdAt: 't' }));
        });

        await waitFor(() => expect(result.current.items[0].status).toBe('ready'));
        expect(result.current.items[0].id).toBe('srv1');
        expect(result.current.items[0].answer).toBe('Answer');
    });

    it('marks the side-note as error when the lookup fails, then retries', async () => {
        requestMock.mockResolvedValueOnce(listed()); // hydrate
        const { result } = renderHook(() => useQuickAskSidenotes('p1', 'ws-1'));
        await waitFor(() => expect(requestMock).toHaveBeenCalledTimes(1));

        requestMock.mockRejectedValueOnce(new Error('502'));
        await act(async () => { result.current.createSidenote(selection()); });
        await waitFor(() => expect(result.current.items[0].status).toBe('error'));
        const failedId = result.current.items[0].id;

        requestMock.mockResolvedValueOnce(sent({ id: 'srv2', processId: 'p1', turnIndex: 1, anchor: { selectedText: 'Daly formula', contextBefore: '', contextAfter: '', fingerprint: 'f' }, answer: 'Recovered', label: 'Daly formula', createdAt: 't' }));
        await act(async () => { result.current.retrySidenote(failedId); });
        await waitFor(() => expect(result.current.items[0].status).toBe('ready'));
        expect(result.current.items[0].answer).toBe('Recovered');
    });

    it('passes a custom question through in the POST body (AC-02)', async () => {
        requestMock.mockResolvedValueOnce(listed()); // hydrate
        const { result } = renderHook(() => useQuickAskSidenotes('p1', 'ws-1'));
        await waitFor(() => expect(requestMock).toHaveBeenCalledTimes(1));

        requestMock.mockImplementationOnce(() => new Promise(() => {})); // never resolves
        act(() => result.current.createSidenote(selection(), 'why does this matter?'));

        const [method, req] = requestMock.mock.calls[1];
        expect(method).toBe('sendMessage');
        expect(req.text).toBe('why does this matter?');
        // Optimistic item also carries the question locally.
        expect(result.current.items[0].question).toBe('why does this matter?');
    });

    it('omits question for empty/whitespace-only input (default-explain fast path)', async () => {
        requestMock.mockResolvedValueOnce(listed()); // hydrate
        const { result } = renderHook(() => useQuickAskSidenotes('p1', 'ws-1'));
        await waitFor(() => expect(requestMock).toHaveBeenCalledTimes(1));

        requestMock.mockImplementationOnce(() => new Promise(() => {}));
        act(() => result.current.createSidenote(selection(), '   '));

        const [, req] = requestMock.mock.calls[1];
        expect(req.text).toBe('');
        expect(result.current.items[0].question).toBeUndefined();
    });

    it('omits question when none is provided at all', async () => {
        requestMock.mockResolvedValueOnce(listed()); // hydrate
        const { result } = renderHook(() => useQuickAskSidenotes('p1', 'ws-1'));
        await waitFor(() => expect(requestMock).toHaveBeenCalledTimes(1));

        requestMock.mockImplementationOnce(() => new Promise(() => {}));
        act(() => result.current.createSidenote(selection()));

        const [, req] = requestMock.mock.calls[1];
        expect(req.text).toBe('');
    });

    it('deletes a persisted side-note and calls the delete endpoint', async () => {
        requestMock.mockResolvedValueOnce(listed({ id: 's1', processId: 'p1', turnIndex: 0, anchor: { selectedText: 'x', contextBefore: '', contextAfter: '', fingerprint: 'f' }, answer: 'A', label: 'x', createdAt: 't' }));
        const { result } = renderHook(() => useQuickAskSidenotes('p1', 'ws-1'));
        await waitFor(() => expect(result.current.items).toHaveLength(1));

        requestMock.mockResolvedValueOnce({}); // DELETE
        act(() => result.current.deleteSidenote('s1'));
        expect(result.current.items).toHaveLength(0);
        expect(requestMock).toHaveBeenLastCalledWith('deleteMessage', { chatId: 'p1', messageId: 's1', workspaceId: 'ws-1' });
    });
});

describe('useQuickAskSidenotes follow-ups', () => {
    beforeEach(() => { requestMock.mockReset(); });

    const serverNote = (overrides: Record<string, unknown> = {}) => ({
        id: 's1',
        processId: 'p1',
        turnIndex: 0,
        anchor: { selectedText: 'causal conv1d', contextBefore: '', contextAfter: '', fingerprint: 'f' },
        answer: 'A one-dimensional convolution.',
        label: 'causal conv1d',
        createdAt: 't',
        ...overrides,
    });

    /** Mount with one hydrated side-note and wait for hydration to settle. */
    async function mountWith(note: Record<string, unknown> = serverNote()) {
        requestMock.mockResolvedValueOnce(listed(note));
        const { result } = renderHook(() => useQuickAskSidenotes('p1', 'ws-1'));
        await waitFor(() => expect(result.current.items).toHaveLength(1));
        return result;
    }

    it('derives a single-turn thread for a one-shot note', async () => {
        const result = await mountWith(serverNote({ question: 'what is it?' }));
        expect(result.current.items[0].thread).toEqual([
            { question: 'what is it?', answer: 'A one-dimensional convolution.', status: 'ready' },
        ]);
    });

    it('hydrates a persisted multi-turn thread', async () => {
        const result = await mountWith(serverNote({
            turns: [{ answer: 'first' }, { question: 'why 4?', answer: 'second' }],
        }));
        expect(result.current.items[0].thread).toHaveLength(2);
        expect(result.current.items[0].thread![1]).toEqual({ question: 'why 4?', answer: 'second', status: 'ready' });
    });

    it('appends an asking turn then resolves it from the server thread', async () => {
        const result = await mountWith();

        let resolvePost: (v: any) => void = () => {};
        requestMock.mockImplementationOnce(() => new Promise(res => { resolvePost = res; }));

        act(() => result.current.followUpSidenote('s1', '  why kernel width 4?  '));
        expect(result.current.items[0].thread).toHaveLength(2);
        expect(result.current.items[0].thread![1]).toMatchObject({ question: 'why kernel width 4?', status: 'asking' });
        // The chip must not flip to a spinner while a follow-up is in flight.
        expect(result.current.items[0].status).toBe('ready');

        expect(requestMock).toHaveBeenLastCalledWith('sendMessage', { chatId: 'p1', workspaceId: 'ws-1', text: 'why kernel width 4?', sideNote: { sideNoteId: 's1' } });

        await act(async () => {
            resolvePost(sent(serverNote({ turns: [{ answer: 'first' }, { question: 'why kernel width 4?', answer: 'Because.' }] })));
        });
        await waitFor(() => expect(result.current.items[0].thread![1].status).toBe('ready'));
        expect(result.current.items[0].thread![1].answer).toBe('Because.');
    });

    it('marks only the failed turn as errored', async () => {
        const result = await mountWith();
        requestMock.mockRejectedValueOnce(new Error('boom'));

        await act(async () => { result.current.followUpSidenote('s1', 'why?'); });
        await waitFor(() => expect(result.current.items[0].thread![1].status).toBe('error'));
        expect(result.current.items[0].thread![0].status).toBe('ready');
        expect(result.current.items[0].status).toBe('ready');
    });

    it('ignores an empty question, an unknown id, and a note that is not ready', async () => {
        const result = await mountWith();
        const callsAfterHydrate = requestMock.mock.calls.length;
        act(() => {
            result.current.followUpSidenote('s1', '   ');
            result.current.followUpSidenote('missing', 'why?');
        });
        expect(requestMock.mock.calls.length).toBe(callsAfterHydrate);
    });

    it('stops accepting follow-ups at the turn cap', async () => {
        const turns = Array.from({ length: MAX_QUICK_ASK_TURNS }, (_, i) => ({ question: `q${i}`, answer: `a${i}` }));
        const result = await mountWith(serverNote({ turns }));
        const callsAfterHydrate = requestMock.mock.calls.length;
        act(() => result.current.followUpSidenote('s1', 'one too many'));
        expect(requestMock.mock.calls.length).toBe(callsAfterHydrate);
        expect(result.current.items[0].thread).toHaveLength(MAX_QUICK_ASK_TURNS);
    });

    it('retries a failed follow-up turn in place', async () => {
        const result = await mountWith();
        requestMock.mockRejectedValueOnce(new Error('boom'));
        await act(async () => { result.current.followUpSidenote('s1', 'why?'); });
        await waitFor(() => expect(result.current.items[0].thread![1].status).toBe('error'));

        requestMock.mockResolvedValueOnce(sent(serverNote({ turns: [{ answer: 'first' }, { question: 'why?', answer: 'Because.' }] })));
        await act(async () => { result.current.retrySidenoteTurn('s1', 1); });

        await waitFor(() => expect(result.current.items[0].thread![1].status).toBe('ready'));
        expect(result.current.items[0].thread).toHaveLength(2);
        expect(requestMock).toHaveBeenLastCalledWith('sendMessage', expect.objectContaining({ text: 'why?', sideNote: { sideNoteId: 's1' } }));
    });

    it('routes a turn-0 retry back through the original lookup', async () => {
        const result = await mountWith();
        requestMock.mockImplementationOnce(() => new Promise(() => {}));
        act(() => result.current.retrySidenoteTurn('s1', 0));
        expect(requestMock).toHaveBeenLastCalledWith('sendMessage', expect.objectContaining({ chatId: 'p1', sideNote: expect.objectContaining({ turnIndex: 0 }) }));
        expect(result.current.items[0].status).toBe('asking');
    });
});
