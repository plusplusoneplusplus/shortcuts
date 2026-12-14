/**
 * `/goal` — keep a chat turn going until a stated condition holds.
 *
 * A user message that starts with `/goal <condition>` runs as one turn made of
 * rounds. After each round the chat's own provider and model judge, in a
 * separate tool-less `transform()` call, whether the condition holds. "Not met"
 * sends a continuation into the same session and the reply streams on in the
 * same assistant turn; "met" or "impossible" ends the turn. There is no round
 * cap: the checker decides, and the user's Stop ends the turn as usual.
 */

import type { GoalCheckEvent } from '@plusplusoneplusplus/forge';
import type { ISDKService, SDKInvocationResult, SendMessageOptions, TokenUsage, ToolCall } from '@plusplusoneplusplus/coc-agent-sdk';
import { stripInjectedUserBlocks } from '../executors/title-generator';
import { invokeOneShotAI, type OneShotAIResult } from '../core/one-shot-ai';

/** Longest condition accepted, in characters. */
export const GOAL_CONDITION_MAX_CHARS = 4000;
/** Transcript budget the checker reads, newest rounds first. */
export const GOAL_TRANSCRIPT_MAX_CHARS = 24_000;
const TOOL_OUTPUT_TAIL_CHARS = 400;
export const GOAL_CHECK_TIMEOUT_MS = 120_000;
/** Checker calls that fail outright, in a row, before the loop stops. */
const MAX_CONSECUTIVE_CHECK_FAILURES = 2;

const GOAL_COMMAND = /^\/goal(?:\s+([\s\S]*))?$/i;

/**
 * The goal condition when the user's message is a `/goal` command, else
 * `undefined`. Server-injected blocks (mode directive, style, skills) are
 * ignored; `/goal` with no condition is not a goal.
 */
export function parseGoalCommand(message: string): string | undefined {
    const match = GOAL_COMMAND.exec(stripInjectedUserBlocks(message ?? ''));
    const condition = match?.[1]?.trim();
    if (!condition) {return undefined;}
    return condition.slice(0, GOAL_CONDITION_MAX_CHARS);
}

const GOAL_DIRECTIVE = 'Goal mode: keep working until the condition below holds. After each of your replies a separate check reads this conversation and decides whether it holds, so show the evidence (command output, test results, file contents) in your replies rather than only claiming success. Condition:';

/**
 * Replace the `/goal` token in the outgoing prompt with the goal directive, so
 * no provider runs its own `/goal` command. The condition text stays in place.
 */
export function rewriteGoalPrompt(prompt: string): string {
    return prompt.replace(/(^|\s)\/goal(?=\s)/i, (_m, lead: string) => `${lead}${GOAL_DIRECTIVE}`);
}

/** The continuation sent into the session after a "not met" verdict. */
export function buildGoalContinuation(condition: string, reason: string): string {
    return [
        `The goal is not met yet: ${reason}`,
        '',
        'Keep working toward it, and show the evidence when it holds. Goal:',
        condition,
    ].join('\n');
}

export type GoalVerdict = 'met' | 'not_met' | 'impossible';

export interface ParsedGoalVerdict {
    verdict: GoalVerdict;
    reason: string;
}

/** Parse the checker's JSON answer, tolerating code fences and prose around it. */
export function parseGoalVerdict(text: string): ParsedGoalVerdict | undefined {
    const candidates = [text, ...(text.match(/\{[\s\S]*\}/g) ?? [])];
    for (const candidate of candidates) {
        try {
            const parsed = JSON.parse(candidate.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''));
            const verdict = typeof parsed?.verdict === 'string' ? parsed.verdict.toLowerCase().replace(/[\s-]/g, '_') : '';
            if (verdict !== 'met' && verdict !== 'not_met' && verdict !== 'impossible') {continue;}
            const reason = typeof parsed.reason === 'string' && parsed.reason.trim() ? parsed.reason.trim() : 'No reason given.';
            return { verdict, reason };
        } catch {
            // Try the next candidate.
        }
    }
    return undefined;
}

function oneLine(value: unknown, max: number): string {
    const text = typeof value === 'string' ? value : value === undefined ? '' : JSON.stringify(value);
    const flat = (text ?? '').replace(/\s+/g, ' ').trim();
    return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function tail(value: string | undefined, max: number): string {
    const text = (value ?? '').trim();
    return text.length > max ? `…${text.slice(-max)}` : text;
}

function describeToolCall(call: ToolCall): string {
    const args = oneLine(call.args, 200);
    const outcome = call.error ? `failed: ${oneLine(call.error, 200)}` : tail(call.result, TOOL_OUTPUT_TAIL_CHARS);
    return `- ${call.name}(${args})${outcome ? ` → ${outcome}` : ''}`;
}

/** One round's reply and tool calls as the checker reads them. */
export function describeRound(round: number, result: Pick<SDKInvocationResult, 'response' | 'toolCalls'>): string {
    const tools = (result.toolCalls ?? []).map(describeToolCall);
    return [
        `### Round ${round}`,
        ...(tools.length ? ['Tool calls:', ...tools] : []),
        'Reply:',
        (result.response ?? '').trim() || '(no text)',
    ].join('\n');
}

/** Rounds newest first, cut to the checker's budget. */
export function buildGoalTranscript(rounds: string[], maxChars = GOAL_TRANSCRIPT_MAX_CHARS): string {
    const kept: string[] = [];
    let used = 0;
    for (let i = rounds.length - 1; i >= 0; i--) {
        const block = rounds[i];
        if (used + block.length > maxChars) {
            if (kept.length === 0) {kept.push(block.slice(-maxChars));}
            break;
        }
        kept.push(block);
        used += block.length;
    }
    return kept.join('\n\n');
}

export function buildGoalCheckPrompt(condition: string, transcript: string, previousReason?: string): string {
    return [
        'You check whether an AI coding agent has met a goal. You cannot run commands or read files: judge only from the transcript below, which lists the most recent rounds first.',
        '',
        'Goal condition:',
        condition,
        '',
        ...(previousReason ? ['Your previous verdict was "not met" because:', previousReason, ''] : []),
        'Transcript:',
        transcript,
        '',
        'Answer with only this JSON, no other text:',
        '{"verdict": "met" | "not_met" | "impossible", "reason": "<one short sentence>"}',
        '- "met": the transcript shows evidence that the whole condition holds now. A claim without evidence is not enough.',
        '- "not_met": it does not hold yet; the reason says what is still missing, as guidance for the next round.',
        '- "impossible": it can never hold in this environment (say why).',
    ].join('\n');
}

/**
 * The checker: the chat's own provider service and model, asked one tool-less,
 * permission-denied question in a fresh session.
 */
export function checkGoalWithChatModel(aiService: ISDKService, model: string | undefined): (prompt: string) => Promise<OneShotAIResult> {
    return (prompt) => invokeOneShotAI(prompt, {
        aiService,
        ...(model ? { model } : {}),
        timeoutMs: GOAL_CHECK_TIMEOUT_MS,
    });
}

export interface RunGoalRoundsInput {
    condition: string;
    /** The first round's send options (prompt already as the user sent it). */
    sendOptions: SendMessageOptions;
    aiService: Pick<ISDKService, 'sendMessage'>;
    /** Asks the checker; defaults to {@link checkGoalWithChatModel}. */
    check: (prompt: string) => Promise<OneShotAIResult>;
    signal?: AbortSignal;
    /** Called as each check starts and settles (same id, updated in place). */
    onGoalCheck: (event: GoalCheckEvent) => void;
}

/** Sum two rounds' usage; context-window gauges come from the latest round. */
function addTokenUsage(a: TokenUsage | undefined, b: TokenUsage | undefined): TokenUsage | undefined {
    if (!a || !b) return b ?? a;
    const sum = (x?: number, y?: number) => (x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0));
    return {
        ...b,
        inputTokens: a.inputTokens + b.inputTokens,
        outputTokens: a.outputTokens + b.outputTokens,
        cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
        cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
        totalTokens: a.totalTokens + b.totalTokens,
        turnCount: (a.turnCount ?? 0) + (b.turnCount ?? 0),
        cost: sum(a.cost, b.cost),
        actualUsdCost: sum(a.actualUsdCost, b.actualUsdCost),
        estimatedUsdCost: sum(a.estimatedUsdCost, b.estimatedUsdCost),
        displayedUsdCost: sum(a.displayedUsdCost, b.displayedUsdCost),
        duration: sum(a.duration, b.duration),
    };
}

function mergeRound(total: SDKInvocationResult | undefined, round: SDKInvocationResult): SDKInvocationResult {
    if (!total) {return round;}
    const responses = [total.response, round.response].filter(text => text && text.trim());
    return {
        ...round,
        response: responses.join('\n\n'),
        toolCalls: [...(total.toolCalls ?? []), ...(round.toolCalls ?? [])],
        tokenUsage: addTokenUsage(total.tokenUsage, round.tokenUsage),
        sessionId: round.sessionId ?? total.sessionId,
        effectiveModel: round.effectiveModel ?? total.effectiveModel,
        userMessageEventId: total.userMessageEventId,
    };
}

/**
 * Run a goal turn: send, check, and continue in the same session until the
 * checker says met or impossible, the turn is stopped, or a round fails. The
 * returned result merges every round (text, tool calls, token usage) so the
 * caller settles one assistant turn as usual. A failed round's result is
 * returned as is, for the caller's normal failure path.
 */
/** Resolve with the promise's value, or with undefined as soon as the signal aborts. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T | undefined> {
    if (!signal) {return promise;}
    if (signal.aborted) {return Promise.resolve(undefined);}
    return new Promise<T | undefined>((resolve, reject) => {
        const onAbort = () => resolve(undefined);
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(
            value => { signal.removeEventListener('abort', onAbort); resolve(value); },
            err => { signal.removeEventListener('abort', onAbort); reject(err); },
        );
    });
}

export async function runGoalRounds(input: RunGoalRoundsInput): Promise<SDKInvocationResult> {
    const { signal } = input;
    // Stop writes the "Goal stopped" row the moment it lands, while the run's
    // live stream is still open, not once the aborted reply or check returns.
    let round = 1;
    let ended = false;
    const markStopped = () => {
        if (ended) {return;}
        ended = true;
        input.onGoalCheck({ id: `goal-${round}`, round, phase: 'error' });
    };
    if (signal?.aborted) {markStopped();}
    signal?.addEventListener('abort', markStopped, { once: true });
    const onGoalCheck = (event: GoalCheckEvent) => {
        if (ended) {return;}
        if (event.phase !== 'checking' && event.phase !== 'not_met') {ended = true;}
        input.onGoalCheck(event);
    };
    try {
        return await runRounds(input, onGoalCheck, r => { round = r; });
    } finally {
        signal?.removeEventListener('abort', markStopped);
    }
}

async function runRounds(
    input: RunGoalRoundsInput,
    onGoalCheck: (event: GoalCheckEvent) => void,
    setRound: (round: number) => void,
): Promise<SDKInvocationResult> {
    const { condition, aiService, signal } = input;
    const rounds: string[] = [];
    let total: SDKInvocationResult | undefined;
    let previousReason: string | undefined;
    let checkFailures = 0;
    let nextOptions: SendMessageOptions = {
        ...input.sendOptions,
        prompt: rewriteGoalPrompt(input.sendOptions.prompt),
    };

    for (let round = 1; ; round++) {
        setRound(round);
        const id = `goal-${round}`;
        const result = await aiService.sendMessage(nextOptions) as SDKInvocationResult;
        if (!result.success) {return total ? { ...mergeRound(total, result), success: false, error: result.error } : result;}
        total = mergeRound(total, result);
        if (signal?.aborted) {return total;}

        rounds.push(describeRound(round, result));
        onGoalCheck({ id, round, phase: 'checking' });

        // The checker can't be cancelled, so Stop stops waiting for it.
        const checked = await untilAborted(input.check(
            buildGoalCheckPrompt(condition, buildGoalTranscript(rounds), previousReason),
        ).catch((err: unknown): OneShotAIResult => ({ success: false as const, unavailable: false, error: err instanceof Error ? err.message : String(err) })), signal);
        if (!checked || signal?.aborted) {return total;}

        let parsed = checked.success ? parseGoalVerdict(checked.response) : undefined;
        if (!checked.success) {
            checkFailures++;
            if (checkFailures >= MAX_CONSECUTIVE_CHECK_FAILURES) {
                onGoalCheck({ id, round, phase: 'error', reason: `The goal check failed: ${checked.error || 'no answer'}` });
                return total;
            }
        } else {
            checkFailures = 0;
        }
        parsed ??= { verdict: 'not_met', reason: 'The check gave no verdict; keep working and show the evidence.' };

        onGoalCheck({ id, round, phase: parsed.verdict, reason: parsed.reason });
        if (parsed.verdict !== 'not_met') {return total;}

        previousReason = parsed.reason;
        const { attachments: _a, deliveryMode: _d, strictSessionResume: _s, ...rest } = nextOptions as SendMessageOptions & {
            attachments?: unknown; deliveryMode?: unknown; strictSessionResume?: unknown;
        };
        nextOptions = {
            ...rest,
            prompt: buildGoalContinuation(condition, parsed.reason),
            ...(total.sessionId ? { sessionId: total.sessionId } : {}),
        } as SendMessageOptions;
    }
}
