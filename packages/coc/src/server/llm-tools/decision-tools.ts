/**
 * `request_decision` and `close_decision` — decision cards, like the Claude
 * app's: the chat puts one multiple-choice question in front of the user and
 * keeps working on the option it recommends. The card does not block the
 * turn (unlike ask_user); the user's tap arrives as a "Decision: …" message.
 *
 * Cards live on the chat's process (`decisions`, its own metadata envelope
 * key, so ordinary metadata writes never drop them). An open card makes the
 * chat count as waiting on the user. `close_decision` settles a card the user
 * answered in words (with the option they picked) or withdraws one whose
 * question no longer matters; a withdrawn card greys out to "Closed".
 */

import { randomUUID } from 'crypto';
import { defineTool, type Tool } from '@plusplusoneplusplus/coc-agent-sdk';
import { getProcessInfo, type ProcessDecision, type ProcessStore } from '@plusplusoneplusplus/forge';

export const REQUEST_DECISION_TOOL_NAME = 'request_decision';
export const CLOSE_DECISION_TOOL_NAME = 'close_decision';

export const DECISION_ID_PREFIX = 'dec_';
const MAX_QUESTION = 300;
const MAX_LABEL = 60;
const MAX_CONSEQUENCE = 300;
const MAX_REASON = 300;

export interface DecisionToolDeps {
    processId: string;
    store: Pick<ProcessStore, 'getProcess' | 'getProcessInfo' | 'updateProcess'>;
    now?: () => Date;
}

export interface RequestDecisionArgs {
    question: string;
    options: Array<{ label: string; consequence: string }>;
    recommended: number;
    reason?: string;
}

export interface CloseDecisionArgs {
    decision_id: string;
    chose?: number;
}

/** Serializes read-modify-write of one chat's decisions within this server. */
const locks = new Map<string, Promise<unknown>>();

export async function updateDecisions<T>(
    store: Pick<ProcessStore, 'getProcess' | 'getProcessInfo' | 'updateProcess'>,
    processId: string,
    change: (decisions: ProcessDecision[]) => { decisions: ProcessDecision[]; result: T },
): Promise<T> {
    const previous = locks.get(processId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(async () => {
        const process = await getProcessInfo(store, processId);
        if (!process) throw new Error(`chat ${processId} not found`);
        const { decisions, result } = change([...(process.decisions ?? [])]);
        await store.updateProcess(processId, { decisions });
        return result;
    });
    locks.set(processId, run);
    try {
        return await run;
    } finally {
        if (locks.get(processId) === run) locks.delete(processId);
    }
}

export type RefusalStep = 'push' | 'pull-request';

/** The one-line reason a refused push or pull request puts on the chat. */
export function authRefusalReason(provider: 'github' | 'ado', step: RefusalStep): string {
    const host = provider === 'ado' ? 'Azure DevOps' : 'GitHub';
    return `${host} refused the ${step === 'push' ? 'push' : 'pull request'}: the connected account has no write access`;
}

type DecisionStore = Pick<ProcessStore, 'getProcess' | 'getProcessInfo' | 'updateProcess'>;

/**
 * Put the chat in the needs-you state because the Git host refused its push or
 * pull request (`not-authorized`). It is a server-posted card: no options, the
 * reason in `question`. One open card at most; a new refusal replaces its text.
 */
export async function postAuthRefusal(store: DecisionStore | undefined, processId: string, reason: string, now: Date = new Date()): Promise<void> {
    if (!store) return;
    await updateDecisions(store, processId, decisions => {
        const open = decisions.findIndex(d => d.kind === 'not-authorized' && d.state === 'open');
        if (open >= 0) {
            if (decisions[open].question === reason) return { decisions, result: undefined };
            decisions[open] = { ...decisions[open], question: reason };
            return { decisions, result: undefined };
        }
        const card: ProcessDecision = {
            id: `${DECISION_ID_PREFIX}${randomUUID().replace(/-/g, '').slice(0, 16)}`,
            kind: 'not-authorized', question: reason, options: [], recommended: 0, state: 'open', createdAt: now.toISOString(),
        };
        return { decisions: [...decisions, card], result: undefined };
    });
}

/** Clear the needs-you state a refusal left: a later push or pull request worked, or the chat was resolved. */
export async function clearAuthRefusal(store: DecisionStore | undefined, processId: string, now: Date = new Date()): Promise<void> {
    if (!store) return;
    const process = await getProcessInfo(store, processId);
    if (!process?.decisions?.some(d => d.kind === 'not-authorized' && d.state === 'open')) return;
    await updateDecisions(store, processId, decisions => ({
        decisions: decisions.map(d => d.kind === 'not-authorized' && d.state === 'open'
            ? { ...d, state: 'closed' as const, answeredBy: 'agent' as const, settledAt: now.toISOString() }
            : d),
        result: undefined,
    }));
}

/** Settle one open card. Throws when it is unknown or already settled. */
export function settleDecision(decisions: ProcessDecision[], id: string, settle: { chosen?: number; by: 'user' | 'agent' }, at: string): ProcessDecision {
    const index = decisions.findIndex(d => d.id === id);
    if (index < 0) throw new Error(`no decision ${id} in this chat`);
    const current = decisions[index];
    if (current.state !== 'open') throw new Error(`decision ${id} is already ${current.state}`);
    if (settle.chosen !== undefined && (!Number.isInteger(settle.chosen) || settle.chosen < 0 || settle.chosen >= current.options.length)) {
        throw new Error(`chose must be an option index from 0 to ${current.options.length - 1}`);
    }
    const next: ProcessDecision = settle.chosen === undefined
        ? { ...current, state: 'closed', answeredBy: settle.by, settledAt: at }
        : { ...current, state: 'answered', chosen: settle.chosen, answeredBy: settle.by, settledAt: at };
    decisions[index] = next;
    return next;
}

/** The message a tap sends to the chat. */
export function decisionMessage(decision: ProcessDecision, chosen: number): string {
    return `Decision: ${decision.question} → ${decision.options[chosen].label}`;
}

function text(value: unknown, max: number): string {
    return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

export function createRequestDecisionTool(deps: DecisionToolDeps): Tool<RequestDecisionArgs> {
    return defineTool<RequestDecisionArgs>(REQUEST_DECISION_TOOL_NAME, {
        description:
            'Put a multiple-choice decision in front of the user as a card in this chat: one question, two to four options, one recommended. '
            + 'Use it when a choice would change the user\'s goal or involves a step that cannot be undone. It does not wait: keep working on the '
            + 'option you recommend unless that step cannot be undone. The user\'s pick arrives later as a message "Decision: <question> → <option>". '
            + 'Ask once, and do not repeat the question in your reply. When the user answers in words instead, or the question stops mattering, '
            + `call ${CLOSE_DECISION_TOOL_NAME}.`,
        parameters: {
            type: 'object',
            properties: {
                question: { type: 'string', description: `The question, verb first, about twelve words (max ${MAX_QUESTION} characters).` },
                options: {
                    type: 'array',
                    minItems: 2,
                    maxItems: 4,
                    description: 'Two to four options.',
                    items: {
                        type: 'object',
                        properties: {
                            label: { type: 'string', description: `Option name (max ${MAX_LABEL} characters).` },
                            consequence: { type: 'string', description: 'One sentence on what happens if it is picked.' },
                        },
                        required: ['label', 'consequence'],
                    },
                },
                recommended: { type: 'number', description: 'Index of the option you recommend, from 0.' },
                reason: { type: 'string', description: 'Why you recommend it, one sentence.' },
            },
            required: ['question', 'options', 'recommended'],
        },
        handler: async (args) => {
            const question = text(args?.question, MAX_QUESTION);
            const options = Array.isArray(args?.options)
                ? args.options.map(o => ({ label: text(o?.label, MAX_LABEL), consequence: text(o?.consequence, MAX_CONSEQUENCE) })).filter(o => o.label)
                : [];
            if (!question) return { error: 'question is required' };
            if (options.length < 2 || options.length > 4) return { error: 'give two to four options, each with a label' };
            const recommended = Number(args?.recommended);
            if (!Number.isInteger(recommended) || recommended < 0 || recommended >= options.length) {
                return { error: `recommended must be an option index from 0 to ${options.length - 1}` };
            }
            const reason = text(args?.reason, MAX_REASON);
            const decision: ProcessDecision = {
                id: `${DECISION_ID_PREFIX}${randomUUID().replace(/-/g, '').slice(0, 16)}`,
                question,
                options,
                recommended,
                ...(reason ? { reason } : {}),
                state: 'open',
                createdAt: (deps.now?.() ?? new Date()).toISOString(),
            };
            try {
                await updateDecisions(deps.store, deps.processId, decisions => ({ decisions: [...decisions, decision], result: undefined }));
            } catch (err) {
                return { error: err instanceof Error ? err.message : String(err) };
            }
            return {
                decision_id: decision.id,
                posted: true,
                note: 'The card is in front of the user. Keep working on the recommended option unless it cannot be undone; do not repeat the question.',
            };
        },
    });
}

export function createCloseDecisionTool(deps: DecisionToolDeps): Tool<CloseDecisionArgs> {
    return defineTool<CloseDecisionArgs>(CLOSE_DECISION_TOOL_NAME, {
        description:
            `Close a decision card you posted with ${REQUEST_DECISION_TOOL_NAME}, without a tap. When the user answered its question in words, `
            + 'pass chose with the option index you are going with: the card collapses to show it. Without chose, the card is withdrawn and greys '
            + 'out as "Closed" (the question no longer needs an answer). A card the user already answered stays as it is.',
        parameters: {
            type: 'object',
            properties: {
                decision_id: { type: 'string', description: `The card's id, as ${REQUEST_DECISION_TOOL_NAME} returned it.` },
                chose: { type: 'number', description: 'Index of the option the user\'s words picked. Leave out to withdraw the card.' },
            },
            required: ['decision_id'],
        },
        handler: async (args) => {
            const id = text(args?.decision_id, 64);
            if (!id) return { error: 'decision_id is required' };
            const chosen = args?.chose === undefined || args?.chose === null ? undefined : Number(args.chose);
            try {
                const settled = await updateDecisions(deps.store, deps.processId, decisions => {
                    const next = settleDecision(decisions, id, { ...(chosen !== undefined ? { chosen } : {}), by: 'agent' }, (deps.now?.() ?? new Date()).toISOString());
                    return { decisions, result: next };
                });
                return { decision_id: id, state: settled.state, ...(settled.chosen !== undefined ? { chose: settled.options[settled.chosen].label } : {}) };
            } catch (err) {
                return { error: err instanceof Error ? err.message : String(err) };
            }
        },
    });
}
