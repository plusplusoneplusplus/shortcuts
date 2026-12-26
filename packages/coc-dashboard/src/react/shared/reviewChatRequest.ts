import type { CocClient } from '../api/coc-client';
import type { EnqueueTaskRequest } from '@plusplusoneplusplus/coc-shared/coc';
import type { AttachmentPayload } from '../types/attachments';
import { enqueueTask } from '../queue/queueRpc';

export interface ReviewChatComposerSendOptions {
    mode?: string;
    context?: Record<string, unknown>;
    attachments?: AttachmentPayload[];
    provider?: string;
    model?: string;
    reasoningEffort?: string;
    /** Response style for this chat; validated server-side at the queue boundary. */
    chatStyle?: string;
    config?: Pick<NonNullable<EnqueueTaskRequest['config']>, 'effortTier'>;
    workingDirectory?: string;
}

interface PullRequestChatContext {
    prId: string;
    repoId?: string;
    prTitle?: string;
    prNumber?: number;
    originId?: string;
}

/** What the chat is about, as the server's prompt builder reads it. */
type ReviewChatContext =
    | { pullRequestChat: PullRequestChatContext }
    | { commitChat: { commitHash: string; commitMessage?: string } };

/** Binding storage and ownership remain the caller's responsibility. */
export async function enqueueReviewChat(
    client: CocClient,
    workspaceId: string,
    prompt: string,
    about: ReviewChatContext,
    options: ReviewChatComposerSendOptions,
): Promise<string | null> {
    const res = await enqueueTask(client, {
        type: 'chat',
        priority: 'normal',
        payload: {
            kind: 'chat',
            mode: options.mode ?? 'ask',
            prompt,
            ...(options.workingDirectory ? { workingDirectory: options.workingDirectory } : {}),
            workspaceId,
            ...(options.attachments?.length ? { attachments: options.attachments } : {}),
            ...(options.provider ? { provider: options.provider } : {}),
            ...(options.model ? { model: options.model } : {}),
            ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
            ...(options.chatStyle ? { chatStyle: options.chatStyle } : {}),
            context: { ...(options.context ?? {}), ...about },
        },
        ...(options.config ? { config: options.config } : {}),
    });
    return res.task?.id ?? ('id' in res && typeof res.id === 'string' ? res.id : null);
}
