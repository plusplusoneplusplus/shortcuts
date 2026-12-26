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
import { getProcessInfo, type PendingAskUserAnswerEntry, type PendingAskUserQuestion, type ProcessStore } from '@plusplusoneplusplus/forge';

/** Metadata key the notes are kept under. */
export const ASK_USER_ANSWERS_KEY = 'askUserAnswers';

/** One answered question of a posted card. */
interface AskUserAnswerNote {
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
function askUserAnswersOf(process: ProcessLike | undefined): AskUserAnswerNote[] {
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





