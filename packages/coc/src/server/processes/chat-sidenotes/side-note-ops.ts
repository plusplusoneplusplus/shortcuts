/**
 * Quick Ask side-notes and the stateless Quick Ask answer, shared by the
 * ChatService side-note RPCs (rpc/chat-service.ts).
 *
 * Side-notes are per-chat annotations: a cheap one-shot AI lookup for a text
 * selection inside an assistant turn. They never enter the conversation.
 * `answer` runs the same grounded lookup for a note or PDF selection (or a
 * figure crop through a vision model) and persists nothing.
 *
 * Every operation is off while the admin `features.quickAskSidenotes` flag is
 * off. Failures throw {@link SideNoteError} with a kind the RPC layer maps to a
 * Connect code.
 */

import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { isQueueProcessId, toTaskId } from '@plusplusoneplusplus/forge';
import { isValidWorkspaceId } from '../../tasks/comments/base-comments-manager';
import { resolveDefaultModel } from '../../preferences/repository';
import { isImageDataUrl, saveImagesToTempFiles, cleanupTempDir } from '../../core/image-utils';
import type { ChatSideNote, ChatSideNoteTurn } from './chat-sidenotes-manager';
import {
    ChatSideNotesManager,
    MAX_TURNS_PER_SIDENOTE,
    buildSideNoteLabel,
    fingerprintSelection,
    threadTurns,
} from './chat-sidenotes-manager';
import { buildRegionAskPrompt, buildSideNotePrompt } from './chat-sidenotes-prompt';
import { invokeSideNoteAI, invokeSideNoteVisionAI } from './chat-sidenotes-ai';
import type { SideNoteVisionInvoke } from './chat-sidenotes-ai';

/** Minimum selectable length that produces a side-note or an answer. */
const MIN_SELECTION_CHARS = 2;
/** Max context kept on each side of the selection. */
const MAX_CONTEXT_CHARS = 400;
/**
 * Prior turns forwarded as history by `answer`. Matches the client's ~10-turn
 * thread cap; longer history keeps the most recent turns.
 */
const MAX_HISTORY_TURNS = 10;

/** Injectable AI invoker signature (overridable in tests). */
export type SideNoteAIInvoke = (
    prompt: string,
    model?: string,
) => Promise<
    | { success: true; response: string }
    | { success: false; error: string; unavailable: boolean }
>;

export type SideNoteErrorKind =
    | 'disabled'
    | 'invalid'
    | 'not_found'
    | 'limit'
    | 'unavailable'
    | 'lookup_failed'
    | 'failed';

export class SideNoteError extends Error {
    constructor(readonly kind: SideNoteErrorKind, message: string) {
        super(message);
        this.name = 'SideNoteError';
    }
}

export interface CreateSideNoteInput {
    turnIndex: number;
    selectedText: string;
    contextBefore?: string;
    contextAfter?: string;
    question?: string;
}

export interface QuickAskInput {
    selectedText?: string;
    contextBefore?: string;
    contextAfter?: string;
    question?: string;
    history?: ChatSideNoteTurn[];
    /** Base64 image data URL of a region crop: switches to the vision path. */
    image?: string;
}

export interface QuickAskAnswer {
    answer: string;
    model?: string;
    usedVision?: boolean;
}

export interface SideNoteOps {
    list(workspaceId: string, chatId: string): Promise<ChatSideNote[]>;
    create(workspaceId: string, chatId: string, input: CreateSideNoteInput): Promise<ChatSideNote>;
    /** Answer a follow-up with the saved thread as history and append the turn. */
    reply(workspaceId: string, chatId: string, id: string, question: string): Promise<ChatSideNote>;
    delete(workspaceId: string, chatId: string, id: string): Promise<void>;
    answer(workspaceId: string, input: QuickAskInput): Promise<QuickAskAnswer>;
}

export interface SideNoteOpsOptions {
    store: ProcessStore;
    dataDir: string;
    /** Live getter for the admin `features.quickAskSidenotes` flag. */
    getEnabled: () => boolean;
    /** AI invoker override (defaults to the one-shot CLI invoker). */
    invokeAI?: SideNoteAIInvoke;
    /** Vision invoker override for region crops (defaults to the CLI vision invoker). */
    invokeVision?: SideNoteVisionInvoke;
    /** Manager override (defaults to a repo-scoped disk manager). */
    manager?: ChatSideNotesManager;
}

const trimmedOrUndefined = (value: string | undefined) => value?.trim() || undefined;
const before = (value: string | undefined) => (value ?? '').slice(-MAX_CONTEXT_CHARS);
const after = (value: string | undefined) => (value ?? '').slice(0, MAX_CONTEXT_CHARS);

/** Keep turns with a usable answer, bounded to the most recent ones. */
function boundedHistory(raw: ChatSideNoteTurn[] | undefined): ChatSideNoteTurn[] | undefined {
    const turns = (raw ?? [])
        .filter(t => typeof t?.answer === 'string' && t.answer.trim())
        .map(t => ({ question: trimmedOrUndefined(t.question), answer: t.answer }));
    return turns.length ? turns.slice(-MAX_HISTORY_TURNS) : undefined;
}

export function createSideNoteOps(opts: SideNoteOpsOptions): SideNoteOps {
    const { store, dataDir, getEnabled } = opts;
    const manager = opts.manager ?? new ChatSideNotesManager(dataDir);
    const invokeAI: SideNoteAIInvoke = opts.invokeAI ?? invokeSideNoteAI;
    const invokeVision: SideNoteVisionInvoke = opts.invokeVision ?? invokeSideNoteVisionAI;

    function guard(workspaceId: string): void {
        if (!getEnabled()) {throw new SideNoteError('disabled', 'Quick Ask is disabled');}
        if (!workspaceId || !isValidWorkspaceId(workspaceId)) {
            throw new SideNoteError('invalid', 'Missing or invalid workspaceId');
        }
    }

    /** Confirm the chat exists (tolerating the queue_ prefix). */
    async function chatExists(id: string, workspaceId: string): Promise<boolean> {
        try {
            if (await store.getProcess(id, workspaceId)) {return true;}
            if (isQueueProcessId(id)) {return !!(await store.getProcess(toTaskId(id), workspaceId));}
        } catch {
            /* fall through */
        }
        return false;
    }

    async function lookup(prompt: string, model?: string): Promise<string> {
        const result = await invokeAI(prompt, model);
        if (!result.success) {throw new SideNoteError(result.unavailable ? 'unavailable' : 'lookup_failed', result.error);}
        return result.response;
    }

    async function persist<T>(work: () => Promise<T>, message: string): Promise<T> {
        try {
            return await work();
        } catch {
            throw new SideNoteError('failed', message);
        }
    }

    async function answerRegion(workspaceId: string, input: QuickAskInput): Promise<QuickAskAnswer> {
        if (!isImageDataUrl(input.image!)) {throw new SideNoteError('invalid', 'Invalid image');}
        const { tempDir, attachments } = saveImagesToTempFiles([input.image!]);
        try {
            if (attachments.length === 0) {throw new SideNoteError('invalid', 'Invalid or oversized image');}
            const model = resolveDefaultModel(dataDir, workspaceId, 'quickAsk');
            const prompt = buildRegionAskPrompt({
                question: trimmedOrUndefined(input.question),
                contextBefore: before(input.contextBefore),
                contextAfter: after(input.contextAfter),
            });
            const result = await invokeVision(prompt, attachments.map(a => a.path), model);
            if (!result.success) {throw new SideNoteError(result.unavailable ? 'unavailable' : 'lookup_failed', result.error);}
            return { answer: result.response, model, usedVision: true };
        } finally {
            cleanupTempDir(tempDir);
        }
    }

    return {
        async list(workspaceId, chatId) {
            guard(workspaceId);
            return persist(() => manager.list(workspaceId, chatId), 'Failed to list side-notes');
        },

        async create(workspaceId, chatId, input) {
            guard(workspaceId);
            if (!Number.isInteger(input.turnIndex) || input.turnIndex < 0) {
                throw new SideNoteError('invalid', 'Invalid turnIndex');
            }
            const selectedText = (input.selectedText ?? '').trim();
            if (selectedText.length < MIN_SELECTION_CHARS) {throw new SideNoteError('invalid', 'Selection too short');}
            if (!(await chatExists(chatId, workspaceId))) {throw new SideNoteError('not_found', 'Process not found');}

            const contextBefore = before(input.contextBefore);
            const contextAfter = after(input.contextAfter);
            const question = trimmedOrUndefined(input.question);
            const model = resolveDefaultModel(dataDir, workspaceId, 'quickAsk');
            const answer = await lookup(buildSideNotePrompt({ selectedText, contextBefore, contextAfter, question }), model);
            return persist(() => manager.add(workspaceId, chatId, {
                turnIndex: input.turnIndex,
                anchor: { selectedText, contextBefore, contextAfter, fingerprint: fingerprintSelection(selectedText) },
                question,
                answer,
                label: buildSideNoteLabel(selectedText),
                model,
            }), 'Failed to persist side-note');
        },

        async reply(workspaceId, chatId, id, rawQuestion) {
            guard(workspaceId);
            const question = (rawQuestion ?? '').trim();
            if (!question) {throw new SideNoteError('invalid', 'Missing question');}
            const existing = (await persist(() => manager.list(workspaceId, chatId), 'Failed to read side-note'))
                .find(n => n.id === id);
            if (!existing) {throw new SideNoteError('not_found', 'Side-note not found');}
            const history = threadTurns(existing);
            if (history.length >= MAX_TURNS_PER_SIDENOTE) {throw new SideNoteError('limit', 'Follow-up limit reached');}

            const model = resolveDefaultModel(dataDir, workspaceId, 'quickAsk');
            const answer = await lookup(buildSideNotePrompt({
                selectedText: existing.anchor.selectedText,
                contextBefore: existing.anchor.contextBefore,
                contextAfter: existing.anchor.contextAfter,
                question,
                history,
            }), model);
            const updated = await persist(
                () => manager.appendTurn(workspaceId, chatId, id, { question, answer }),
                'Failed to persist follow-up',
            );
            // Deleted (or filled up) while the lookup was in flight.
            if (!updated) {throw new SideNoteError('not_found', 'Side-note not found');}
            return updated;
        },

        async delete(workspaceId, chatId, id) {
            guard(workspaceId);
            const removed = await persist(() => manager.delete(workspaceId, chatId, id), 'Failed to delete side-note');
            if (!removed) {throw new SideNoteError('not_found', 'Side-note not found');}
        },

        async answer(workspaceId, input) {
            guard(workspaceId);
            // A region crop carries no selectable text, so it skips the selection check.
            if (input.image) {return answerRegion(workspaceId, input);}
            const selectedText = (input.selectedText ?? '').trim();
            if (selectedText.length < MIN_SELECTION_CHARS) {throw new SideNoteError('invalid', 'Selection too short');}
            const model = resolveDefaultModel(dataDir, workspaceId, 'quickAsk');
            const answer = await lookup(buildSideNotePrompt({
                selectedText,
                contextBefore: before(input.contextBefore),
                contextAfter: after(input.contextAfter),
                question: trimmedOrUndefined(input.question),
                history: boundedHistory(input.history),
            }), model);
            return { answer, model };
        },
    };
}
