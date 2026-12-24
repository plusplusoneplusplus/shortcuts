/**
 * Per-message chat actions shared by ChatService (UpdateMessage, DeleteMessage,
 * AnswerQuestion): pin and archive a turn, rewind the chat to a user turn, and
 * answer an ask-user question batch. Each throws APIError; the RPC layer maps
 * its status to a Connect code.
 */

import type { AIProcess, AIProcessStatus, GenericProcessMetadata, ProcessStore } from '@plusplusoneplusplus/forge';
import { isQueueProcessId, toTaskId } from '@plusplusoneplusplus/forge';
import { checkRewindable, readQuestionAnswers, textareaAnswerError } from '@plusplusoneplusplus/coc-native';
import { APIError, badRequest, nativeRule, internalError, missingFields, notFound } from '../errors';
import type { ProcessWebSocketServer } from '../streaming/websocket';
import { readActiveProviderSession } from './active-provider-session';
import { processOperationAdmission } from './process-operation-admission';
import type { AskUserAnswerInput } from '../llm-tools/ask-user-tool';
import type { ChatProvider } from '../tasks/task-types';

const TERMINAL_STATUSES: Set<string> = new Set(['completed', 'failed', 'cancelled']);

/** The store methods turn pin/archive need. */
export interface TurnFlagStore {
    pinTurn(processId: string, turnIndex: number, pinnedAt: string): void;
    unpinTurn(processId: string, turnIndex: number): void;
    archiveTurn(processId: string, turnIndex: number): void;
    unarchiveTurn(processId: string, turnIndex: number): void;
}

export interface TurnActionsDeps {
    store: ProcessStore;
    getWsServer?: () => ProcessWebSocketServer | undefined;
    /** Resolves an ask-user batch; questions can't be answered without it. */
    answerAskUserQuestions?: (processId: string, batchId: string, answers: AskUserAnswerInput[]) => Promise<boolean>;
}

/** One answer as clients send it (the old ask-user-response wire shape). */
export interface AskUserAnswerRequest {
    questionId?: unknown;
    answer?: unknown;
    skipped?: unknown;
    deferred?: unknown;
    reason?: unknown;
    note?: unknown;
    receipt?: unknown;
}

export interface RewindResult {
    restored: { content: string; images?: string[] };
    turnsRemoved: number;
}

export interface TurnActions {
    setPinned(chatId: string, turnIndex: number, pinned: boolean): Promise<{ pinnedAt: string | null }>;
    setArchived(chatId: string, turnIndex: number, archived: boolean): Promise<void>;
    rewind(chatId: string, turnIndex: number): Promise<RewindResult>;
    answerQuestions(chatId: string, batchId: string, answers: AskUserAnswerRequest[]): Promise<void>;
}

/** Looks a chat up by id, with or without the queue_ prefix. */
async function resolveProcess(store: ProcessStore, id: string): Promise<AIProcess | undefined> {
    const proc = await store.getProcess(id);
    if (proc) {return proc;}
    return isQueueProcessId(id) ? store.getProcess(toTaskId(id)) : undefined;
}

export function createTurnActions(deps: TurnActionsDeps): TurnActions {
    const { store } = deps;
    const flags = store as unknown as TurnFlagStore;
    const broadcast = (event: Parameters<ProcessWebSocketServer['broadcastProcessEvent']>[0]) => deps.getWsServer?.()?.broadcastProcessEvent(event);

    const existing = async (chatId: string): Promise<AIProcess> => {
        const proc = await resolveProcess(store, chatId);
        if (!proc) {throw notFound('Process');}
        return proc;
    };

    return {
        async setPinned(chatId, turnIndex, pinned) {
            const proc = await existing(chatId);
            const pinnedAt = pinned ? new Date().toISOString() : null;
            if (pinnedAt) {flags.pinTurn(proc.id, turnIndex, pinnedAt);} else {flags.unpinTurn(proc.id, turnIndex);}
            broadcast({ type: 'turn-pinned', processId: proc.id, turnIndex, pinnedAt });
            return { pinnedAt };
        },

        async setArchived(chatId, turnIndex, archived) {
            const proc = await existing(chatId);
            if (archived) {flags.archiveTurn(proc.id, turnIndex);} else {flags.unarchiveTurn(proc.id, turnIndex);}
            broadcast({ type: 'turn-archived', processId: proc.id, turnIndex, archived });
        },

        // Rewind a conversation to an earlier user turn. Chat history only: the
        // target user turn and everything after it are dropped from BOTH the
        // provider session (its native rewind primitive) AND the CoC turns (hard
        // delete). The removed user message's text + images come back so the
        // client can refill the composer. Files, git state and code edits are
        // NEVER reverted.
        //
        //   - copilot  → `history.truncate`, in place, same session id
        //   - claude   → `forkSession`: a NEW session id swapped onto this same
        //                chat; the previous id goes to `metadata.rewindHistory`
        //   - codex    → no primitive; 409 REWIND_UNSUPPORTED
        //
        // Guards: provider must support rewind (409 REWIND_UNSUPPORTED); chat must
        // be idle (409 CONVERSATION_NOT_IDLE); target must be a user turn with a
        // captured sdkEventId (400 TURN_NOT_REWINDABLE); unknown chat/turn → 404.
        async rewind(chatId, turnIndex) {
            const initialProc = await existing(chatId);
            return processOperationAdmission.runExclusive(initialProc.id, async () => {
                let reservationStartedAt: string | undefined;
                try {
                    const proc = await resolveProcess(store, initialProc.id);
                    if (!proc) {throw notFound('Process');}
                    const activeBinding = readActiveProviderSession(proc);
                    const provider = activeBinding.provider as ChatProvider;

                    // By turnIndex value, not array position, so gaps are handled.
                    const target = (proc.conversationTurns ?? []).find(t => t.turnIndex === turnIndex);
                    nativeRule(() => checkRewindable({
                        status: proc.status,
                        pending: proc.pendingMessages?.length ?? 0,
                        bound: !!proc.activeProviderSession,
                        binding: activeBinding,
                        target: target && {
                            turnIndex: target.turnIndex, role: target.role, segmentId: target.segmentId,
                            provider: target.provider, sdkEventId: target.sdkEventId,
                        },
                    }));
                    if (!store.truncateConversationTurns) {throw badRequest('Rewind not supported by this store');}

                    // Provider session FIRST; CoC turns only after it succeeded, so a
                    // resume never brings removed turns back.
                    const { sdkServiceRegistry, isRewindUnsupportedError } = await import('../../agents');
                    const sdkService = sdkServiceRegistry.get(provider);
                    if (!sdkService || typeof sdkService.rewindSession !== 'function') {
                        throw new APIError(409, `Rewind is not supported for provider '${provider}'.`, 'REWIND_UNSUPPORTED');
                    }
                    const baseMetadata = (proc.metadata ?? { type: proc.type ?? 'chat' }) as GenericProcessMetadata;
                    const startedAt = new Date().toISOString();
                    const rewindReservation = { state: 'running', priorStatus: proc.status, startedAt, turnIndex };
                    await store.updateProcess(proc.id, { status: 'running', metadata: { ...baseMetadata, rewind: rewindReservation } }, proc.metadata);
                    reservationStartedAt = startedAt;
                    let rewound: { newSessionId?: string } | undefined;
                    try {
                        rewound = await sdkService.rewindSession(activeBinding.sessionId!, target!.sdkEventId!);
                    } catch (err: any) {
                        if (isRewindUnsupportedError(err)) {
                            throw new APIError(409, err?.message || 'Rewind is not supported for this conversation.', 'REWIND_UNSUPPORTED');
                        }
                        throw internalError(`Failed to rewind SDK session: ${err?.message || err}`);
                    }

                    // Fork-style providers hand back a NEW session id: swap it onto this
                    // chat and keep the old one for recovery. Best-effort.
                    const newSessionId = rewound?.newSessionId;
                    if (newSessionId && newSessionId !== activeBinding.sessionId) {
                        try {
                            const prior = Array.isArray((proc.metadata as any)?.rewindHistory) ? (proc.metadata as any).rewindHistory : [];
                            await store.updateProcess(proc.id, {
                                sdkSessionId: newSessionId,
                                metadata: {
                                    ...(proc.metadata ?? {}),
                                    rewind: rewindReservation,
                                    rewindHistory: [...prior, { previousSessionId: activeBinding.sessionId, newSessionId, turnIndex, rewoundAt: new Date().toISOString() }],
                                } as any,
                            }, proc.metadata);
                        } catch (err: any) {
                            console.warn(`[rewind] Failed to persist forked session id for ${proc.id}: ${err?.message || err}`);
                        }
                    }

                    // The provider history is already gone (irreversible); a failure
                    // here leaves the stores inconsistent, so surface it.
                    let result;
                    try {
                        result = await store.truncateConversationTurns(proc.id, turnIndex);
                    } catch (err: any) {
                        throw internalError(`SDK history was truncated but CoC turns could not be removed: ${err?.message || err}`);
                    }
                    if (!result) {throw notFound('Process');}

                    // The next send resumes from a cold client. Best-effort.
                    try { await sdkService.evictWarm?.({ warmKey: proc.id }); } catch { /* best-effort */ }

                    broadcast({ type: 'turn-rewound', processId: proc.id, turnIndex, turnsRemoved: result.removed.length });
                    return {
                        restored: { content: target!.content, ...(target!.images?.length ? { images: target!.images } : {}) },
                        turnsRemoved: result.removed.length,
                    };
                } finally {
                    if (reservationStartedAt) {
                        const current = await store.getProcess(initialProc.id);
                        const rewind = current?.metadata?.rewind as { state?: string; priorStatus?: AIProcessStatus; startedAt?: string } | undefined;
                        if (current && rewind?.state === 'running' && rewind.startedAt === reservationStartedAt) {
                            const metadata = { ...(current.metadata ?? {}) };
                            delete metadata.rewind;
                            await store.updateProcess(current.id, {
                                status: rewind.priorStatus && TERMINAL_STATUSES.has(rewind.priorStatus) ? rewind.priorStatus : 'completed',
                                metadata: metadata as GenericProcessMetadata,
                            }, current.metadata);
                        }
                    }
                }
            });
        },

        async answerQuestions(chatId, batchId, answers) {
            if (!batchId) {throw missingFields(['batchId']);}
            if (answers.length === 0) {throw missingFields(['answers']);}
            const accepted = nativeRule(() => readQuestionAnswers<AskUserAnswerInput>(answers));
            if (!deps.answerAskUserQuestions) {throw notFound('Bridge not available');}
            const proc = await resolveProcess(store, chatId);
            const questions = proc?.pendingAskUser?.filter(q => q.batchId === batchId) ?? [];
            for (const answer of answers) {
                if (answer.skipped === true || answer.deferred === true) {continue;}
                if (questions.some(q => q.questionId === answer.questionId && q.type === 'textarea')) {
                    const error = textareaAnswerError(answer.answer);
                    if (error) {throw badRequest(error);}
                }
            }
            const resolved = await deps.answerAskUserQuestions(chatId, batchId, accepted);
            if (!resolved) {throw notFound('Question batch not found or already answered');}
        },
    };
}
