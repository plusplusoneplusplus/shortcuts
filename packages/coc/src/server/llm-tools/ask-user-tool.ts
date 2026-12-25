/**
 * Factory that creates CoC's `ask_user` tool, served to every provider over
 * the `coc_llm_tools` MCP bridge.
 *
 * `ask_user` does not block. The handler persists and emits the question
 * card, marked detached, and returns a "posted" result right away, so the turn
 * can keep working or end. When the user answers (dashboard, WhatsApp/Teams),
 * the answer goes through the process-level answer path, which writes a
 * durable `pendingAskUserAnswer` and wakes the chat with a resume turn that
 * carries the answers (see `ask-user-resume.ts`).
 *
 * Two prompts still block on the turn's in-memory `pending` map, because a
 * tool call is held until they settle:
 *   - approval prompts (`askApproval`: dangerous command, gated LLM tool);
 *   - `sensitive-input` questions, whose receipt the model needs to go on.
 */

import { randomUUID } from 'crypto';
import type { SensitiveInputReceipt, SensitiveInputReceiptInput, SensitiveInputSink } from './ask-user-answer-validation';
import { parseSensitiveInputReceipt, validateAskUserAnswers } from './ask-user-answer-validation';
import { callNativeToolSync, nativeTool } from './native-tool';
import type { ProjectAccessApproval } from '@plusplusoneplusplus/coc-native';
import { PROJECT_ACCESS_OPTIONS, projectAccessQuestion } from '@plusplusoneplusplus/coc-native';
import type { PendingAskUserQuestion } from '@plusplusoneplusplus/forge';
import { servedByCocServer } from '../../agents/types';
import type { AskUserCloseRequest, AskUserCloseResult } from './ask-user-close';
export { parseSensitiveInputReceipt, type SensitiveInputReceipt, type SensitiveInputReceiptInput, type SensitiveInputSink };

// ============================================================================
// Types
// ============================================================================

export type AskUserQuestionType = 'select' | 'multi-select' | 'yes-no' | 'confirm' | 'text' | 'textarea' | 'sensitive-input';

/** Non-secret parameters for the sink, chosen by the model. */
export interface SensitiveInputSinkArgs {
    /** Cookie domain, e.g. `example.com` (`browser.cookies`). */
    domain: string;
    /** Browser view to import into; the sink picks one when omitted. */
    viewId?: string;
}

export interface AskUserOption {
    value: string;
    label: string;
    description?: string;
}

export interface AskUserArgs {
    /** Questions to post. Required unless `close` is given. */
    questions?: AskUserQuestion[];
    /** Posted questions to close because the user answered them in chat. */
    close?: AskUserCloseRequest[];
}

export interface AskUserQuestion {
    question: string;
    type: AskUserQuestionType;
    options?: AskUserOption[];
    /** Index into `options` of the option the model recommends. */
    recommended?: number;
    defaultValue?: string | string[];
    /** Required when type is `sensitive-input`. */
    sink?: SensitiveInputSink;
    /** Required when type is `sensitive-input`. */
    sinkArgs?: SensitiveInputSinkArgs;
}

export type AskUserAnswerValue = string | string[] | boolean;
export type AskUserResponseReason = 'user-skipped' | 'cancelled' | 'needs-context' | 'unavailable';

/** What a non-blocking `ask_user` call returns to the model. */
export interface AskUserPostedResult {
    status: 'posted';
    batchId: string;
    questionIds: string[];
    guidance: string;
}

export interface AskUserResponse {
    questionId: string;
    /** A `sensitive-input` question answers with its redacted receipt. */
    answer: AskUserAnswerValue | SensitiveInputReceipt | null;
    skipped: boolean;
    edited?: boolean;
    reason?: AskUserResponseReason;
    deferred?: boolean;
    note?: string;
    guidance?: string;
}

/**
 * The dangerous-command guard's approval prompt, carried on an otherwise
 * ordinary `ask_user` question. Its presence is what tells the SPA to render
 * the approval variant (full command text + the rule that fired) instead of a
 * plain select; a client that does not know the field still renders a usable
 * three-option question.
 */
export interface AskUserDangerousCommandApproval {
    kind: 'dangerous-command';
    /** The full command the model asked to run, verbatim. */
    command: string;
    /** Id of the built-in rule that fired, e.g. `pipe-to-shell`. */
    ruleId: string;
    /** What that rule guards against, in prose. */
    description: string;
    /** The `;`/`&&`/`||`/`|`-delimited segment the rule actually matched. */
    matchedSegment: string;
}

/**
 * The LLM-tool approval gate's prompt: a CoC tool the user marked "Require
 * approval" for this repo is being called. The args are pretty-printed JSON,
 * already capped by the gate so a huge payload never reaches the SPA.
 */
export interface AskUserLlmToolApproval {
    kind: 'llm-tool';
    /** Registered tool name, e.g. `send_message`. */
    toolName: string;
    /** Human-readable label from the LLM tool registry. */
    label: string;
    /** Pretty-printed JSON arguments, truncated at the gate's cap. */
    argsJson: string;
    /** True when `argsJson` was cut at the cap. */
    argsTruncated: boolean;
}

/** An approval prompt that holds a tool call until it is answered. */
export type AskUserApprovalRequest = AskUserDangerousCommandApproval | AskUserLlmToolApproval;

/** How the user answered an approval prompt. */
export type AskUserApprovalDecision = 'approve-once' | 'approve-session' | 'deny';

export interface AskUserSSEPayload {
    batchId: string;
    questionId: string;
    question: string;
    type: AskUserQuestionType;
    options?: AskUserOption[];
    /** Index into `options` of the recommended option; absent when none. */
    recommended?: number;
    defaultValue?: string | string[];
    turnIndex: number;
    index: number;
    batchSize: number;
    /** Set only on `sensitive-input` questions. */
    sink?: SensitiveInputSink;
    sinkArgs?: SensitiveInputSinkArgs;
    /**
     * Set only on an approval prompt (dangerous command, gated LLM tool, or a
     * posted request to add a repo or folder to a project).
     * Nothing else on the `ask-user` channel carries it, so a client can
     * branch on its presence, then on `kind`.
     */
    approval?: AskUserApprovalRequest | ProjectAccessApproval;
}

export interface AskUserAnswerInput {
    questionId: string;
    answer?: AskUserAnswerValue;
    skipped?: boolean;
    deferred?: boolean;
    /**
     * `needs-context` marks a deferred answer. `unavailable` (with
     * `skipped: true`) is only for `sensitive-input`: the dashboard has no
     * desktop bridge to run the sink.
     */
    reason?: 'needs-context' | 'unavailable';
    note?: string;
    /** The only accepted answer for a `sensitive-input` question; never with `answer`. */
    receipt?: SensitiveInputReceiptInput;
}

/**
 * Per-question control handed to `emitQuestions`, so a host can answer
 * questions one at a time from outside the dashboard (the WhatsApp/Teams
 * question relay) through the same pending map the dashboard resolves.
 */
export interface AskUserEmitControl {
    isPending: (questionId: string) => boolean;
    /** Resolves when the question settles by any path; immediately if it already has. */
    waitFor: (questionId: string) => Promise<void>;
    answer: (questionId: string, answer: AskUserAnswerValue) => boolean;
    skip: (questionId: string) => boolean;
    /** Resolve as `unavailable`, the same response a non-interactive turn gets. */
    resolveUnavailable: (questionId: string) => boolean;
    /** Runs once when `cancelAll` clears the turn's questions; returns an unsubscribe. */
    onCancelAll: (listener: () => void) => () => void;
}

export interface AskUserToolDeps {
    /**
     * Persist and show a batch. `control` is set only for a blocking batch
     * (approval or `sensitive-input`); a posted `ask_user` batch has none and
     * is persisted detached, so its answer takes the process-level path.
     */
    emitQuestions: (payloads: AskUserSSEPayload[], control?: AskUserEmitControl) => void | Promise<void>;
    computeTurnIndex: () => number;
    /**
     * Whether a human can answer this turn. Evaluated at call time, not at
     * registration time, so the tool schema stays constant while the behavior
     * follows the turn. Defaults to true when omitted (existing call sites).
     *
     * When it returns false the handler resolves immediately with an
     * `unavailable` response per question instead of blocking forever — a
     * cron/wakeup tick has nobody to answer, and under Codex the MCP tool
     * timeout is 365 days, so there is no timer to save it.
     */
    isInteractive?: () => boolean;
    /** The turn's stop: it cancels the questions a call waits for, and nothing is approved after it. */
    signal?: AbortSignal;
    /** Optional debug sink for the non-interactive short-circuit. */
    onUnavailable?: (questionCount: number) => void;
    /**
     * `features.sensitiveInput`. Read when the tool is built (the schema only
     * lists `sensitive-input` when on) and again at call time, so a question
     * of that type is refused once the flag is turned off. Defaults to off.
     */
    isSensitiveInputEnabled?: () => boolean;
    /**
     * Close posted questions the user answered in the composer instead of on
     * the card: drop them from the chat's open questions, with no resume turn.
     * When omitted, a `close` call is refused.
     */
    closeQuestions?: (requests: AskUserCloseRequest[]) => Promise<AskUserCloseResult>;
    /**
     * Set when `coc-server` may run the tool (`rust/server/src/agent_tools/questions.rs`):
     * it keeps the posted cards of `processId`, and this server shows what changed.
     */
    served?: {
        processId: string;
        posted: (questions: AskUserSSEPayload[]) => void | Promise<void>;
        /** The questions that are still open, if any. */
        closed: (remaining: PendingAskUserQuestion[] | undefined) => void;
    };
}

/** What a call does, decided natively (`rust/core/src/llm_tools/ask_user.rs`). */
interface AskUserPlan {
    /** Close these posted questions. */
    close?: AskUserCloseRequest[];
    /** Post this card; without a `result`, wait for every answer. */
    payloads?: AskUserSSEPayload[];
    result?: AskUserPostedResult | AskUserResponse[];
}

/**
 * Post the card asking to add a repo or folder to a project. Like a plain
 * `ask_user` batch it holds nothing: the answer wakes the chat, and the
 * server does the adding (`persistAndEnqueueAskUserResume`).
 */
export async function postProjectAccessQuestion(
    deps: Pick<AskUserToolDeps, 'emitQuestions' | 'computeTurnIndex'>,
    approval: ProjectAccessApproval,
): Promise<{ batchId: string; questionIds: string[] }> {
    const payload: AskUserSSEPayload = {
        batchId: randomUUID(),
        questionId: randomUUID(),
        question: projectAccessQuestion(approval),
        type: 'select',
        options: PROJECT_ACCESS_OPTIONS,
        turnIndex: deps.computeTurnIndex(),
        index: 0,
        batchSize: 1,
        approval,
    };
    await deps.emitQuestions([payload]);
    return { batchId: payload.batchId, questionIds: [payload.questionId] };
}

// ============================================================================
// Tool Factory
// ============================================================================

/**
 * Create an `ask_user` tool and its companion resolution functions.
 *
 * Returns:
 * - `tool`: The tool definition to inject into the AI session.
 * - `answerQuestion(questionId, answer)`: Resolve a pending question with the user's answer.
 * - `cancelAll()`: Reject all pending questions (called on process cancellation / session cleanup).
 */
export function createAskUserTool(deps: AskUserToolDeps) {
    const pending = new Map<string, {
        resolve: (response: AskUserResponse) => void;
        type: AskUserQuestionType;
        defaultValue?: string | string[];
        sink?: SensitiveInputSink;
        domain?: string;
    }>();
    const isSensitiveInputEnabled = () => deps.isSensitiveInputEnabled?.() === true;
    const settleListeners = new Map<string, Array<() => void>>();
    const cancelListeners = new Set<() => void>();

    /** Resolve one held question. False when it is not pending or cannot take this answer. */
    function settle(
        questionId: string,
        kind: 'answered' | 'receipt' | 'skipped' | 'deferred' | 'cancelled' | 'unavailable',
        settled: { answer?: AskUserAnswerValue | SensitiveInputReceipt; note?: string } = {},
    ): boolean {
        const entry = pending.get(questionId);
        if (!entry) return false;
        const { type, defaultValue } = entry;
        const response = callNativeToolSync<AskUserResponse | null>('askUser.response', { questionId, type, defaultValue, kind, ...settled });
        if (!response) return false;
        pending.delete(questionId);
        entry.resolve(response);
        const listeners = settleListeners.get(questionId) ?? [];
        settleListeners.delete(questionId);
        for (const listener of listeners) listener();
        return true;
    }

    const answerQuestion = (questionId: string, answer: AskUserAnswerValue): boolean => settle(questionId, 'answered', { answer });
    const skipQuestion = (questionId: string): boolean => settle(questionId, 'skipped');

    const control: AskUserEmitControl = {
        isPending: questionId => pending.has(questionId),
        waitFor: questionId => pending.has(questionId)
            ? new Promise<void>(resolve => {
                settleListeners.set(questionId, [...(settleListeners.get(questionId) ?? []), resolve]);
            })
            : Promise.resolve(),
        answer: answerQuestion,
        skip: skipQuestion,
        resolveUnavailable: questionId => settle(questionId, 'unavailable'),
        onCancelAll: listener => {
            cancelListeners.add(listener);
            return () => { cancelListeners.delete(listener); };
        },
    };

    /** Hold the caller until every question on the card settles. */
    async function emitAndWait(payloads: AskUserSSEPayload[]): Promise<AskUserResponse[]> {
        const responses = payloads.map(({ questionId, type, defaultValue, sink, sinkArgs }) => new Promise<AskUserResponse>(resolve => {
            pending.set(questionId, { resolve, type, defaultValue, sink, domain: sinkArgs?.domain });
        }));
        try {
            await deps.emitQuestions(payloads, control);
        } catch (err) {
            for (const payload of payloads) pending.delete(payload.questionId);
            throw err;
        }
        return Promise.all(responses);
    }

    /** What the turn allows right now. */
    const turnNow = () => ({
        canClose: Boolean(deps.closeQuestions),
        sensitive: isSensitiveInputEnabled(),
        interactive: deps.isInteractive?.() !== false,
        turnIndex: deps.computeTurnIndex(),
    });
    const tool = {
        ...nativeTool<AskUserArgs>('ask_user', { options: { sensitive: isSensitiveInputEnabled() } }),
        overridesBuiltInTool: true,
        handler: async (args: AskUserArgs): Promise<AskUserResponse[] | AskUserPostedResult | AskUserCloseResult> => {
            const plan = callNativeToolSync<AskUserPlan>('askUser.plan', args, { context: turnNow });
            if (plan.close) return deps.closeQuestions!(plan.close);
            if (!plan.payloads) {
                deps.onUnavailable?.(args.questions!.length);
                return plan.result!;
            }
            if (!plan.result) return emitAndWait(plan.payloads);
            await deps.emitQuestions(plan.payloads);
            return plan.result;
        },
    };
    const { served } = deps;
    if (served) {
        servedByCocServer(tool, {
            context: () => ({ processId: served.processId }),
            host: () => ({
                'askUser.turn': turnNow,
                'askUser.wait': emitAndWait,
                'askUser.posted': served.posted,
                'askUser.closed': (remaining: PendingAskUserQuestion[] | null) => served.closed(remaining ?? undefined),
            }),
        });
    }

    /**
     * Pose an approval prompt (dangerous command or gated LLM tool) and wait
     * for the answer.
     *
     * Deliberately shares this factory's `pending` map with the `ask_user`
     * tool: the answer arrives through the same
     * `POST /api/processes/:id/ask-user-response` endpoint and the same
     * `answerQuestion` handle, so nothing new has to be routed. It is *not* a
     * tool call — the model never asks for it; the guard does, on the model's
     * behalf, while a `Bash` call or a gated CoC tool call is held.
     *
     * Every non-approval outcome maps to `deny`: a skipped, cancelled (the turn
     * was aborted), or unrecognized answer must not let the call through.
     */
    async function askApproval(request: AskUserApprovalRequest): Promise<AskUserApprovalDecision> {
        // Belt-and-braces: the host omits the approval callback entirely on a
        // non-interactive turn, so this branch should not be reachable. If it
        // is, deny rather than block a turn nobody is watching.
        if (deps.isInteractive?.() === false) {
            deps.onUnavailable?.(1);
            return 'deny';
        }
        if (deps.signal?.aborted) return 'deny';
        const payload = callNativeToolSync<AskUserSSEPayload>('askUser.approval', request, { context: () => ({ turnIndex: deps.computeTurnIndex() }) });
        // Every outcome but an answer is null.
        const [{ answer }] = await emitAndWait([payload]);
        return answer === 'approve-once' || answer === 'approve-session' ? answer : 'deny';
    }

    function answerQuestions(responses: AskUserAnswerInput[]): boolean {
        const validated = validateAskUserAnswers([...pending].map(([questionId, { type, sink, domain }]) => ({ questionId, type, sink, domain })), responses);
        if (!validated.valid) return false;
        for (const { questionId, kind, ...settled } of validated.answers) settle(questionId, kind, settled);
        return true;
    }

    function cancelAll(): void {
        for (const questionId of [...pending.keys()]) settle(questionId, 'cancelled');
        const listeners = [...cancelListeners];
        cancelListeners.clear();
        for (const listener of listeners) listener();
    }

    deps.signal?.addEventListener('abort', cancelAll, { once: true });

    const hasPending = (): boolean => pending.size > 0;

    return { tool, askApproval, answerQuestion, skipQuestion, answerQuestions, cancelAll, hasPending };
}
