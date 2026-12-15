/**
 * ChatService Quick Ask RPCs (ListSideNotes, CreateSideNote, ReplySideNote,
 * DeleteSideNote, QuickAsk) over the shared side-note ops.
 */

import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import {
    SideNoteAnchorSchema,
    SideNoteSchema,
    SideNoteTurnSchema,
    type ChatService,
    type SideNote,
} from '@plusplusoneplusplus/coc-api';
import type { ChatSideNote } from '../processes/chat-sidenotes/chat-sidenotes-manager';
import { SideNoteError, type SideNoteErrorKind, type SideNoteOps } from '../processes/chat-sidenotes/side-note-ops';

type SideNoteHandlers = Pick<ServiceImpl<typeof ChatService>,
    'createSideNote' | 'deleteSideNote' | 'listSideNotes' | 'quickAsk' | 'replySideNote'>;

const CODES: Record<SideNoteErrorKind, Code> = {
    disabled: Code.FailedPrecondition,
    invalid: Code.InvalidArgument,
    not_found: Code.NotFound,
    limit: Code.ResourceExhausted,
    unavailable: Code.Unavailable,
    lookup_failed: Code.Unknown,
    failed: Code.Internal,
};

export function toSideNoteMessage(note: ChatSideNote): SideNote {
    const createdAt = new Date(note.createdAt);
    return create(SideNoteSchema, {
        id: note.id,
        chatId: note.processId,
        turnIndex: note.turnIndex,
        anchor: create(SideNoteAnchorSchema, note.anchor),
        question: note.question,
        answer: note.answer,
        label: note.label,
        model: note.model,
        turns: (note.turns ?? []).map(t => create(SideNoteTurnSchema, { question: t.question, answer: t.answer })),
        createdAt: Number.isNaN(createdAt.getTime()) ? undefined : timestampFromDate(createdAt),
    });
}

export function sideNoteHandlers(ops: SideNoteOps | undefined): SideNoteHandlers {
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
        listSideNotes: (req) => run(async o => ({
            sideNotes: (await o.list(req.workspaceId, req.chatId)).map(toSideNoteMessage),
        })),
        createSideNote: (req) => run(async o => ({
            sideNote: toSideNoteMessage(await o.create(req.workspaceId, req.chatId, {
                turnIndex: req.turnIndex,
                selectedText: req.anchor?.selectedText ?? '',
                contextBefore: req.anchor?.contextBefore,
                contextAfter: req.anchor?.contextAfter,
                question: req.question,
            })),
        })),
        replySideNote: (req) => run(async o => ({
            sideNote: toSideNoteMessage(await o.reply(req.workspaceId, req.chatId, req.sideNoteId, req.question)),
        })),
        deleteSideNote: (req) => run(async o => {
            await o.delete(req.workspaceId, req.chatId, req.sideNoteId);
            return {};
        }),
        quickAsk: (req) => run(async o => {
            const result = await o.answer(req.workspaceId, {
                selectedText: req.selectedText,
                contextBefore: req.contextBefore,
                contextAfter: req.contextAfter,
                question: req.question,
                history: req.history.map(t => ({ question: t.question, answer: t.answer })),
                image: req.image || undefined,
            });
            return { answer: result.answer, model: result.model ?? '', usedVision: result.usedVision === true };
        }),
    };
}
