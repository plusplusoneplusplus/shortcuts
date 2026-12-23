/**
 * What `coc-server` asks of a chat's work (`rust/server/src/services/chat_acts.rs`
 * and `chat_edits.rs`): it checks the request and answers it, this server does
 * it, where the running turn, the timers and the chat's lock are.
 */
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { APIError } from '../errors';
import type { FrontRegistration } from '../front-events';
import { answerDecision } from '../llm-tools/decision-tools';
import type { QueueLink } from '../queue/queue-link';
import { QueueOpError, type QueueOps } from '../queue/queue-ops';
import type { AutoCompactSettingsRequest } from '@plusplusoneplusplus/coc-shared/coc';
import type { ReplacePadInput } from '@plusplusoneplusplus/coc-native';
import type { ChatActions } from './chat-actions';
import type { ChatMessageOps } from './chat-message-ops';
import { PadConflictError, type ChatSettingsOps } from './chat-settings-ops';
import { SideNoteError, type SideNoteErrorKind, type SideNoteOps } from './chat-sidenotes/side-note-ops';
import { ChatUpdateError, type ChatUpdates } from './chat-updates';
import type { AskUserAnswerRequest, TurnActions } from './turn-actions-ops';

export interface FrontChatActDeps {
    store: ProcessStore;
    chatActs: {
        chatActions: ChatActions;
        chatMessages: Pick<ChatMessageOps, 'retargetNote'>;
        chatSettings: ChatSettingsOps;
        chatUpdates: Pick<ChatUpdates, 'move'>;
        queue: Pick<QueueOps, 'forceFail' | 'forceFailRunning' | 'setProvider'>;
        sideNotes: Pick<SideNoteOps, 'list' | 'delete'>;
        turnActions: Pick<TurnActions, 'answerQuestions' | 'rewind'>;
    };
    /** The queues when `coc-server` owns them. */
    queueLink: Pick<QueueLink, 'stored'> | undefined;
}

const SIDE_NOTE_STATUS: Record<SideNoteErrorKind, number> = { invalid: 400, not_found: 404, limit: 429, unavailable: 503, lookup_failed: 500, failed: 500 };

/** How a refusal reads as a status; undefined for a failure. */
function refusalOf(error: unknown): { status: number; message: string; code?: string } | undefined {
    if (error instanceof APIError) {return { status: error.statusCode, message: error.message, code: error.code };}
    if (error instanceof QueueOpError || error instanceof ChatUpdateError) {return { status: error.status, message: error.message };}
    if (error instanceof PadConflictError) {return { status: 412, message: error.message };}
    if (error instanceof SideNoteError) {return { status: SIDE_NOTE_STATUS[error.kind], message: error.message };}
    return undefined;
}

export function chatActsFrontRegistration({ store, chatActs, queueLink }: FrontChatActDeps): FrontRegistration {
    const acts: Record<string, (chatId: string, args: Record<string, unknown>) => Promise<unknown>> = {
        'stop': chatId => chatActs.chatSettings.cancel(chatId),
        'force-fail': (_, { task, reason }) => chatActs.queue.forceFail(task as string, reason as string | undefined),
        /** Of every queue; how many. */
        'force-fail-running': async (_, { reason }) => (await chatActs.queue.forceFailRunning(reason as string | undefined)).forceFailed,
        'compact': (chatId, { instructions }) => chatActs.chatSettings.compact(chatId, instructions as string),
        'cancel-compaction': chatId => chatActs.chatSettings.cancelCompaction(chatId),
        'resume-restart': chatId => chatActs.chatSettings.resumeRestartNow(chatId),
        'retry-usage-limit': chatId => chatActs.chatActions.retryUsageLimitNow(chatId),
        'answer': (chatId, { batch, answers }) => chatActs.turnActions.answerQuestions(chatId, batch as string, answers as AskUserAnswerRequest[]),
        'fork': async chatId => (await chatActs.chatActions.fork(chatId)).id,
        'delete-queued': (chatId, { message }) => chatActs.chatActions.deleteQueued(chatId, message as string),
        /** Whether the chat has the side note. */
        'delete-side-note': async (chatId, { workspace, message }) => {
            const notes = await chatActs.sideNotes.list(workspace as string, chatId);
            if (!notes.some(note => note.id === message)) {return false;}
            await chatActs.sideNotes.delete(workspace as string, chatId, message as string);
            return true;
        },
        'rewind': (chatId, { turn }) => chatActs.turnActions.rewind(chatId, turn as number),
        'note': (chatId, note) => chatActs.chatMessages.retargetNote(chatId, note),
        /** Answers the id of the copy. */
        'move': (chatId, { workspace }) => chatActs.chatUpdates.move(chatId, workspace as string),
        /** `metadata` is JSON text, which keeps the order of its keys. */
        'patch': async (chatId, { metadata }) => { await chatActs.chatSettings.patch(chatId, { metadata: JSON.parse(metadata as string) as Record<string, unknown> }); },
        'auto-compact': (chatId, settings) => chatActs.chatSettings.setAutoCompact(chatId, settings as unknown as AutoCompactSettingsRequest),
        'resume-auto-compact': chatId => chatActs.chatSettings.resumeAutoCompact(chatId),
        'cancel-restart-resume': chatId => chatActs.chatSettings.cancelRestartResume(chatId),
        'cancel-usage-limit-retry': chatId => chatActs.chatSettings.cancelUsageLimitRetry(chatId),
        'pad': (chatId, pad) => chatActs.chatSettings.replacePad(chatId, pad as unknown as ReplacePadInput),
        'queue-provider': async (_, { task, provider }) => { await chatActs.queue.setProvider(task as string, provider as string); },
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
                    const refused = refusalOf(error);
                    if (refused) {return { refused };}
                    throw error;
                }
            },
        },
    };
}
