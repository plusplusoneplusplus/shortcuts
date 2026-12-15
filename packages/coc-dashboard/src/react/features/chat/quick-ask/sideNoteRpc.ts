/**
 * Quick Ask over ChatService: side notes are ROLE_SIDE_NOTE Messages
 * (ListMessages side_notes_only, SendMessage side_note, DeleteMessage), and the
 * stateless note/PDF answer is SendMessage side_note with no chat.
 *
 * Calls go to the workspace's own server: `owner` when the caller holds the
 * owning server's client, else the clone-routed client for the workspace.
 */

import { timestampDate } from '@bufbuild/protobuf/wkt';
import type { Message, SideNoteTurn } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '../../../api/coc-client';
import { chatRpc, type ChatRpc } from '../../../api/chatRpc';
import { getCocClientForWorkspace } from '../../../repos/cloneRegistry';
import type { ChatSideNote } from './types';

export function sideNoteRpc(workspaceId: string, owner?: Pick<CocClient, 'options'>): ChatRpc {
    return chatRpc(owner ?? getCocClientForWorkspace(workspaceId));
}

function textOf(message: Message): string {
    return message.parts.map(p => (p.kind.case === 'text' ? p.kind.value : '')).join('');
}

function turnOf(t: SideNoteTurn): { question?: string; answer: string } {
    return { ...(t.question !== undefined ? { question: t.question } : {}), answer: t.answer };
}

/** The UI's side-note view of a ROLE_SIDE_NOTE message. */
export function sideNoteFromMessage(message: Message): ChatSideNote {
    const note = message.sideNote;
    return {
        id: message.id,
        processId: message.chatId,
        turnIndex: note?.turnIndex ?? 0,
        anchor: {
            selectedText: note?.anchor?.selectedText ?? '',
            contextBefore: note?.anchor?.contextBefore ?? '',
            contextAfter: note?.anchor?.contextAfter ?? '',
            fingerprint: note?.anchor?.fingerprint ?? '',
        },
        ...(note?.question !== undefined ? { question: note.question } : {}),
        answer: textOf(message),
        label: note?.label ?? '',
        ...(note?.model !== undefined ? { model: note.model } : {}),
        ...(note?.turns.length ? { turns: note.turns.map(turnOf) } : {}),
        createdAt: message.createdAt ? timestampDate(message.createdAt).toISOString() : '',
    };
}

export interface QuickAskAsk {
    selectedText?: string;
    contextBefore?: string;
    contextAfter?: string;
    question?: string;
    history?: { question?: string; answer: string }[];
    /** Base64 image data URL of a region crop. */
    image?: string;
}

/** Stateless Quick Ask on a note or PDF selection: nothing is saved. */
export async function quickAskAnswer(
    workspaceId: string,
    ask: QuickAskAsk,
    options?: { signal?: AbortSignal },
): Promise<{ answer: string; model?: string }> {
    const res = await sideNoteRpc(workspaceId).sendMessage({
        workspaceId,
        text: ask.question ?? '',
        sideNote: {
            anchor: { selectedText: ask.selectedText ?? '', contextBefore: ask.contextBefore ?? '', contextAfter: ask.contextAfter ?? '' },
            history: ask.history ?? [],
            image: ask.image ?? '',
        },
    }, options);
    const message = res.message;
    return { answer: message ? textOf(message) : '', model: message?.sideNote?.model || undefined };
}
