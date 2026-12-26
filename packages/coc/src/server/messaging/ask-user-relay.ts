/**
 * The questions (`ask_user`) of a turn that a chat app started or a handed-off
 * job answers to. `coc-server` posts them there and reads the replies
 * (`rust/server/src/messaging.rs` in coc-native); `front-messaging.ts` hands
 * them over.
 *
 * A posted (non-blocking) batch is answered whole through the process-level
 * answer path, the same one the dashboard uses, so whichever answer arrives
 * first wins and the answer wakes the chat. A blocking batch (with a turn
 * `control`) settles the turn's pending questions instead. Questions never
 * time out.
 */

import type { MessagingJobOrigin } from '@plusplusoneplusplus/coc-native';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { AskUserAnswerInput, AskUserEmitControl, AskUserSSEPayload } from '../llm-tools/ask-user-tool';

export interface QuestionRelayLocation {
    processId: string;
    workspaceId?: string;
    /** Connector request id, or the question batch id for a handed-off job. */
    requestId: string;
    /** Durable origin of a handed-off job, independent of the selected dispatcher. */
    origin?: MessagingJobOrigin;
}

export interface AskUserQuestionRelayRequest extends QuestionRelayLocation {
    questions: AskUserSSEPayload[];
    /** Set for a blocking batch; a posted batch has none and is submitted whole. */
    control?: AskUserEmitControl;
}

/** Submits a posted batch's answers through the process-level answer path. */
export type SubmitAskUserAnswers = (processId: string, batchId: string, answers: AskUserAnswerInput[]) => Promise<boolean>;

/** Late-bound executor capability: route a turn's questions to its connector. */
export interface AskUserQuestionRelay {
    /** Returns true when a connector owns the request and is relaying it. */
    relay(request: AskUserQuestionRelayRequest): boolean | Promise<boolean>;
    /** Whether a connector started this turn (relay would take its questions). */
    owns?(request: QuestionRelayLocation): boolean | Promise<boolean>;
    /** The connector route for a turn, including an explicitly captured desktop mirror origin. */
    locateOrigin?(request: QuestionRelayLocation): MessagingJobOrigin | undefined | Promise<MessagingJobOrigin | undefined>;
}

/** Keep the dashboard's persisted batch to the questions still waiting. */
export async function syncPendingQuestions(
    store: Pick<ProcessStore, 'getProcess' | 'updateProcess'>, request: { processId: string; control: AskUserEmitControl },
): Promise<void> {
    try {
        const process = await store.getProcess(request.processId);
        const remaining = (process?.pendingAskUser ?? []).filter(q => request.control.isPending(q.questionId));
        await store.updateProcess(request.processId, { pendingAskUser: remaining.length ? remaining : undefined });
    } catch (error) {
        console.error('[ask-user-relay] Could not update pending questions:', error);
    }
}
