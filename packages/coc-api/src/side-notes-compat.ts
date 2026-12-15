/**
 * Quick Ask over ChatService with the old REST shapes: side-notes as
 * `{ id, processId, turnIndex, anchor, question?, answer, label, model?,
 * turns?, createdAt }` with an ISO `createdAt`, and the stateless answer as
 * `{ answer, model, usedVision? }`. Lets the dashboard move onto the RPCs
 * without changing its side-note types. Browser-safe.
 */
import type { Client } from '@connectrpc/connect';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import type { ChatService } from './gen/coc/v1/chat_pb';
import type { SideNote } from './gen/coc/v1/side_note_pb';

export interface QuickAskTurnShape {
    question?: string;
    answer: string;
}

export interface SideNoteShape {
    id: string;
    processId: string;
    turnIndex: number;
    anchor: { selectedText: string; contextBefore: string; contextAfter: string; fingerprint: string };
    question?: string;
    answer: string;
    label: string;
    model?: string;
    turns?: QuickAskTurnShape[];
    createdAt: string;
}

export interface CreateSideNoteBody {
    turnIndex: number;
    selectedText: string;
    contextBefore?: string;
    contextAfter?: string;
    question?: string;
}

export interface QuickAskBody {
    selectedText?: string;
    contextBefore?: string;
    contextAfter?: string;
    question?: string;
    history?: QuickAskTurnShape[];
    /** Base64 image data URL of a region crop. */
    image?: string;
}

export interface QuickAskAnswerShape {
    answer: string;
    model?: string;
    usedVision?: boolean;
}

type CallOptions = { signal?: AbortSignal };

export function sideNoteShape(note: SideNote): SideNoteShape {
    return {
        id: note.id,
        processId: note.chatId,
        turnIndex: note.turnIndex,
        anchor: {
            selectedText: note.anchor?.selectedText ?? '',
            contextBefore: note.anchor?.contextBefore ?? '',
            contextAfter: note.anchor?.contextAfter ?? '',
            fingerprint: note.anchor?.fingerprint ?? '',
        },
        ...(note.question !== undefined ? { question: note.question } : {}),
        answer: note.answer,
        label: note.label,
        ...(note.model !== undefined ? { model: note.model } : {}),
        ...(note.turns.length ? { turns: note.turns.map(t => ({ ...(t.question !== undefined ? { question: t.question } : {}), answer: t.answer })) } : {}),
        createdAt: note.createdAt ? timestampDate(note.createdAt).toISOString() : '',
    };
}

export function createSideNotesFacade(client: Client<typeof ChatService>) {
    return {
        async list(workspaceId: string, chatId: string, options?: CallOptions): Promise<{ sidenotes: SideNoteShape[] }> {
            const res = await client.listSideNotes({ workspaceId, chatId }, options);
            return { sidenotes: res.sideNotes.map(sideNoteShape) };
        },
        async create(workspaceId: string, chatId: string, body: CreateSideNoteBody, options?: CallOptions): Promise<{ sidenote: SideNoteShape }> {
            const res = await client.createSideNote({
                workspaceId,
                chatId,
                turnIndex: body.turnIndex,
                anchor: { selectedText: body.selectedText, contextBefore: body.contextBefore ?? '', contextAfter: body.contextAfter ?? '' },
                question: body.question,
            }, options);
            return { sidenote: sideNoteShape(res.sideNote!) };
        },
        async followUp(workspaceId: string, chatId: string, id: string, question: string, options?: CallOptions): Promise<{ sidenote: SideNoteShape }> {
            const res = await client.replySideNote({ workspaceId, chatId, sideNoteId: id, question }, options);
            return { sidenote: sideNoteShape(res.sideNote!) };
        },
        async delete(workspaceId: string, chatId: string, id: string, options?: CallOptions): Promise<void> {
            await client.deleteSideNote({ workspaceId, chatId, sideNoteId: id }, options);
        },
        async answer(workspaceId: string, body: QuickAskBody, options?: CallOptions): Promise<QuickAskAnswerShape> {
            const res = await client.quickAsk({
                workspaceId,
                selectedText: body.selectedText ?? '',
                contextBefore: body.contextBefore ?? '',
                contextAfter: body.contextAfter ?? '',
                question: body.question,
                history: (body.history ?? []).map(t => ({ question: t.question, answer: t.answer })),
                image: body.image ?? '',
            }, options);
            return { answer: res.answer, model: res.model || undefined, ...(res.usedVision ? { usedVision: true } : {}) };
        },
    };
}

export type SideNotesFacade = ReturnType<typeof createSideNotesFacade>;
