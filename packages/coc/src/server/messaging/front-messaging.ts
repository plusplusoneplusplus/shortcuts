/**
 * The chat apps when `coc-server` answers them (`COC_STORE_OWNER_MESSAGING=server`,
 * `rust/server/src/messaging.rs` in coc-native): it reads the messages, sends
 * answers and questions, and tells how jobs ended. This process still queues
 * what somebody asks for, one change of a chat at a time, unless `coc-server`
 * owns `chat_delivery` too: then it queues them itself
 * (`rust/server/src/messaging_admission.rs`; change both). {@link FrontMessaging}
 * hands over the questions of its turns and the jobs it starts, and
 * {@link FrontMessaging.front} is what `coc-server` asks.
 */
import { randomUUID } from 'node:crypto';
import { internalChannel, type InternalChannelClient, type MessagingChatMode, type MessagingJobOrigin } from '@plusplusoneplusplus/coc-native';
import type { ProcessStore, QueuedTask } from '@plusplusoneplusplus/forge';
import type { BotControlSource } from '@plusplusoneplusplus/forge/ai';
import type { TeamsIc3ConnectivityStatus } from '@plusplusoneplusplus/coc-shared/coc';
import type { FrontRegistration } from '../front-events';
import type { AskUserAnswerInput, AskUserAnswerValue, AskUserEmitControl } from '../llm-tools/ask-user-tool';
import { syncPendingQuestions, type AskUserQuestionRelay, type AskUserQuestionRelayRequest, type QuestionRelayLocation, type SubmitAskUserAnswers } from './ask-user-relay';
import { admitBotControlledFollowUp } from './bot-control-admission';
import { createBotControlMetadata } from './bot-control-metadata';
import type { JobNoticeCalls } from './job-notices';
import type { ProjectOrchestratorLookup } from './project-orchestrator';
import type { createTeamsIc3OwnCommandLaunch } from './teams-ic3-own-command-launch';
import type { TeamsReactionDispatcher } from './teams-reaction-dispatcher';
import { TeamsReactionLaunchError, type createTeamsReactionLaunch } from './teams-reaction-launch';
import type { EnqueueWhatsAppChat } from './whatsapp-bridge';

/** A call may wait until both servers are up. */
const CALL_TIMEOUT_MS = 120_000;

export interface FrontMessagingDeps {
    /** Whether a chat belongs to the bridge that started it. */
    controlsChats: () => boolean;
    projectOrchestrator: ProjectOrchestratorLookup;
    enqueue: Partial<Record<BotControlSource, EnqueueWhatsAppChat>>;
    getTask: (taskId: string) => QueuedTask | undefined;
    answerQuestions: SubmitAskUserAnswers;
    /** Queues an `@coc` command from one of the user's own Teams chats. */
    launchTeamsOwnCommand: ReturnType<typeof createTeamsIc3OwnCommandLaunch>;
    /** The skill that takes up Robot reactions, and where it runs. */
    teamsReactionDispatcher: () => Promise<TeamsReactionDispatcher>;
    /** Queues the chat for a message with a Robot reaction. */
    launchTeamsReaction: ReturnType<typeof createTeamsReactionLaunch>;
}

interface TeamsOwnCommand {
    workspaceId: string;
    id: string;
    prompt: string;
    conversationId: string;
}

interface AdmitRequest {
    kind: 'admit';
    source: BotControlSource;
    taskId: string;
    workspaceId: string;
    processId: string;
    followUp: boolean;
    text: string;
    mode: MessagingChatMode | null;
    images: object;
}

type HeldOutcome = { answer: AskUserAnswerValue } | { skipped: true } | { unavailable: true };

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

    async track(job: Parameters<JobNoticeCalls['track']>[0]): Promise<void> {
        // The job may have ended already, which only the stored queue shows.
        await this.deps.queueStored?.();
        await this.call('track', job);
    }

    queueResult(job: Parameters<JobNoticeCalls['queueResult']>[0]): Promise<void> { return this.call('queue-result', job); }
    reconcile(): Promise<void> { return this.call('reconcile', {}); }

    async owns(request: QuestionRelayLocation): Promise<boolean> { return await this.locateOrigin(request) !== undefined; }

    async locateOrigin({ processId, requestId, origin }: QuestionRelayLocation): Promise<MessagingJobOrigin | undefined> {
        const found = await this.call<string | null>('origin', { processId, requestId, origin });
        return found === null ? undefined : JSON.parse(found) as MessagingJobOrigin;
    }

    /** How `coc-server` reads the user's own Teams commands. */
    ownCommandsStatus(): Promise<TeamsIc3ConnectivityStatus> { return this.call('own-commands-status', {}); }

    /** How `coc-server` follows the user's Robot reactions. */
    reactionsStatus(): Promise<unknown> { return this.call('reactions-status', {}); }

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

    front(deps: FrontMessagingDeps): FrontRegistration {
        /** Every body is `{ input }`, JSON text. */
        const query = <T>(answer: (input: T) => unknown) => async ({ input }: Record<string, unknown>) =>
            typeof input === 'string' ? await answer(JSON.parse(input) as T) ?? null : undefined;
        return {
            queries: {
                /** Queue what somebody asked for in a chat app: `admitted`, or `refused` when it surely is not queued. An error leaves that open. */
                'messaging-request': query((request: AdmitRequest) => this.admit(deps, request)),
                'messaging-controls-chats': query(() => deps.controlsChats()),
                'messaging-project-chat': query(({ workspaceId }: { workspaceId: string }) => deps.projectOrchestrator(workspaceId)),
                'messaging-answers': query(({ processId, batchId, answers }: { processId: string; batchId: string; answers: AskUserAnswerInput[] }) =>
                    deps.answerQuestions(processId, batchId, answers)),
                'teams-own-command': query(async ({ workspaceId, id, prompt, conversationId }: TeamsOwnCommand) => {
                    await deps.launchTeamsOwnCommand(workspaceId, id, prompt, new AbortController().signal, conversationId);
                    // `coc-server` looks for the task in its own copy of the queue.
                    await this.deps.queueStored?.();
                }),
                'teams-reaction-dispatcher': query(() => deps.teamsReactionDispatcher()),
                /** Its chat, or `refused` when it surely is not queued. An error leaves that open. */
                'teams-reaction': query(async ({ requestId, messageContext }: { requestId: string; messageContext: string }) => {
                    try {
                        const job = await deps.launchTeamsReaction(requestId, messageContext, new AbortController().signal);
                        await this.deps.queueStored?.();
                        return job;
                    } catch (error) {
                        if (error instanceof TeamsReactionLaunchError && error.outcome === 'not-admitted') {return { refused: error.message };}
                        throw error;
                    }
                }),
                'messaging-held-answer': query((answer: { held: string; questionId: string; outcome: HeldOutcome }) => this.settle(answer)),
            },
        };
    }

    private async admit(
        deps: FrontMessagingDeps, { source, taskId, workspaceId, processId, followUp, text, mode, images }: AdmitRequest,
    ): Promise<{ outcome: 'admitted' } | { outcome: 'refused'; error: string }> {
        const send = deps.enqueue[source];
        if (!send) {throw new Error(`Requests from ${source} are not queued here`);}
        const controlled = deps.controlsChats();
        const enqueue = async (admissionHeld = false) => {
            const botControl = !followUp && controlled ? createBotControlMetadata(source) : undefined;
            try {
                await send({ workspaceId, text, mode: mode ?? undefined, processId, taskId, botControl, images }, admissionHeld);
            } catch (error) {
                // What observes the queue runs after the request is in it.
                if (!deps.getTask(taskId)) {throw error;}
                console.error('[messaging] Request admitted but queue notification failed');
            }
        };
        try {
            // A chat whose first task still waits is not saved yet.
            if (followUp && controlled && await this.deps.store.getProcess(processId, workspaceId)) {
                await admitBotControlledFollowUp(this.deps.store, workspaceId, processId, source, enqueue);
            } else {
                await enqueue();
            }
        } catch (error) {
            console.error('[messaging] Could not queue a request:', error);
            return { outcome: 'refused', error: error instanceof Error ? error.message : String(error) };
        }
        // `coc-server` looks for the task in its own copy of the queue.
        await this.deps.queueStored?.();
        return { outcome: 'admitted' };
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
