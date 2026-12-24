/**
 * `request_decision` and `close_decision` — decision cards, like the Claude
 * app's: the chat puts one multiple-choice question in front of the user and
 * keeps working on the option it recommends. The card does not block the
 * turn (unlike ask_user); the user's tap arrives as a "Decision: …" message.
 *
 * Cards live on the chat's process (`decisions`, its own metadata envelope
 * key, so ordinary metadata writes never drop them). An open card makes the
 * chat count as waiting on the user. The rules, and the lock that keeps two
 * changes to one chat's cards apart, are native.
 */

import { getProcessInfo, type ProcessDecision, type ProcessStore } from '@plusplusoneplusplus/forge';
import { callNativeToolSync, callServedOperation, nativeTool, type NativeToolBinding } from './native-tool';

export const DECISION_ID_PREFIX = 'dec_';

type DecisionStore = Pick<ProcessStore, 'getProcess' | 'getProcessInfo' | 'updateProcess'>;

export interface DecisionToolDeps {
    processId: string;
    store: DecisionStore;
    now?: () => Date;
}

function binding({ processId, store, now }: DecisionToolDeps): NativeToolBinding {
    return {
        served: true,
        now,
        context: () => ({ processId }),
        host: {
            'decisions.load': async () => {
                const process = await getProcessInfo(store, processId);
                return process ? process.decisions ?? [] : null;
            },
            'decisions.save': async (decisions: ProcessDecision[]) => { await store.updateProcess(processId, { decisions }); },
        },
    };
}

export const createRequestDecisionTool = (deps: DecisionToolDeps) => nativeTool<{
    question: string;
    options: Array<{ label: string; consequence: string }>;
    recommended: number;
    reason?: string;
}>('request_decision', binding(deps));

export const createCloseDecisionTool = (deps: DecisionToolDeps) =>
    nativeTool<{ decision_id: string; chose?: number }>('close_decision', binding(deps));

/** Record the user's tap on an open card. Returns the message it sends to the chat; throws when the card is settled. */
export function answerDecision(deps: DecisionToolDeps, id: string, chosen: number): Promise<string> {
    return callServedOperation('decisions.answer', { id, chosen }, binding(deps));
}

/** The one-line reason a refused push or pull request puts on the chat. */
export function authRefusalReason(provider: 'github' | 'ado', step: 'push' | 'pull-request'): string {
    return callNativeToolSync('decisions.authRefusalReason', { provider, step });
}

/**
 * Put the chat in the needs-you state because the Git host refused its push or
 * pull request (`not-authorized`). It is a server-posted card: no options, the
 * reason in `question`. One open card at most; a new refusal replaces its text.
 */
export async function postAuthRefusal(store: DecisionStore | undefined, processId: string, reason: string): Promise<void> {
    if (store) await callServedOperation('decisions.postAuthRefusal', { reason }, binding({ store, processId }));
}

/** Clear the needs-you state a refusal left: a later push or pull request worked, or the chat was resolved. */
export async function clearAuthRefusal(store: DecisionStore | undefined, processId: string): Promise<void> {
    if (store) await callServedOperation('decisions.clearAuthRefusal', {}, binding({ store, processId }));
}
