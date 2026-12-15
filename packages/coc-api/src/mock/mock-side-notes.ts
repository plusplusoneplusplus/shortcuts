/**
 * Mock Quick Ask side-notes for the mock server's ChatService: in memory, with
 * canned answers instead of an AI lookup. Validation and error codes follow
 * the real server (rpc/side-note-service.ts in the coc package).
 */
import { clone, create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import type { ChatService } from '../gen/coc/v1/chat_pb';
import { SideNoteAnchorSchema, SideNoteSchema, SideNoteTurnSchema, type SideNote } from '../gen/coc/v1/side_note_pb';

type SideNoteHandlers = Pick<ServiceImpl<typeof ChatService>,
    'createSideNote' | 'deleteSideNote' | 'listSideNotes' | 'quickAsk' | 'replySideNote'>;

const MIN_SELECTION_CHARS = 2;
const MAX_TURNS = 10;

function label(text: string): string {
    const collapsed = text.replace(/\s+/g, ' ').trim();
    return collapsed.length <= 22 ? collapsed : `${collapsed.slice(0, 22).trimEnd()}…`;
}

function answerFor(selected: string, question?: string): string {
    return question ? `Mock answer to "${question}" about "${label(selected)}".` : `Mock explanation of "${label(selected)}".`;
}

/** `chatExists` lets CreateSideNote answer NotFound like the real server. */
export function createMockSideNotes(chatExists: (chatId: string) => boolean): SideNoteHandlers {
    const notes = new Map<string, SideNote[]>();
    let seq = 0;
    const listOf = (chatId: string) => notes.get(chatId) ?? [];
    const find = (chatId: string, id: string) => {
        const found = listOf(chatId).find(n => n.id === id);
        if (!found) {throw new ConnectError('Side-note not found', Code.NotFound);}
        return found;
    };
    return {
        listSideNotes: (req) => ({ sideNotes: listOf(req.chatId).map(n => clone(SideNoteSchema, n)) }),
        createSideNote: (req) => {
            const selected = req.anchor?.selectedText.trim() ?? '';
            if (req.turnIndex < 0) {throw new ConnectError('Invalid turnIndex', Code.InvalidArgument);}
            if (selected.length < MIN_SELECTION_CHARS) {throw new ConnectError('Selection too short', Code.InvalidArgument);}
            if (!chatExists(req.chatId)) {throw new ConnectError('Process not found', Code.NotFound);}
            const question = req.question?.trim() || undefined;
            const note = create(SideNoteSchema, {
                id: `sidenote-${++seq}`, chatId: req.chatId, turnIndex: req.turnIndex,
                anchor: create(SideNoteAnchorSchema, {
                    selectedText: selected, contextBefore: req.anchor?.contextBefore ?? '', contextAfter: req.anchor?.contextAfter ?? '',
                    fingerprint: `mock-${seq}`,
                }),
                question, answer: answerFor(selected, question), label: label(selected), model: 'mock',
                createdAt: timestampFromDate(new Date()),
            });
            notes.set(req.chatId, [...listOf(req.chatId), note]);
            return { sideNote: clone(SideNoteSchema, note) };
        },
        replySideNote: (req) => {
            const question = req.question.trim();
            if (!question) {throw new ConnectError('Missing question', Code.InvalidArgument);}
            const note = find(req.chatId, req.sideNoteId);
            const turns = note.turns.length ? note.turns : [create(SideNoteTurnSchema, { question: note.question, answer: note.answer })];
            if (turns.length >= MAX_TURNS) {throw new ConnectError('Follow-up limit reached', Code.ResourceExhausted);}
            note.turns = [...turns, create(SideNoteTurnSchema, { question, answer: answerFor(note.anchor?.selectedText ?? '', question) })];
            return { sideNote: clone(SideNoteSchema, note) };
        },
        deleteSideNote: (req) => {
            find(req.chatId, req.sideNoteId);
            notes.set(req.chatId, listOf(req.chatId).filter(n => n.id !== req.sideNoteId));
            return {};
        },
        quickAsk: (req) => {
            if (req.image) {return { answer: 'Mock description of the selected region.', model: 'mock', usedVision: true };}
            const selected = req.selectedText.trim();
            if (selected.length < MIN_SELECTION_CHARS) {throw new ConnectError('Selection too short', Code.InvalidArgument);}
            return { answer: answerFor(selected, req.question?.trim() || undefined), model: 'mock', usedVision: false };
        },
    };
}
