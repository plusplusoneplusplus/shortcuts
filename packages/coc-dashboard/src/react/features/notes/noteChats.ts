/**
 * Starts a Notes chat: a queued chat task bound to the selected note (or
 * section) on the clone-aware client's server, over ChatService.CreateChat
 * with the queue task body. Answers the queue task id the note binding uses.
 */
import { ChatService } from '@plusplusoneplusplus/coc-api';
import type { CreateNoteChatRequest } from '@plusplusoneplusplus/coc-shared/coc';
import type { CocClient } from '../../api/coc-client';
import { createRpcClient, rpcTargetOf } from '../../api/rpc';

export async function createNoteChat(client: Pick<CocClient, 'options'>, workspaceId: string, request: CreateNoteChatRequest): Promise<{ task: { id: string } }> {
    // The declared scope rides inside `noteChat` alongside the path so the
    // server's enqueue binding step can honor it (a `per-workspace` submission
    // never binds the referenced note per-note). Scope only matters when a note
    // path is present, so it is omitted with the whole `noteChat` object otherwise.
    const noteChat = request.notePath
        ? {
            notePath: request.notePath,
            noteTitle: request.noteTitle,
            ...(request.scope ? { scope: request.scope } : {}),
        }
        : undefined;
    // Lay the generic composer context down first, then overlay the Notes-owned
    // reserved keys so an overlapping caller context can never override or drop the
    // note binding, Lens metadata, or extracted skills (AC-07 reserved-key merge).
    const context: Record<string, unknown> = {
        ...(request.context ?? {}),
        ...(request.autoProviderRouting ? { autoProviderRouting: { requested: true } } : {}),
        ...(noteChat ? { noteChat } : {}),
        ...(request.lensChat ? { lensChat: request.lensChat } : {}),
        ...(request.skills && request.skills.length > 0 ? { skills: [...request.skills] } : {}),
    };
    const task = {
        type: 'chat',
        priority: 'normal',
        payload: {
            kind: 'chat',
            mode: request.mode ?? 'ask',
            prompt: request.prompt,
            workspaceId,
            ...(request.workingDirectory ? { workingDirectory: request.workingDirectory } : {}),
            ...(request.model ? { model: request.model } : {}),
            ...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}),
            ...(request.chatStyle ? { chatStyle: request.chatStyle } : {}),
            ...(request.provider ? { provider: request.provider } : {}),
            ...(request.attachments && request.attachments.length > 0 ? { attachments: [...request.attachments] } : {}),
            context,
        },
        // Effort tier rides the top-level task config (like the shared composer),
        // so enqueue resolves it into the seeded model + reasoning effort.
        ...(request.effortTier ? { config: { effortTier: request.effortTier } } : {}),
    };
    const res = await createRpcClient(ChatService, rpcTargetOf(client)).createChat({ task: JSON.parse(JSON.stringify(task)) });
    const id = res.chat?.queue?.id || (res.chat?.id ?? '').replace(/^queue_/, '');
    if (!id) {throw new Error('The note chat did not start.');}
    return { task: { id } };
}
