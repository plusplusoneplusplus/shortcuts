import { describe, it, expect, vi } from 'vitest';
vi.unmock('../../../src/react/api/rpc');
vi.unmock('../../../src/react/api/quickAsk');
import type { CocClient } from '../../../src/react/api/coc-client';
import { quickAskApi } from '../../../src/react/api/quickAsk';

const connectResponse = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const bodyOf = (fetchMock: ReturnType<typeof vi.fn>, call = 0) => {
    const body = fetchMock.mock.calls[call][1]?.body;
    return JSON.parse(typeof body === 'string' ? body : new TextDecoder().decode(body as Uint8Array));
};
const urlOf = (fetchMock: ReturnType<typeof vi.fn>, call = 0) => String(fetchMock.mock.calls[call][0]);
const clientAt = (baseUrl: string, fetchMock: ReturnType<typeof vi.fn>) =>
    ({ options: { baseUrl, apiBasePath: '/api', fetch: fetchMock } }) as unknown as CocClient;

const wireNote = {
    id: 'n1', chatId: 'p1', turnIndex: 2,
    anchor: { selectedText: 'Daly formula', contextBefore: 'the ', contextAfter: ' metric', fingerprint: 'f' },
    answer: 'It is...', label: 'Daly formula', model: 'm',
    turns: [{ answer: 'It is...' }, { question: 'why?', answer: 'Because' }],
    createdAt: '2026-12-15T00:00:00Z',
};

describe('quickAskApi over ChatService', () => {
    it('lists side-notes on the owner server in the old REST shape', async () => {
        const fetchMock = vi.fn().mockImplementation(async () => connectResponse({ sideNotes: [wireNote] }));
        const res = await quickAskApi('ws-1', clientAt('https://remote.test', fetchMock)).listSidenotes('p1');
        expect(urlOf(fetchMock)).toBe('https://remote.test/rpc/coc.v1.ChatService/ListSideNotes');
        expect(bodyOf(fetchMock)).toEqual({ chatId: 'p1', workspaceId: 'ws-1' });
        expect(res.sidenotes[0]).toEqual({
            id: 'n1', processId: 'p1', turnIndex: 2, anchor: wireNote.anchor, answer: 'It is...', label: 'Daly formula', model: 'm',
            turns: [{ answer: 'It is...' }, { question: 'why?', answer: 'Because' }], createdAt: '2026-12-15T00:00:00.000Z',
        });
    });

    it('creates, follows up and deletes by chat and side-note id', async () => {
        const fetchMock = vi.fn().mockImplementation(async () => connectResponse({ sideNote: wireNote }));
        const api = quickAskApi('ws-1', clientAt('', fetchMock));
        await api.createSidenote('p1', { turnIndex: 2, selectedText: 'Daly formula', contextBefore: 'the ', contextAfter: ' metric' });
        expect(urlOf(fetchMock, 0)).toBe('/rpc/coc.v1.ChatService/CreateSideNote');
        expect(bodyOf(fetchMock, 0)).toEqual({
            chatId: 'p1', workspaceId: 'ws-1', turnIndex: 2,
            anchor: { selectedText: 'Daly formula', contextBefore: 'the ', contextAfter: ' metric' },
        });
        await api.followUpSidenote('p1', 'n1', 'why?');
        expect(urlOf(fetchMock, 1)).toBe('/rpc/coc.v1.ChatService/ReplySideNote');
        expect(bodyOf(fetchMock, 1)).toEqual({ chatId: 'p1', workspaceId: 'ws-1', sideNoteId: 'n1', question: 'why?' });
        fetchMock.mockImplementation(async () => connectResponse({}));
        await api.deleteSidenote('p1', 'n1');
        expect(urlOf(fetchMock, 2)).toBe('/rpc/coc.v1.ChatService/DeleteSideNote');
    });

    it('asks a stateless question with history or an image', async () => {
        const fetchMock = vi.fn().mockImplementation(async () => connectResponse({ answer: 'A', model: 'm', usedVision: true }));
        const api = quickAskApi('ws-1', clientAt('', fetchMock));
        const res = await api.answer({ selectedText: 'ring', question: 'next', history: [{ answer: 'first' }] });
        expect(urlOf(fetchMock)).toBe('/rpc/coc.v1.ChatService/QuickAsk');
        expect(bodyOf(fetchMock)).toEqual({ workspaceId: 'ws-1', selectedText: 'ring', question: 'next', history: [{ answer: 'first' }] });
        expect(res).toEqual({ answer: 'A', model: 'm', usedVision: true });
    });
});
