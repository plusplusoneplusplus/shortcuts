/** Test helper: a ROLE_SIDE_NOTE Message (what ChatService answers) from a flat side-note. */
import { create } from '@bufbuild/protobuf';
import { MessageSchema, Role, type Message } from '@plusplusoneplusplus/coc-api';

export interface FlatSideNote {
    id?: string;
    processId?: string;
    turnIndex?: number;
    anchor?: { selectedText?: string; contextBefore?: string; contextAfter?: string; fingerprint?: string };
    question?: string;
    answer?: string;
    label?: string;
    model?: string;
    turns?: { question?: string; answer: string }[];
}

export function sideNoteMessage(note: FlatSideNote): Message {
    return create(MessageSchema, {
        id: note.id ?? '',
        chatId: note.processId ?? '',
        role: Role.SIDE_NOTE,
        parts: [{ id: 'p1', kind: { case: 'text', value: note.answer ?? '' } }],
        sideNote: {
            turnIndex: note.turnIndex ?? 0,
            anchor: note.anchor,
            question: note.question,
            label: note.label ?? '',
            model: note.model,
            turns: note.turns ?? [],
        },
    });
}
