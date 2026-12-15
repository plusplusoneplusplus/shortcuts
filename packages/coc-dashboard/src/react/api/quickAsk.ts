/**
 * Quick Ask over ChatService: side-notes on a chat's assistant turns and the
 * stateless answer for note/PDF selections and figure crops. Answers keep the
 * old REST shapes (`{ sidenotes }`, `{ sidenote }`, `{ answer, model }`).
 *
 * Calls go to the workspace's own server: `owner` when the caller holds the
 * owning server's client, else the clone-routed client for `workspaceId`.
 */

import { ChatService, createSideNotesFacade } from '@plusplusoneplusplus/coc-api';
import type { CreateSideNoteBody, QuickAskAnswerShape, QuickAskBody, SideNoteShape } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import { getCocClientForWorkspace } from '../repos/cloneRegistry';
import { targetOf } from './notesGit';
import { createRpcClient } from './rpc';

export type { CreateSideNoteBody, QuickAskAnswerShape, QuickAskBody, SideNoteShape };

export function quickAskApi(workspaceId: string, owner?: CocClient) {
    const client = owner ?? getCocClientForWorkspace(workspaceId);
    const notes = createSideNotesFacade(createRpcClient(ChatService, targetOf(client)));
    return {
        listSidenotes: (chatId: string): Promise<{ sidenotes: SideNoteShape[] }> => notes.list(workspaceId, chatId),
        createSidenote: (chatId: string, body: CreateSideNoteBody): Promise<{ sidenote: SideNoteShape }> =>
            notes.create(workspaceId, chatId, body),
        followUpSidenote: (chatId: string, id: string, question: string): Promise<{ sidenote: SideNoteShape }> =>
            notes.followUp(workspaceId, chatId, id, question),
        deleteSidenote: (chatId: string, id: string): Promise<void> => notes.delete(workspaceId, chatId, id),
        answer: (body: QuickAskBody, options?: { signal?: AbortSignal }): Promise<QuickAskAnswerShape> =>
            notes.answer(workspaceId, body, options),
    };
}
