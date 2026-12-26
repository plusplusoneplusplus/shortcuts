/**
 * What the chat apps, which `coc-server` answers
 * (`rust/server/src/messaging.rs` in coc-native), and the turns of this
 * process ask of each other: {@link FrontMessaging} hands over the questions of
 * its turns and the jobs it starts, and {@link FrontMessaging.front} takes the
 * answers and compacts chats, which only this process does one at a time with
 * a chat's other changes.
 */
import { randomUUID } from 'node:crypto';
import { internalChannel, type InternalChannelClient, type MessagingJobOrigin } from '@plusplusoneplusplus/coc-native';
import type { AIProcess, ProcessStore } from '@plusplusoneplusplus/forge';
import { APIError } from '../errors';
import type { FrontRegistration } from '../front-events';
import type { AskUserAnswerInput, AskUserAnswerValue, AskUserEmitControl } from '../llm-tools/ask-user-tool';
import type { CompactProcessOutcome } from '../processes/compact-process';
import { syncPendingQuestions, type AskUserQuestionRelay, type AskUserQuestionRelayRequest, type QuestionRelayLocation, type SubmitAskUserAnswers } from './ask-user-relay';
import type { JobNoticeCalls, JobResult, TrackedJob } from './job-notices';

/** A call may wait until both servers are up. */
const CALL_TIMEOUT_MS = 120_000;

type HeldOutcome = { answer: AskUserAnswerValue } | { skipped: true } | { unavailable: true };

export interface FrontMessagingActs {
    answerQuestions: SubmitAskUserAnswers;
    /** Compacts a chat; the chat app at `origin` is told how it went if that has to wait. */
    compact(process: AIProcess, instructions?: string, origin?: MessagingJobOrigin): Promise<CompactProcessOutcome>;
}

const COMPACTION_REFUSED: Partial<Record<number, string>> = { 400: 'noSession', 409: 'busy', 422: 'unsupported' };

export class FrontMessaging implements AskUserQuestionRelay, JobNoticeCalls {
    private readonly channel: Pick<InternalChannelClient, 'call'>;
    /** The questions that turns here wait for, by the name `coc-server` knows them. */
    private readonly held = new Map<string, { processId: string; control: AskUserEmitControl }>();

    constructor(private readonly deps: {
        store: Pick<ProcessStore, 'getProcess' | 'updateProcess'>;
        /** Resolves once `coc-server` has every queue change made so far. */
        queueStored?: () => Promise<void>;
        channel?: Pick<InternalChannelClient, 'call'>;
    }) {
        this.channel = deps.channel ?? internalChannel();
    }

    /** Settles what an earlier run left; the other calls wait for this one. */
    async restore(): Promise<void> {
        await this.deps.queueStored?.();
        await this.call('restore', {});
    }

    async track(job: TrackedJob): Promise<void> {
        // The job may have ended already, which only the stored queue shows.
        await this.deps.queueStored?.();
        await this.call('track', job);
    }

    queueResult(job: JobResult): Promise<void> { return this.call('queue-result', job); }
    reconcile(): Promise<void> { return this.call('reconcile', {}); }

    async owns(request: QuestionRelayLocation): Promise<boolean> { return await this.locateOrigin(request) !== undefined; }

    async locateOrigin({ processId, requestId, origin }: QuestionRelayLocation): Promise<MessagingJobOrigin | undefined> {
        const found = await this.call<string | null>('origin', { processId, requestId, origin });
        return found === null ? undefined : JSON.parse(found) as MessagingJobOrigin;
    }

    /** The questions stay open in the dashboard whatever happens here, so a failure is only logged. */
    async relay({ processId, requestId, origin, questions, control }: AskUserQuestionRelayRequest): Promise<boolean> {
        const failed = (error: unknown) => {
            console.error('[ask-user-relay] Could not relay questions:', error);
            return false;
        };
        const ask = { processId, requestId, origin, questions };
        if (!control) {return this.call<boolean>('ask', ask).catch(failed);}
        const held = randomUUID();
        this.held.set(held, { processId, control });
        const asked = this.call<boolean>('ask', { ...ask, held }).catch(failed);
        control.onCancelAll(() => {
            this.held.delete(held);
            void asked.then(() => this.call('turn-ended', { held })).catch(failed);
        });
        for (const { questionId } of questions) {
            void control.waitFor(questionId).then(() => asked)
                .then(relayed => relayed ? this.call('question-settled', { held, questionId }) : undefined).catch(failed);
        }
        return asked;
    }

    front({ answerQuestions, compact }: FrontMessagingActs): FrontRegistration {
        /** Every body is `{ input }`, JSON text. */
        const query = <T>(answer: (input: T) => unknown) => async ({ input }: Record<string, unknown>) =>
            typeof input === 'string' ? await answer(JSON.parse(input) as T) ?? null : undefined;
        return {
            queries: {
                'messaging-answers': query(({ processId, batchId, answers }: { processId: string; batchId: string; answers: AskUserAnswerInput[] }) =>
                    answerQuestions(processId, batchId, answers)),
                'messaging-held-answer': query((answer: { held: string; questionId: string; outcome: HeldOutcome }) => this.settle(answer)),
                'messaging-compact': async ({ chatId, instructions, origin }) => {
                    const process = await this.deps.store.getProcess(chatId as string);
                    if (!process) {return undefined;}
                    try {
                        const done = await compact(process, (instructions as string) || undefined, (origin as MessagingJobOrigin | null) ?? undefined);
                        if (done.taskId) {return { outcome: done.result.state === 'running' ? 'running' : 'queued' };}
                        return { outcome: 'done', tokensBefore: done.tokensBefore, tokensAfter: done.tokensAfter };
                    } catch (error) {
                        const outcome = error instanceof APIError ? COMPACTION_REFUSED[error.statusCode] : undefined;
                        if (!outcome) {throw error;}
                        return { outcome };
                    }
                },
            },
        };
    }

    /** An answer given in a chat app; false if the question was settled here first. */
    private async settle({ held, questionId, outcome }: { held: string; questionId: string; outcome: HeldOutcome }): Promise<boolean> {
        const turn = this.held.get(held);
        if (!turn) {return false;}
        const { control } = turn;
        const accepted = 'answer' in outcome ? control.answer(questionId, outcome.answer)
            : 'skipped' in outcome ? control.skip(questionId) : control.resolveUnavailable(questionId);
        if (accepted) {await syncPendingQuestions(this.deps.store, turn);}
        return accepted;
    }

    /** The input goes as text: it may hold half a surrogate pair, which the channel's JSON does not take. */
    private call<T = void>(op: string, input: object): Promise<T> {
        return this.channel.call<T>('messaging', op, { input: JSON.stringify(input) }, CALL_TIMEOUT_MS);
    }
}
