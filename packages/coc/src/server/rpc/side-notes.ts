/**
 * Quick Ask side notes as ChatService Messages (role ROLE_SIDE_NOTE): listed
 * by ListMessages side_notes_only, asked by SendMessage side_note (saved on a
 * chat, a follow-up with side_note_id, or stateless Quick Ask with no chat),
 * deleted by DeleteMessage. Runs over the shared side-note ops.
 */

import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError } from '@connectrpc/connect';
import {
    MessageSchema,
    Role,
    SideNoteAnchorSchema,
    SideNoteSchema,
    SideNoteTurnSchema,
    type Message,
    type SendMessageRequest,
} from '@plusplusoneplusplus/coc-api';
import type { ChatSideNote } from '../processes/chat-sidenotes/chat-sidenotes-manager';
import { SideNoteError, type SideNoteErrorKind, type SideNoteOps } from '../processes/chat-sidenotes/side-note-ops';

const CODES: Record<SideNoteErrorKind, Code> = {
    disabled: Code.FailedPrecondition,
    invalid: Code.InvalidArgument,
    not_found: Code.NotFound,
    limit: Code.ResourceExhausted,
    unavailable: Code.Unavailable,
    lookup_failed: Code.Unknown,
    failed: Code.Internal,
};

export function toSideNoteMessage(note: ChatSideNote): Message {
    const createdAt = new Date(note.createdAt);
    return create(MessageSchema, {
        id: note.id,
        chatId: note.processId,
        role: Role.SIDE_NOTE,
        parts: [{ id: 'p1', kind: { case: 'text', value: note.answer } }],
        createdAt: Number.isNaN(createdAt.getTime()) ? undefined : timestampFromDate(createdAt),
        sideNote: create(SideNoteSchema, {
            turnIndex: note.turnIndex,
            anchor: create(SideNoteAnchorSchema, note.anchor),
            question: note.question,
            label: note.label,
            model: note.model,
            turns: (note.turns ?? []).map(t => create(SideNoteTurnSchema, { question: t.question, answer: t.answer })),
        }),
    });
}

export interface SideNoteMessages {
    list(workspaceId: string, chatId: string): Promise<Message[]>;
    /** SendMessage with side_note set. */
    send(req: SendMessageRequest): Promise<Message>;
    /** False when `id` is not one of the chat's side notes. */
    delete(workspaceId: string, chatId: string, id: string): Promise<boolean>;
}

export function sideNoteMessages(ops: SideNoteOps | undefined): SideNoteMessages {
    async function run<T>(work: (ops: SideNoteOps) => Promise<T>): Promise<T> {
        if (!ops) {throw new ConnectError('Quick Ask is not available on this server', Code.Unimplemented);}
        try {
            return await work(ops);
        } catch (error) {
            if (error instanceof SideNoteError) {throw new ConnectError(error.message, CODES[error.kind]);}
            throw error;
        }
    }
    return {
        list: (workspaceId, chatId) => run(async o => (await o.list(workspaceId, chatId)).map(toSideNoteMessage)),
        send: (req) => run(async o => {
            const ask = req.sideNote!;
            const question = req.text.trim() ? req.text : undefined;
            if (ask.sideNoteId) {
                return toSideNoteMessage(await o.reply(req.workspaceId, req.chatId, ask.sideNoteId, req.text));
            }
            if (req.chatId) {
                return toSideNoteMessage(await o.create(req.workspaceId, req.chatId, {
                    turnIndex: ask.turnIndex,
                    selectedText: ask.anchor?.selectedText ?? '',
                    contextBefore: ask.anchor?.contextBefore,
                    contextAfter: ask.anchor?.contextAfter,
                    question,
                }));
            }
            const result = await o.answer(req.workspaceId, {
                selectedText: ask.anchor?.selectedText ?? '',
                contextBefore: ask.anchor?.contextBefore,
                contextAfter: ask.anchor?.contextAfter,
                question,
                history: ask.history.map(t => ({ question: t.question, answer: t.answer })),
                image: ask.image || undefined,
            });
            return create(MessageSchema, {
                role: Role.SIDE_NOTE,
                parts: [{ id: 'p1', kind: { case: 'text', value: result.answer } }],
                createdAt: timestampFromDate(new Date()),
                sideNote: create(SideNoteSchema, { question, model: result.model, usedVision: result.usedVision === true }),
            });
        }),
        delete: (workspaceId, chatId, id) => run(async o => {
            if (!(await o.list(workspaceId, chatId)).some(n => n.id === id)) {return false;}
            await o.delete(workspaceId, chatId, id);
            return true;
        }),
    };
}
