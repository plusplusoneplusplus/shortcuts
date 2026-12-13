/**
 * The progress checklist the AI keeps with the `update_checklist` tool. Each
 * call replaces the whole list, so the latest successful call is the list.
 */

import type { ClientConversationTurn, ClientToolCall } from '../../../types/dashboard';
import { bareCocToolName } from '../../../utils/conversationScan';

export type ChecklistStepStatus = 'done' | 'in_progress' | 'pending';
export interface ChecklistStep { text: string; status: ChecklistStepStatus }
export interface Checklist { title?: string; steps: ChecklistStep[] }

export function isChecklistToolName(name: string | undefined): boolean {
    return bareCocToolName(name ?? '') === 'update_checklist';
}

function safeParse(value: string): any {
    try { return JSON.parse(value); } catch { return undefined; }
}

/** A completed call's checklist, or null when the call failed or its arguments don't parse. */
export function checklistFromCall(call: ClientToolCall | undefined): Checklist | null {
    // Stored transcripts name the tool `name`; live events and rendered calls use `toolName`.
    if (!call || !isChecklistToolName(call.toolName ?? (call as { name?: string }).name) || call.status !== 'completed') return null;
    const args = typeof call.args === 'string' ? safeParse(call.args) : call.args;
    if (!Array.isArray(args?.steps)) return null;
    const steps: ChecklistStep[] = [];
    for (const step of args.steps) {
        const text = typeof step?.text === 'string' ? step.text.trim() : '';
        const status = step?.status;
        if (!text || (status !== 'done' && status !== 'in_progress' && status !== 'pending')) continue;
        steps.push({ text, status });
    }
    if (steps.length === 0) return null;
    const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : undefined;
    return title ? { title, steps } : { steps };
}

/** The latest checklist across the transcript, or null when the AI never posted one. */
export function latestChecklist(turns: readonly ClientConversationTurn[]): Checklist | null {
    for (let i = turns.length - 1; i >= 0; i--) {
        const turn = turns[i];
        if (turn.role !== 'assistant') continue;
        const timelineCalls = (turn.timeline ?? []).map(item => item?.toolCall);
        const calls = timelineCalls.some(Boolean) ? timelineCalls : (turn.toolCalls ?? []);
        // Timeline items repeat a call as it progresses; the last completed one wins.
        for (let j = calls.length - 1; j >= 0; j--) {
            const list = checklistFromCall(calls[j]);
            if (list) return list;
        }
    }
    return null;
}
