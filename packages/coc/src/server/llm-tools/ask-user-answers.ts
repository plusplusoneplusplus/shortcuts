/**
 * Answered `ask_user` cards stay in the transcript.
 *
 * A posted question card used to vanish once answered: the card is built
 * from the chat's open questions, and answering removes them. The answers do
 * reach the model (a resume turn, or the model's own `close` call), but the
 * asking message lost its card. So every answer is also noted on the process
 * (`metadata.askUserAnswers`), and reads put it back on the message that
 * asked: the `ask_user` call's `posted` result becomes `answered` with the
 * answers (the dashboard's history card shows them), and the message gets
 * answered question parts (the iOS card shows the pick, read-only).
 *
 * A set dismissed as a whole is not noted: its card goes away as before.
 */

import { PROJECT_ACCESS_OPTIONS, projectAccessOf, projectAccessQuestion, type ProjectAccessApproval } from '../workspaces/project-access';
import { getProcessInfo, type ConversationTurn, type PendingAskUserAnswerEntry, type ProcessStore, type ToolCall } from '@plusplusoneplusplus/forge';

/** Metadata key the notes are kept under. */
export const ASK_USER_ANSWERS_KEY = 'askUserAnswers';

/** Most notes kept per chat; the oldest go first. */
const MAX_NOTES = 200;

/** One answered question of a posted card. */
export interface AskUserAnswerNote {
    questionId: string;
    batchId?: string;
    /** Option values (or text) as the card sent them; null when skipped or deferred. */
    answer: string | string[] | null;
    skipped?: boolean;
    deferred?: boolean;
    /** Typed in the chat instead of on the card (closed by the model). */
    inChat?: boolean;
}

type ProcessLike = { metadata?: unknown };

/** The notes on a process, oldest first. */
export function askUserAnswersOf(process: ProcessLike | undefined): AskUserAnswerNote[] {
    const meta = process?.metadata;
    const notes = meta && typeof meta === 'object' ? (meta as Record<string, unknown>)[ASK_USER_ANSWERS_KEY] : undefined;
    return Array.isArray(notes)
        ? notes.filter((n): n is AskUserAnswerNote => !!n && typeof n === 'object' && typeof (n as AskUserAnswerNote).questionId === 'string')
        : [];
}

/** Notes for an answer record from the card. None when every question was skipped (a dismiss). */
export function notesFromAnswerRecord(batchId: string, answers: readonly PendingAskUserAnswerEntry[]): AskUserAnswerNote[] {
    if (answers.every(entry => entry.skipped)) return [];
    return answers.map(entry => ({
        questionId: entry.questionId,
        batchId,
        answer: entry.skipped || entry.deferred ? null : entry.answer,
        ...(entry.skipped ? { skipped: true } : {}),
        ...(entry.deferred ? { deferred: true } : {}),
    }));
}

/** The process metadata with `notes` added (replacing earlier notes for the same questions). */
export function metadataWithAskUserAnswers(process: ProcessLike | undefined, notes: readonly AskUserAnswerNote[]): Record<string, unknown> {
    const meta = process?.metadata && typeof process.metadata === 'object' ? process.metadata as Record<string, unknown> : {};
    const ids = new Set(notes.map(note => note.questionId));
    const kept = askUserAnswersOf(process).filter(note => !ids.has(note.questionId));
    return { ...meta, [ASK_USER_ANSWERS_KEY]: [...kept, ...notes].slice(-MAX_NOTES) };
}

/** Save `notes` on the process, read fresh so concurrent metadata writes are kept. */
export async function noteAskUserAnswers(store: Pick<ProcessStore, 'getProcess' | 'updateProcess'>, processId: string, notes: readonly AskUserAnswerNote[]): Promise<void> {
    if (notes.length === 0) return;
    const process = await getProcessInfo(store as ProcessStore, processId);
    if (!process) return;
    await store.updateProcess(processId, { metadata: metadataWithAskUserAnswers(process, notes) as typeof process.metadata });
}

const isTool = (name: string | undefined, tool: string) => !!name && (name === tool || name.endsWith(`__${tool}`) || name.endsWith(`-${tool}`));
const isAskUser = (name: string | undefined) => isTool(name, 'ask_user');
/** `add_project_repo` posts one question of its own (a project access card). */
const isProjectAccess = (name: string | undefined) => isTool(name, 'add_project_repo');

function parse(value: unknown): Record<string, unknown> | undefined {
    let parsed = value;
    if (typeof value === 'string') {
        try { parsed = JSON.parse(value); } catch { return undefined; }
    }
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
}

/** The questions a posted call asked, by id, or undefined for any other call. */
function postedQuestionIds(call: Pick<ToolCall, 'name' | 'result'>): string[] | undefined {
    if (!isAskUser(call.name) && !isProjectAccess(call.name)) return undefined;
    const result = parse(call.result);
    if (result?.status !== 'posted' || !Array.isArray(result.questionIds)) return undefined;
    return result.questionIds.filter((id): id is string => typeof id === 'string');
}

/** A posted call's result with its answers, when any are noted. */
function answeredCall<T extends Pick<ToolCall, 'name' | 'result'>>(call: T, notes: ReadonlyMap<string, AskUserAnswerNote>): T {
    const ids = postedQuestionIds(call);
    if (!ids?.some(id => notes.has(id))) return call;
    const result = parse(call.result)!;
    const answers = ids.flatMap(id => {
        const note = notes.get(id);
        return note ? [{
            questionId: id,
            ...(note.answer !== null ? { answer: note.answer } : {}),
            ...(note.skipped ? { skipped: true } : {}),
            ...(note.deferred ? { deferred: true, reason: 'needs-context' } : {}),
            ...(note.inChat ? { inChat: true } : {}),
        }] : [];
    });
    return { ...call, result: JSON.stringify({ ...result, status: 'answered', answers }) };
}

/** The turn with its answered `ask_user` calls showing their answers. The same turn when none are. */
export function withAskUserAnswers(turn: ConversationTurn, answers: readonly AskUserAnswerNote[]): ConversationTurn {
    if (answers.length === 0 || turn.role !== 'assistant') return turn;
    const notes = new Map(answers.map(note => [note.questionId, note]));
    let changed = false;
    const timeline = turn.timeline?.map(item => {
        if (!item.toolCall) return item;
        const call = answeredCall(item.toolCall, notes);
        if (call === item.toolCall) return item;
        changed = true;
        return { ...item, toolCall: call };
    });
    const toolCalls = turn.toolCalls?.map(call => {
        const next = answeredCall(call, notes);
        if (next !== call) changed = true;
        return next;
    });
    return changed ? { ...turn, ...(timeline ? { timeline } : {}), ...(toolCalls ? { toolCalls } : {}) } : turn;
}

/** One answered question as a card shows it: the question, its choices (labels) and the answer (labels). */
export interface AnsweredQuestion {
    questionId: string;
    question: string;
    type: string;
    options: string[];
    multiple: boolean;
    answer: string;
    /** Set when the card asked to add a repo or folder to a project. */
    projectAccess?: ProjectAccessApproval;
}

/**
 * The answered questions of an `ask_user` (or `add_project_repo`) call whose result carries answers
 * (see {@link withAskUserAnswers}), in the order asked.
 */
export function answeredQuestionsOf(call: Pick<ToolCall, 'name' | 'args' | 'result'>): AnsweredQuestion[] {
    if (!isAskUser(call.name) && !isProjectAccess(call.name)) return [];
    const result = parse(call.result);
    if (result?.status !== 'answered' || !Array.isArray(result.questionIds) || !Array.isArray(result.answers)) return [];
    const args = parse(call.args);
    const projectAccess = isProjectAccess(call.name) ? projectAccessOf(result) : undefined;
    const asked = projectAccess
        ? [{ question: projectAccessQuestion(projectAccess), type: 'select', options: PROJECT_ACCESS_OPTIONS }]
        : Array.isArray(args?.questions) ? args.questions : [];
    const answers = new Map(result.answers.flatMap(a => {
        const answer = parse(a);
        return answer && typeof answer.questionId === 'string' ? [[answer.questionId, answer] as const] : [];
    }));
    return result.questionIds.flatMap((id, index) => {
        const q = parse(asked[index]);
        const answer = typeof id === 'string' ? answers.get(id) : undefined;
        if (!q || typeof q.question !== 'string' || !answer) return [];
        const type = typeof q.type === 'string' ? q.type : 'text';
        const choices = Array.isArray(q.options)
            ? q.options.flatMap(o => {
                const option = parse(o);
                const value = typeof option?.value === 'string' ? option.value : undefined;
                return value ? [{ value, label: typeof option?.label === 'string' && option.label ? option.label : value }] : [];
            })
            : [];
        const yesNo = type === 'yes-no' || type === 'confirm';
        const labelOf = (value: unknown): string => {
            if (typeof value === 'boolean') return value ? 'Yes' : 'No';
            const text = String(value);
            if (yesNo) return /^(true|yes)$/i.test(text) ? 'Yes' : /^(false|no)$/i.test(text) ? 'No' : text;
            return choices.find(c => c.value === text)?.label ?? text;
        };
        const shown = answer.skipped ? 'Skipped'
            : answer.deferred ? 'Needs more context'
                : Array.isArray(answer.answer) ? answer.answer.map(labelOf).join(', ')
                    : answer.answer !== undefined ? labelOf(answer.answer) : '';
        if (!shown) return [];
        return [{
            questionId: id as string,
            question: q.question,
            type,
            options: yesNo ? ['Yes', 'No'] : choices.map(c => c.label),
            multiple: type === 'multi-select',
            answer: shown,
            ...(projectAccess ? { projectAccess } : {}),
        }];
    });
}
