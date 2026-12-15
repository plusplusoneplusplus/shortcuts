/**
 * Mock Quick Ask side notes for the mock server's ChatService: in memory, with
 * canned answers instead of an AI lookup. Side notes are ROLE_SIDE_NOTE
 * Messages (ListMessages side_notes_only, SendMessage side_note, DeleteMessage).
 * Validation and error codes follow the real server (rpc/side-notes.ts in the
 * coc package).
 */
import { clone, create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError } from '@connectrpc/connect';
import { MessageSchema, Role, type Message, type SendMessageRequest } from '../gen/coc/v1/chat_pb';
import { SideNoteAnchorSchema, SideNoteSchema, SideNoteTurnSchema } from '../gen/coc/v1/side_note_pb';

const MIN_SELECTION_CHARS = 2;
const MAX_TURNS = 10;

function label(text: string): string {
    const collapsed = text.replace(/\s+/g, ' ').trim();
    return collapsed.length <= 22 ? collapsed : `${collapsed.slice(0, 22).trimEnd()}…`;
}

function answerFor(selected: string, question?: string): string {
    return question ? `Mock answer to "${question}" about "${label(selected)}".` : `Mock explanation of "${label(selected)}".`;
}

function sideNoteMessage(id: string, chatId: string, answer: string, sideNote: Parameters<typeof create<typeof SideNoteSchema>>[1]): Message {
    return create(MessageSchema, {
        id, chatId, role: Role.SIDE_NOTE, createdAt: timestampFromDate(new Date()),
        parts: [{ id: 'p1', kind: { case: 'text', value: answer } }],
        sideNote: create(SideNoteSchema, sideNote),
    });
}

export interface MockSideNotes {
    list(chatId: string): Message[];
    /** SendMessage with side_note: create, follow up, or (no chat_id) Quick Ask. */
    send(req: SendMessageRequest): Message;
    /** True when `id` was one of the chat's side notes. */
    delete(chatId: string, id: string): boolean;
}

/** `chatExists` lets a create answer NotFound like the real server. */
export function createMockSideNotes(chatExists: (chatId: string) => boolean): MockSideNotes {
    const notes = new Map<string, Message[]>();
    let seq = 0;
    const listOf = (chatId: string) => notes.get(chatId) ?? [];
    return {
        list: (chatId) => listOf(chatId).map(m => clone(MessageSchema, m)),
        send: (req) => {
            const ask = req.sideNote!;
            const question = req.text.trim() || undefined;
            if (ask.sideNoteId) {
                if (!question) {throw new ConnectError('Missing question', Code.InvalidArgument);}
                const note = listOf(req.chatId).find(n => n.id === ask.sideNoteId);
                if (!note?.sideNote) {throw new ConnectError('Side-note not found', Code.NotFound);}
                const first = note.parts[0]?.kind.case === 'text' ? note.parts[0].kind.value : '';
                const turns = note.sideNote.turns.length ? note.sideNote.turns : [create(SideNoteTurnSchema, { question: note.sideNote.question, answer: first })];
                if (turns.length >= MAX_TURNS) {throw new ConnectError('Follow-up limit reached', Code.ResourceExhausted);}
                note.sideNote.turns = [...turns, create(SideNoteTurnSchema, { question, answer: answerFor(note.sideNote.anchor?.selectedText ?? '', question) })];
                return clone(MessageSchema, note);
            }
            const selected = ask.anchor?.selectedText.trim() ?? '';
            if (!req.chatId) {
                if (ask.image) {return sideNoteMessage('', '', 'Mock description of the selected region.', { model: 'mock', usedVision: true });}
                if (selected.length < MIN_SELECTION_CHARS) {throw new ConnectError('Selection too short', Code.InvalidArgument);}
                return sideNoteMessage('', '', answerFor(selected, question), { model: 'mock', question });
            }
            if (ask.turnIndex < 0) {throw new ConnectError('Invalid turnIndex', Code.InvalidArgument);}
            if (selected.length < MIN_SELECTION_CHARS) {throw new ConnectError('Selection too short', Code.InvalidArgument);}
            if (!chatExists(req.chatId)) {throw new ConnectError('Process not found', Code.NotFound);}
            const note = sideNoteMessage(`sidenote-${++seq}`, req.chatId, answerFor(selected, question), {
                turnIndex: ask.turnIndex,
                anchor: create(SideNoteAnchorSchema, {
                    selectedText: selected, contextBefore: ask.anchor?.contextBefore ?? '', contextAfter: ask.anchor?.contextAfter ?? '',
                    fingerprint: `mock-${seq}`,
                }),
                question, label: label(selected), model: 'mock',
            });
            notes.set(req.chatId, [...listOf(req.chatId), note]);
            return clone(MessageSchema, note);
        },
        delete: (chatId, id) => {
            const list = listOf(chatId);
            if (!list.some(n => n.id === id)) {return false;}
            notes.set(chatId, list.filter(n => n.id !== id));
            return true;
        },
    };
}
