/**
 * DecisionCard — a `request_decision` call renders as a decision card, like
 * the Claude app's: the question, two to four options (one marked
 * Recommended, each with what happens if picked) and why. A tap answers it.
 *
 * An answered card collapses to the question and the chosen option; a card
 * the agent withdrew (`close_decision` without a choice) greys out to the
 * question and "Closed", and can no longer be answered. `close_decision`
 * calls themselves render nothing: their effect shows on the card.
 *
 * The card's live state comes from the host (ChatDetail): the chat's stored
 * decisions, close_decision results in the conversation, and taps made here.
 */
import { createContext, useContext, useState } from 'react';
import { normalizeToolName } from './toolNormalization';
import { isRecord } from '../../../../utils/typeGuards';
import { cn } from '../../../../ui';

export const REQUEST_DECISION_TOOL = 'request_decision';
export const CLOSE_DECISION_TOOL = 'close_decision';

export interface DecisionOption { label: string; consequence: string }

export interface DecisionCardData {
    id: string;
    question: string;
    options: DecisionOption[];
    recommended: number;
    reason?: string;
}

/** A card's settled state; absent = open. */
export interface DecisionSettled {
    state: 'answered' | 'closed';
    /** The chosen option's index, when answered. */
    chosen?: number;
}

export interface DecisionHost {
    /** Settled cards by id. */
    settled: Record<string, DecisionSettled>;
    /** Answer a card with an option; absent where cards cannot be answered (read-only views). */
    answer?: (id: string, option: number, label: string) => Promise<void>;
}

const DecisionHostContext = createContext<DecisionHost | null>(null);
export const DecisionHostProvider = DecisionHostContext.Provider;

function parseObject(value: unknown): Record<string, unknown> | null {
    if (isRecord(value)) return value;
    if (typeof value !== 'string' || !value.trim()) return null;
    try {
        const parsed = JSON.parse(value);
        return isRecord(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

function matches(rawName: string | undefined, tool: string): boolean {
    const name = normalizeToolName(rawName);
    return name === tool || name.endsWith(`__${tool}`);
}

export const isRequestDecisionToolName = (name: string | undefined) => matches(name, REQUEST_DECISION_TOOL);
export const isCloseDecisionToolName = (name: string | undefined) => matches(name, CLOSE_DECISION_TOOL);

/** The card a finished `request_decision` call posted, or null (running, failed or malformed: keep the tool card). */
export function decisionFromToolCall(tool: { toolName?: string; status?: string; error?: string; args?: unknown; result?: unknown }): DecisionCardData | null {
    if (!isRequestDecisionToolName(tool.toolName) || tool.error || tool.status !== 'completed') return null;
    const result = parseObject(tool.result);
    const args = parseObject(tool.args);
    const id = typeof result?.decision_id === 'string' ? result.decision_id : '';
    if (!id || !args) return null;
    const options = Array.isArray(args.options)
        ? args.options.flatMap(o => {
            const option = parseObject(o);
            const label = typeof option?.label === 'string' ? option.label.trim() : '';
            return label ? [{ label, consequence: typeof option?.consequence === 'string' ? option.consequence.trim() : '' }] : [];
        })
        : [];
    const question = typeof args.question === 'string' ? args.question.trim() : '';
    if (!question || options.length < 2) return null;
    const recommended = Number(args.recommended);
    return {
        id, question, options,
        recommended: Number.isInteger(recommended) && recommended >= 0 && recommended < options.length ? recommended : 0,
        ...(typeof args.reason === 'string' && args.reason.trim() ? { reason: args.reason.trim() } : {}),
    };
}

/** What a finished `close_decision` call settled, or null. */
export function closedDecisionFromToolCall(tool: { toolName?: string; status?: string; error?: string; args?: unknown; result?: unknown }): { id: string; settled: DecisionSettled; label?: string } | null {
    if (!isCloseDecisionToolName(tool.toolName) || tool.error || tool.status !== 'completed') return null;
    const result = parseObject(tool.result);
    if (!result || 'error' in result || typeof result.decision_id !== 'string') return null;
    if (result.state === 'closed') return { id: result.decision_id, settled: { state: 'closed' } };
    if (result.state !== 'answered') return null;
    const args = parseObject(tool.args);
    const chosen = Number(args?.chose);
    return {
        id: result.decision_id,
        settled: { state: 'answered', ...(Number.isInteger(chosen) ? { chosen } : {}) },
        ...(typeof result.chose === 'string' ? { label: result.chose } : {}),
    };
}

/** Settled cards from a chat's stored decisions (the process record's `decisions`). */
export function settledFromStored(decisions: unknown): Record<string, DecisionSettled> {
    const out: Record<string, DecisionSettled> = {};
    if (!Array.isArray(decisions)) return out;
    for (const d of decisions) {
        if (!isRecord(d) || typeof d.id !== 'string') continue;
        if (d.state === 'closed') out[d.id] = { state: 'closed' };
        else if (d.state === 'answered') out[d.id] = { state: 'answered', ...(typeof d.chosen === 'number' ? { chosen: d.chosen } : {}) };
    }
    return out;
}

/** Settled cards from close_decision calls in the conversation's turns. */
export function settledFromTurns(turns: readonly unknown[]): Record<string, DecisionSettled> {
    const out: Record<string, DecisionSettled> = {};
    const visit = (tool: unknown) => {
        if (!isRecord(tool)) return;
        const closed = closedDecisionFromToolCall(tool as Parameters<typeof closedDecisionFromToolCall>[0]);
        if (closed) out[closed.id] = closed.settled;
    };
    for (const turn of turns) {
        if (!isRecord(turn)) continue;
        if (Array.isArray(turn.toolCalls)) turn.toolCalls.forEach(visit);
        if (Array.isArray(turn.timeline)) for (const item of turn.timeline) if (isRecord(item)) visit(item.toolCall);
    }
    return out;
}

export function DecisionCard({ decision }: { decision: DecisionCardData }) {
    const host = useContext(DecisionHostContext);
    const [pending, setPending] = useState<number | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [picked, setPicked] = useState<DecisionSettled | null>(null);
    const settled = picked ?? host?.settled[decision.id] ?? null;

    if (settled) {
        const chosen = settled.state === 'answered' && settled.chosen !== undefined ? decision.options[settled.chosen] : undefined;
        return (
            <div data-testid="decision-card" data-state={settled.state}
                className="my-2 w-full max-w-[640px] rounded-xl bg-[#f4f4f4] px-4 py-3 dark:bg-[#262626]">
                <div className="text-[14px] text-[#8a8a8a] dark:text-[#8f8f8f]">{decision.question}</div>
                <div className="mt-1 text-[12.5px] text-[#8a8a8a] dark:text-[#8f8f8f]" data-testid="decision-card-outcome">
                    {settled.state === 'closed' ? 'Closed' : chosen ? <><span aria-hidden>✓ </span>{chosen.label}</> : 'Answered'}
                </div>
            </div>
        );
    }

    const pick = (index: number) => {
        if (!host?.answer || pending !== null) return;
        setPending(index);
        setError(null);
        host.answer(decision.id, index, decision.options[index].label)
            .then(() => setPicked({ state: 'answered', chosen: index }))
            .catch(err => setError(err instanceof Error ? err.message : 'Could not send your choice.'))
            .finally(() => setPending(null));
    };

    return (
        <div data-testid="decision-card" data-state="open" role="group" aria-label={decision.question}
            className="my-2 w-full max-w-[640px] rounded-xl border border-[#e3e3e3] bg-white px-4 py-3 dark:border-[#3a3a3a] dark:bg-[#1f1f1f]">
            <div className="text-[14.5px] font-medium text-[#1e1e1e] dark:text-[#e6e6e6]">{decision.question}</div>
            <div className="mt-2.5 flex flex-col gap-1.5">
                {decision.options.map((option, index) => (
                    <button key={option.label} type="button" onClick={() => pick(index)} disabled={!host?.answer || pending !== null}
                        data-testid={`decision-option-${index}`}
                        className={cn(
                            'w-full rounded-lg border px-3 py-2 text-left transition-colors disabled:cursor-default',
                            index === decision.recommended
                                ? 'border-[#c9c2f5] bg-[#f6f4ff] hover:bg-[#eeebff] dark:border-[#4a4280] dark:bg-[#24213a] dark:hover:bg-[#2c2848]'
                                : 'border-[#e3e3e3] hover:bg-[#f6f6f6] dark:border-[#3a3a3a] dark:hover:bg-[#2a2a2a]',
                            pending === index && 'opacity-70',
                        )}>
                        <span className="flex items-center gap-2 text-[13.5px] font-medium text-[#1e1e1e] dark:text-[#e6e6e6]">
                            {option.label}
                            {index === decision.recommended && (
                                <span className="rounded-full bg-[#5b4bdb] px-1.5 py-px text-[10.5px] font-medium text-white" data-testid="decision-recommended">Recommended</span>
                            )}
                        </span>
                        {option.consequence && <span className="mt-0.5 block text-[12.5px] text-[#666] dark:text-[#a0a0a0]">{option.consequence}</span>}
                    </button>
                ))}
            </div>
            {decision.reason && <div className="mt-2 text-[12.5px] text-[#666] dark:text-[#a0a0a0]">Why recommended: {decision.reason}</div>}
            {error && <div role="alert" className="mt-2 text-[12.5px] text-[#dc2626]">{error}</div>}
        </div>
    );
}
