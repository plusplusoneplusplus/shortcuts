/**
 * What `coc-server` asks of a chat's work (`rust/server/src/services/chat_acts.rs`):
 * it checks the request and answers it, this server stops, compacts, resumes
 * or answers, where the running turn and the chat's lock are.
 */
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { APIError } from '../errors';
import type { FrontRegistration } from '../front-events';
import { answerDecision } from '../llm-tools/decision-tools';
import type { QueueLink } from '../queue/queue-link';
import { QueueOpError, type QueueOps } from '../queue/queue-ops';
import type { ChatActions } from './chat-actions';
import type { ChatSettingsOps } from './chat-settings-ops';
import type { AskUserAnswerRequest, TurnActions } from './turn-actions-ops';

export interface FrontChatActDeps {
    store: ProcessStore;
    chatActs: {
        chatSettings: Pick<ChatSettingsOps, 'cancel' | 'compact' | 'cancelCompaction' | 'resumeRestartNow'>;
        chatActions: Pick<ChatActions, 'retryUsageLimitNow'>;
        turnActions: Pick<TurnActions, 'answerQuestions'>;
        queue: Pick<QueueOps, 'forceFail'>;
    };
    /** The queues when `coc-server` owns them. */
    queueLink: Pick<QueueLink, 'stored'> | undefined;
}

export function chatActsFrontRegistration({ store, chatActs, queueLink }: FrontChatActDeps): FrontRegistration {
    const acts: Record<string, (chatId: string, args: Record<string, unknown>) => Promise<unknown>> = {
        'stop': chatId => chatActs.chatSettings.cancel(chatId),
        'force-fail': (_, { task, reason }) => chatActs.queue.forceFail(task as string, reason as string | undefined),
        'compact': (chatId, { instructions }) => chatActs.chatSettings.compact(chatId, instructions as string),
        'cancel-compaction': chatId => chatActs.chatSettings.cancelCompaction(chatId),
        'resume-restart': chatId => chatActs.chatSettings.resumeRestartNow(chatId),
        'retry-usage-limit': chatId => chatActs.chatActions.retryUsageLimitNow(chatId),
        'answer': (chatId, { batch, answers }) => chatActs.turnActions.answerQuestions(chatId, batch as string, answers as AskUserAnswerRequest[]),
        /** Settles a decision card; answers the message that tells the chat. */
        'decide': (chatId, { decision, chosen }) => answerDecision({ store, processId: chatId }, decision as string, chosen as number)
            .catch((error: unknown) => { throw new APIError(409, error instanceof Error ? error.message : String(error)); }),
    };
    return {
        queries: {
            /** Answers once the queue changes it made are stored. */
            'chat-act': async ({ chatId, act, args }) => {
                if (typeof chatId !== 'string' || typeof act !== 'string' || !acts[act]) {return undefined;}
                try {
                    const done = await acts[act](chatId, (args ?? {}) as Record<string, unknown>);
                    await queueLink?.stored();
                    return { done: done ?? null };
                } catch (error) {
                    if (error instanceof APIError) {return { refused: { status: error.statusCode, message: error.message, code: error.code } };}
                    if (error instanceof QueueOpError) {return { refused: { status: error.status, message: error.message } };}
                    throw error;
                }
            },
        },
    };
}
