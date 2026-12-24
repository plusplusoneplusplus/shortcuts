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

import { callNativeToolSync } from './native-tool';
import { PROJECT_ACCESS_OPTIONS, projectAccessOf, projectAccessQuestion, type ProjectAccessApproval } from '@plusplusoneplusplus/coc-native';
import { getProcessInfo, type ConversationTurn, type PendingAskUserAnswerEntry, type PendingAskUserQuestion, type ProcessStore, type ToolCall } from '@plusplusoneplusplus/forge';

/** Metadata key the notes are kept under. */
export const ASK_USER_ANSWERS_KEY = 'askUserAnswers';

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
    /** The question as asked, so its card can be shown without reading the turn. */
    card?: Pick<PendingAskUserQuestion, 'question' | 'type' | 'options'>;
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
    return callNativeToolSync('askUser.notes', { batchId, answers });
}

/** The process metadata with `notes` added (replacing earlier notes for the same questions), each with its question from `pending`. */
export function metadataWithAskUserAnswers(process: ProcessLike | undefined, notes: readonly AskUserAnswerNote[], pending: readonly PendingAskUserQuestion[] = []): Record<string, unknown> {
    const meta = process?.metadata && typeof process.metadata === 'object' ? process.metadata as Record<string, unknown> : {};
    return { ...meta, [ASK_USER_ANSWERS_KEY]: callNativeToolSync('askUser.addNotes', { existing: askUserAnswersOf(process), notes, pending }) };
}

/** Save `notes` on the process, read fresh so concurrent metadata writes are kept. */
export async function noteAskUserAnswers(store: Pick<ProcessStore, 'getProcess' | 'updateProcess'>, processId: string, notes: readonly AskUserAnswerNote[], pending: readonly PendingAskUserQuestion[] = []): Promise<void> {
    if (notes.length === 0) return;
    const process = await getProcessInfo(store as ProcessStore, processId);
    if (!process) return;
    await store.updateProcess(processId, { metadata: metadataWithAskUserAnswers(process, notes, pending) as typeof process.metadata }, process.metadata);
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

/** A posted call with its answers in the result, when any are noted. */
function answeredCall<T extends Pick<ToolCall, 'name' | 'result'>>(call: T, notes: readonly AskUserAnswerNote[]): T {
    if (!isAskUser(call.name) && !isProjectAccess(call.name)) return call;
    const result = callNativeToolSync<string | undefined>('askUser.answeredResult', { result: call.result, notes });
    return result === undefined ? call : { ...call, result };
}

/** The turn with its answered `ask_user` calls showing their answers. The same turn when none are. */
export function withAskUserAnswers(turn: ConversationTurn, notes: readonly AskUserAnswerNote[]): ConversationTurn {
    if (notes.length === 0 || turn.role !== 'assistant') return turn;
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
    /** What picking each option means, in the order of `options`; '' for none. */
    optionDescriptions: string[];
    multiple: boolean;
    answer: string;
    /** Indexes into `options` of the ones picked. */
    chosen: number[];
    /** What was typed instead of an option, or besides the ones picked. */
    typed: string;
    /** Skipped, or more context asked for; `answer` says which. */
    skipped: boolean;
    /** The set it was asked in, when known. */
    batchId?: string;
    /** Set when the card asked to add a repo or folder to a project. */
    projectAccess?: ProjectAccessApproval;
}

/**
 * The answered questions of an `ask_user` (or `add_project_repo`) call whose result carries answers
 * (see {@link withAskUserAnswers}), in the order asked.
 */
export function answeredQuestionsOf(call: Pick<ToolCall, 'name' | 'args' | 'result'>): AnsweredQuestion[] {
    if (!isAskUser(call.name) && !isProjectAccess(call.name)) return [];
    const access = isProjectAccess(call.name) ? projectAccessOf(parse(call.result) ?? {}) : undefined;
    const questions = access
        ? [{ question: projectAccessQuestion(access), type: 'select', options: PROJECT_ACCESS_OPTIONS }]
        : parse(call.args)?.questions;
    const answered = callNativeToolSync<AnsweredQuestion[]>('askUser.answeredQuestions', { questions, result: call.result });
    return access ? answered.map(question => ({ ...question, projectAccess: access })) : answered;
}

/** The questions answered on a chat's cards, oldest first. */
export function answeredCardsOf(process: ProcessLike | undefined): AnsweredQuestion[] {
    const notes = askUserAnswersOf(process);
    return notes.length === 0 ? [] : callNativeToolSync('askUser.answeredCards', { notes });
}
